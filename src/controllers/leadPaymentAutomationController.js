const crypto = require('crypto');
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const LeadPaymentStatusMapping = require('../models/LeadPaymentStatusMapping');
const { AUTOMATION_EVENT_TYPES } = require('../models/LeadPaymentStatusMapping');
const LeadPaymentReference = require('../models/LeadPaymentReference');
const LeadPaymentStatusAudit = require('../models/LeadPaymentStatusAudit');
const LeadPaymentEventLog = require('../models/LeadPaymentEventLog');
const { PIPELINE_STAGES } = require('../config/crm.constants');
const leadPaymentAutomationService = require('../services/leadPaymentAutomationService');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

/**
 * Cryptographic HMAC-SHA256 webhook signature validator using configured environment secret.
 * Never falls back to hardcoded secrets or unconditional `return true`.
 */
function verifyWebhookHmacSignature(req, provider) {
  const normalizedProvider = String(provider || '').trim().toLowerCase();
  const signatureHeader = String(
    req.headers['x-webhook-signature'] ||
      req.headers['signature'] ||
      req.headers['x-paytabs-signature'] ||
      ''
  ).trim();

  let secret = process.env.PAYMENT_WEBHOOK_HMAC_SECRET || '';
  if (normalizedProvider === 'paytabs' && process.env.PAYTABS_SERVER_KEY) {
    secret = process.env.PAYTABS_SERVER_KEY;
  } else if (normalizedProvider === 'tabby' && process.env.TABBY_WEBHOOK_SECRET) {
    secret = process.env.TABBY_WEBHOOK_SECRET;
  } else if (normalizedProvider === 'totalpay' && process.env.TOTALPAY_WEBHOOK_SECRET) {
    secret = process.env.TOTALPAY_WEBHOOK_SECRET;
  }

  if (!secret || !signatureHeader) {
    return false;
  }

  const rawPayload =
    req.rawBody && Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : Buffer.from(JSON.stringify(req.body || {}), 'utf8');

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawPayload)
    .digest('hex');

  const cleanProvided = signatureHeader.replace(/^sha256=/i, '');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(cleanProvided, 'utf8');

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * GET /api/v1/lead-payment-automation/meta
 * Returns valid ERP CRM stages and supported event types.
 */
exports.getAutomationMeta = catchAsync(async (req, res) => {
  sendResponse(res, 200, 'Lead payment automation metadata retrieved', {
    pipelineStages: PIPELINE_STAGES,
    eventTypes: AUTOMATION_EVENT_TYPES,
  });
});

/**
 * GET /api/v1/lead-payment-automation/mappings
 */
exports.getStatusMappings = catchAsync(async (req, res) => {
  const mappings = await LeadPaymentStatusMapping.find({})
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .sort({ eventType: 1, createdAt: -1 })
    .lean();

  sendResponse(res, 200, 'Lead payment status mappings retrieved', { mappings });
});

/**
 * POST /api/v1/lead-payment-automation/mappings
 */
exports.createStatusMapping = catchAsync(async (req, res) => {
  const { eventType, fromStages = [], targetStage, description = '', isActive = true } = req.body;

  if (!AUTOMATION_EVENT_TYPES.includes(eventType)) {
    throw new AppError(
      `Invalid eventType. Allowed: ${AUTOMATION_EVENT_TYPES.join(', ')}`,
      400
    );
  }
  if (!PIPELINE_STAGES.includes(targetStage)) {
    throw new AppError(
      `Invalid targetStage "${targetStage}". Valid ERP Lead statuses: ${PIPELINE_STAGES.join(', ')}`,
      400
    );
  }
  if (!Array.isArray(fromStages) || fromStages.some((s) => !PIPELINE_STAGES.includes(s))) {
    throw new AppError('fromStages must only contain valid CRM Lead pipeline stages.', 400);
  }

  const created = await LeadPaymentStatusMapping.create({
    eventType,
    fromStages,
    targetStage,
    description: String(description || '').trim(),
    isActive: Boolean(isActive),
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });

  sendResponse(res, 201, 'Lead payment status mapping created', { mapping: created });
});

/**
 * PUT / PATCH /api/v1/lead-payment-automation/mappings/:id
 */
