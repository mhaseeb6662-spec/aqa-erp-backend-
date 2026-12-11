require('../models/User');
const TabbyPaymentProvider = require('./providers/TabbyPaymentProvider');
const PayTabsPaymentProvider = require('./providers/PayTabsPaymentProvider');
const TotalPayPaymentProvider = require('./providers/TotalPayPaymentProvider');
const IntegrationLog = require('../models/IntegrationLog');
const crypto = require('crypto');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Booking = require('../models/Booking');
const Receipt = require('../models/Receipt');

class PaymentGatewayService {
  constructor() {
    this.providers = {
      Tabby: new TabbyPaymentProvider(),
      PayTabs: new PayTabsPaymentProvider(),
      TotalPay: new TotalPayPaymentProvider(),
    };
  }

  getProvider(providerName) {
    const provider = this.providers[providerName];
    if (!provider) {
      throw new Error(`Payment provider ${providerName} is not supported.`);
    }
    return provider;
  }

  getAvailableProviders() {
    const available = [];
    for (const [name, provider] of Object.entries(this.providers)) {
      if (provider.isConfigured()) {
        available.push(name);
      }
    }
    return available;
  }

  async createCheckoutSession({ providerName, invoice, amount, currency = 'AED', customer, returnUrl }) {
    const provider = this.getProvider(providerName);
    
    if (!provider.isConfigured()) {
      throw new Error(`Provider ${providerName} is not fully configured.`);
    }

    const correlationId = crypto.randomUUID();

    try {
      const session = await provider.createSession({
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        amount,
        currency,
        customer,
        returnUrl
      });

      await IntegrationLog.create({
        correlationId,
        provider: providerName,
        event: 'checkout.session.created',
        direction: 'OUTBOUND',
        externalId: session.sessionId,
        internalRecordId: invoice._id,
        internalRecordType: 'Invoice',
        status: 'SUCCESS',
        requestPayload: { invoiceId: invoice._id, amount, currency, customerEmail: customer?.email },
        responsePayload: session,
      });

      return session;

    } catch (error) {
      await IntegrationLog.create({
        correlationId,
        provider: providerName,
        event: 'checkout.session.created',
        direction: 'OUTBOUND',
        internalRecordId: invoice._id,
        internalRecordType: 'Invoice',
        status: 'ERROR',
        requestPayload: { invoiceId: invoice._id, amount, currency, customerEmail: customer?.email },
        responsePayload: { error: error.message },
      });
      throw error;
    }
  }