exports.updateStatusMapping = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Invalid mapping ID.', 400);

  const mapping = await LeadPaymentStatusMapping.findById(id);
  if (!mapping) throw new AppError('Mapping not found.', 404);

  const { fromStages, targetStage, description, isActive } = req.body;
  if (fromStages !== undefined) {
    if (!Array.isArray(fromStages) || fromStages.some((s) => !PIPELINE_STAGES.includes(s))) {
      throw new AppError('fromStages must only contain valid CRM Lead pipeline stages.', 400);
    }
    mapping.fromStages = fromStages;
  }
  if (targetStage !== undefined) {
    if (!PIPELINE_STAGES.includes(targetStage)) {
      throw new AppError(`Invalid targetStage "${targetStage}".`, 400);
    }
    mapping.targetStage = targetStage;
  }
  if (description !== undefined) mapping.description = String(description || '').trim();
  if (isActive !== undefined) mapping.isActive = Boolean(isActive);
  mapping.updatedBy = req.user._id;

  await mapping.save();
  sendResponse(res, 200, 'Mapping updated successfully', { mapping });
});

/**
 * POST /api/v1/lead-payment-automation/references
 * Links a Lead explicitly to an Invoice / Student / Customer for unambiguous tracking.
 */
exports.linkLeadToInvoiceOrStudent = catchAsync(async (req, res) => {
  const { leadId, invoiceId = null, customerId = null, studentId = null, notes = '' } = req.body;

  if (!leadId || !mongoose.isValidObjectId(leadId)) {
    throw new AppError('Valid leadId is required.', 400);
  }
  const lead = await Lead.findById(leadId).lean();
  if (!lead) throw new AppError('Lead not found.', 404);

  let invoice = null;
  if (invoiceId) {
    if (!mongoose.isValidObjectId(invoiceId)) throw new AppError('Invalid invoiceId.', 400);
    invoice = await Invoice.findById(invoiceId).lean();
    if (!invoice) throw new AppError('Invoice not found.', 404);
  }

  let ref;
  try {
    ref = await LeadPaymentReference.create({
      lead: lead._id,
      customer: customerId || invoice?.customer || null,
      student: studentId || invoice?.student || null,
      invoice: invoice?._id || null,
      invoiceNumber: invoice?.invoiceNumber || '',
      notes: String(notes || '').trim(),
      linkedBy: req.user._id,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError('This invoice is already associated with a lead reference.', 409);
    }
    throw err;
  }

  sendResponse(res, 201, 'Lead linked to payment/invoice reference', { reference: ref });
});

/**
 * GET /api/v1/lead-payment-automation/references
 */
exports.getLeadReferences = catchAsync(async (req, res) => {
  const references = await LeadPaymentReference.find({})
    .populate('lead', 'fullName email phone stage')
    .populate('invoice', 'invoiceNumber totalAmount status')
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  sendResponse(res, 200, 'Lead payment references retrieved', { references });
});

/**
 * POST /api/v1/lead-payment-automation/process-event
 * Verifies an existing DB PaymentTransaction or Refund before running automated Lead update.
 */
exports.processVerifiedDbPaymentEvent = catchAsync(async (req, res) => {
  const { paymentTransactionId = null, refundId = null, eventType = '' } = req.body;

  if (refundId) {
    if (!mongoose.isValidObjectId(refundId)) throw new AppError('Invalid refundId.', 400);
    const refund = await Refund.findById(refundId).lean();
    if (!refund) throw new AppError('Refund record not found.', 404);

    if (refund.status !== 'Processed') {
      return sendResponse(res, 200, 'Refund not processed yet; lead status unchanged', {
        updated: false,
        outcome: 'IGNORED_PENDING',
      });
    }

    const result = await leadPaymentAutomationService.processVerifiedPaymentEvent({
      provider: 'VerifiedRefundEvent',
      eventType: eventType || 'PAYMENT_REFUNDED',
      status: 'Refunded',
      refund,
      paymentReference: refund.refundId,
      invoice: refund.invoice ? { _id: refund.invoice } : null,
      customerId: refund.customer,
      signatureVerified: true,
      triggeredByUserId: req.user._id,
    });

    return sendResponse(res, 200, 'Refund event evaluated for lead status update', result);
  }

  if (!paymentTransactionId || !mongoose.isValidObjectId(paymentTransactionId)) {
    throw new AppError('Valid paymentTransactionId or refundId is required.', 400);
  }

  const tx = await PaymentTransaction.findById(paymentTransactionId).lean();
  if (!tx) throw new AppError('Payment transaction not found.', 404);

  const result = await leadPaymentAutomationService.processVerifiedPaymentEvent({
    provider: tx.provider || 'VerifiedPaymentEvent',
    eventType: eventType || '',
    status: tx.status,
    paymentTransaction: tx,
    paymentReference: tx.transactionId,
    customerId: tx.customer,
    signatureVerified: true,
    triggeredByUserId: req.user._id,
  });

  sendResponse(res, 200, 'Payment event evaluated for lead status update', result);
});

/**
 * POST /api/v1/lead-payment-automation/webhooks/:provider
 * Public signature-authenticated webhook listener verifying authenticity & idempotency.
 */
exports.handlePaymentConfirmationWebhook = catchAsync(async (req, res) => {
  const provider = String(req.params.provider || 'PaymentWebhook').trim();
  const isValidSig = verifyWebhookHmacSignature(req, provider);

  const eventType = String(req.body.eventType || '');
  const rawStatus = String(req.body.status || '');
  const paymentReference = String(
    req.body.transactionId || req.body.paymentReference || req.body.eventId || ''
  ).trim();
  const invoiceReference = String(req.body.invoiceNumber || req.body.invoiceReference || '')
    .trim()
    .toUpperCase();

  if (!isValidSig) {
    await LeadPaymentEventLog.create({
      idempotencyKey: `INVALID:${provider}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`,
      provider: `Webhook:${provider}`,
      eventType: eventType || 'UNKNOWN',
      rawStatus,
      signatureVerified: false,
      outcome: 'REJECTED_INVALID_SIGNATURE',
      invoiceReference,
      paymentReference,
      reason: 'Webhook rejected: missing or invalid HMAC signature / secret.',
      processedAt: new Date(),
    });
    throw new AppError('Invalid or missing webhook signature.', 401);
  }

  // If invoiceReference or paymentReference corresponds to DB transaction, verify consistency
  let paymentTransaction = null;
  if (req.body.paymentTransactionId && mongoose.isValidObjectId(req.body.paymentTransactionId)) {
    paymentTransaction = await PaymentTransaction.findById(req.body.paymentTransactionId).lean();
  } else if (paymentReference) {
    paymentTransaction = await PaymentTransaction.findOne({
      $or: [{ transactionId: paymentReference }, { providerTransactionId: paymentReference }],
    }).lean();
  }

  let invoice = null;
  if (req.body.invoiceId && mongoose.isValidObjectId(req.body.invoiceId)) {
    invoice = await Invoice.findById(req.body.invoiceId).lean();
  } else if (invoiceReference) {
    invoice = await Invoice.findOne({ invoiceNumber: invoiceReference }).lean();
  }

  const result = await leadPaymentAutomationService.processVerifiedPaymentEvent({
    provider: `Webhook:${provider}`,
    eventType,
    status: rawStatus,
    paymentTransaction,
    invoice,
    paymentReference: paymentReference || paymentTransaction?.transactionId || '',
    invoiceReference: invoiceReference || invoice?.invoiceNumber || '',
    customerId: req.body.customerId || null,
    studentId: req.body.studentId || null,
    signatureVerified: true,
  });

  sendResponse(res, 200, 'Verified webhook event processed', result);
});

/**
 * GET /api/v1/lead-payment-automation/audit-history
 */
exports.getLeadStatusAuditHistory = catchAsync(async (req, res) => {
  const { leadId = '' } = req.query;
  const query = {};
  if (leadId) {
    if (!mongoose.isValidObjectId(leadId)) throw new AppError('Invalid leadId filter.', 400);
    query.lead = leadId;
  }

  const audits = await LeadPaymentStatusAudit.find(query)
    .populate('lead', 'fullName email phone stage')
    .sort({ updatedDate: -1, createdAt: -1 })
    .limit(100)
    .lean();

  sendResponse(res, 200, 'Lead payment status audit history retrieved', { audits });
});

/**
 * GET /api/v1/lead-payment-automation/event-logs
 */
exports.getPaymentEventLogs = catchAsync(async (req, res) => {
  const logs = await LeadPaymentEventLog.find({})
    .populate('lead', 'fullName stage')
    .sort({ processedAt: -1, createdAt: -1 })
    .limit(100)
    .lean();

  sendResponse(res, 200, 'Lead payment event logs retrieved', { logs });
});