  async processWebhook(providerName, rawBody, headers, reqBody) {
    const provider = this.getProvider(providerName);
    const correlationId = crypto.randomUUID();

    try {
      let payload;
      if (reqBody && typeof reqBody === 'object' && Object.keys(reqBody).length > 0) {
        payload = reqBody;
      } else if (typeof rawBody === 'string') {
        payload = JSON.parse(rawBody);
      } else if (Buffer.isBuffer(rawBody)) {
        payload = JSON.parse(rawBody.toString('utf8'));
      } else {
        payload = rawBody;
      }

      const isValid = await provider.verifyWebhookSignature(rawBody, headers, payload);
      if (!isValid) {
        throw new Error('Invalid webhook signature');
      }

      const normalized = provider.normalizeWebhookPayload(payload);

      await IntegrationLog.create({
        correlationId,
        provider: providerName,
        event: 'webhook.received',
        direction: 'INBOUND',
        externalId: normalized.transactionId,
        status: 'SUCCESS',
        requestPayload: payload,
        responsePayload: normalized,
      });

      if (normalized.status === 'Completed') {
        await this.handleSuccessfulPayment(normalized, providerName);
      } else if (normalized.status === 'Failed') {
        // Just log or mark failure, idempotency allows safe retry
      }

      return { success: true };

    } catch (error) {
      await IntegrationLog.create({
        correlationId,
        provider: providerName,
        event: 'webhook.received',
        direction: 'INBOUND',
        status: 'ERROR',
        requestPayload: Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : (typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)),
        responsePayload: { error: error.message },
      });
      throw error;
    }
  }

  async handleSuccessfulPayment(normalized, providerName) {
    const mongoose = require('mongoose');
    const PaymentLink = require('../models/PaymentLink');

    // IDEMPOTENCY CHECK
    const existing = await PaymentTransaction.findOne({
      provider: providerName,
      providerTransactionId: normalized.transactionId
    });

    if (existing && existing.status === 'Completed') {
      return; // Already processed
    }

    let invoice = null;
    if (mongoose.isValidObjectId(normalized.invoiceId)) {
      invoice = await Invoice.findById(normalized.invoiceId).populate('customer student booking program branch');
    }
    if (!invoice && normalized.invoiceId) {
      invoice = await Invoice.findOne({ invoiceNumber: normalized.invoiceId }).populate('customer student booking program branch');
    }

    if (invoice) {
      // Amount and currency verification
      if (normalized.currency && normalized.currency !== 'AED') {
        throw new Error('Currency mismatch. Expected AED.');
      }

      const paymentAmount = normalized.amount;

      let transaction;
      if (existing) {
        transaction = existing;
        transaction.status = 'Completed';
        transaction.amount = paymentAmount;
        transaction.paidAt = new Date();
        await transaction.save();
      } else {
        transaction = await PaymentTransaction.create({
          transactionId: `TXN-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
          invoice: invoice._id,
          customer: invoice.customer?._id || invoice.customer,
          amount: paymentAmount,
          paymentMethod: normalized.paymentMethod || providerName,
          status: 'Completed',
          provider: providerName,
          providerTransactionId: normalized.transactionId,
          providerSessionId: normalized.sessionId,
          currency: normalized.currency || 'AED',
          gatewayReference: normalized.transactionId,
          paidAt: new Date(),
          notes: `Online payment via ${providerName}`,
        });
      }

      // Update Invoice
      invoice.amountPaid = (invoice.amountPaid || 0) + paymentAmount;
      invoice.balanceDue = invoice.totalAmount - invoice.amountPaid;
      if (invoice.balanceDue <= 0) {
        invoice.status = 'Paid';
        invoice.balanceDue = 0;
      } else {
        invoice.status = 'Partially Paid';
      }
      await invoice.save();

      // Update Booking if fully paid
      if (invoice.booking && invoice.status === 'Paid') {
        await Booking.findByIdAndUpdate(invoice.booking, { status: 'Confirmed' });
      }

      // Generate Receipt
      await Receipt.create({
        receiptNumber: `RCT-${Date.now().toString().slice(-6)}`,
        invoice: invoice._id,
        payment: transaction._id,
        customer: invoice.customer?._id || invoice.customer,
        amount: paymentAmount,
        date: new Date(),
        paymentMethod: providerName,
        notes: `Receipt for online payment via ${providerName}`,
      });

      try {
        const erpWorkflowService = require('../services/erpWorkflowService');
        await erpWorkflowService.triggerConfirmedPaymentAutomation({
          invoice,
          paymentTransaction: transaction,
          customerId: invoice.customer?._id || invoice.customer,
        });
      } catch (autoErr) {
        console.warn('[PaymentGatewayService] Invoice automation warning:', autoErr.message);
      }

      return;
    }

    // Check if identifier maps to a PaymentLink
    const linkQuery = [];
    if (mongoose.isValidObjectId(normalized.invoiceId)) {
      linkQuery.push({ _id: normalized.invoiceId });
    }
    linkQuery.push({ token: String(normalized.invoiceId) });

    const link = await PaymentLink.findOne({ $or: linkQuery }).populate('customerId');

    if (link) {
      const paymentAmount = normalized.amount || link.amount;

      link.status = 'paid';
      link.paidAt = new Date();
      await link.save();

      let transaction;
      if (existing) {
        transaction = existing;
        transaction.status = 'Completed';
        transaction.amount = paymentAmount;
        transaction.paidAt = new Date();
        await transaction.save();
      } else {
        transaction = await PaymentTransaction.create({
          transactionId: `TXN-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
          paymentLink: link._id,
          customer: link.customerId?._id || link.customerId,
          amount: paymentAmount,
          paymentMethod: normalized.paymentMethod || providerName,
          status: 'Completed',
          provider: providerName,
          providerTransactionId: normalized.transactionId,
          providerSessionId: normalized.sessionId,
          currency: normalized.currency || 'AED',
          gatewayReference: normalized.transactionId,
          paidAt: new Date(),
          notes: `Payment Link (${link.token}) paid via ${providerName}. Ref: ${normalized.transactionId}`,
        });
      }

      // Generate Receipt for Payment Link
      try {
        const Receipt = require('../models/Receipt');
        const existingReceipt = await Receipt.findOne({ payment: transaction._id });
        if (!existingReceipt) {
          await Receipt.create({
            receiptNumber: `RCT-${Date.now().toString().slice(-6)}`,
            payment: transaction._id,
            paymentLink: link._id,
            customer: link.customerId?._id || link.customerId,
            amountPaid: paymentAmount,
            date: new Date(),
            paymentMethod: normalized.paymentMethod || providerName,
            notes: `Receipt for Payment Link (${link.token}) via ${providerName}`,
          });
        }
      } catch (receiptErr) {
        console.warn('Receipt creation warning for PaymentLink:', receiptErr.message);
      }

      try {
        const logActivity = require('../utils/logActivity');
        if (link.customerId) {
          await logActivity({
            entityType: 'customer',
            entityId: link.customerId?._id || link.customerId,
            type: 'payment_link',
            description: `Payment link of AED ${Number(link.amount).toLocaleString()} paid via ${providerName}. Ref: ${normalized.transactionId}`,
            performedBy: null,
          });
        }
      } catch (logErr) {
        console.warn('Customer activity log warning:', logErr.message);
      }

      try {
        const erpWorkflowService = require('../services/erpWorkflowService');
        await erpWorkflowService.syncPaidPaymentLinkWorkflow({
          paymentLink: link,
          paymentTransaction: transaction,
        });
      } catch (syncErr) {
        console.warn('[PaymentGatewayService] PaymentLink workflow sync warning:', syncErr.message);
      }

      return;
    }

    throw new Error(`Neither Invoice nor PaymentLink found for identifier: ${normalized.invoiceId}`);
  }

  async refundPayment(transactionId, amount, reason) {
    const transaction = await PaymentTransaction.findById(transactionId).populate('invoice');
    if (!transaction) throw new Error('Transaction not found');
    if (transaction.status !== 'Completed') throw new Error('Can only refund completed transactions');

    if (['Tabby', 'PayTabs', 'TotalPay'].includes(transaction.provider)) {
      const provider = this.getProvider(transaction.provider);
      if (!provider.isConfigured()) throw new Error(`Provider ${transaction.provider} is not configured.`);
      
      const refundResult = await provider.refundPayment({
        transactionId: transaction.providerTransactionId,
        amount,
        currency: transaction.currency,
        reason
      });

      if (refundResult.status === 'Refunded') {
        // Return success, the caller (financeController) will handle invoice/DB updates
        return { success: true, message: `Online refund processed via ${transaction.provider}` };
      } else {
        throw new Error('Provider rejected refund');
      }
    } else {
      throw new Error('This transaction is not an online provider transaction.');
    }
  }
}

module.exports = new PaymentGatewayService();
