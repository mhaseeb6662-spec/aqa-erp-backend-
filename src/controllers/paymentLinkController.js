const PaymentLink = require('../models/PaymentLink');
const Customer = require('../models/Customer');
const AppError = require('../utils/appError');
const catchAsync = require('../utils/catchAsync');
const sendResponse = require('../utils/apiResponse');
const logActivity = require('../utils/logActivity');

/**
 * GET /api/v1/payment-links?customerId=...
 */
exports.getPaymentLinks = catchAsync(async (req, res, next) => {
  const { customerId } = req.query;
  if (!customerId) return next(new AppError('customerId is required.', 400));

  const links = await PaymentLink.find({ customerId }).sort({ createdAt: -1 });

  // Lazily expire any pending links whose expiry date has passed.
  const toExpire = links.filter((l) => l.applyExpiryIfNeeded());
  if (toExpire.length) {
    await Promise.all(toExpire.map((l) => l.save()));
  }

  const baseUrl = process.env.PAYMENT_LINK_BASE_URL || 'https://aquafishinghub.com/l';
  const formatted = links.map((link) => {
    const lObj = link.toObject ? link.toObject() : { ...link };
    lObj.url = `${baseUrl}/${lObj.token}`;
    return lObj;
  });

  return sendResponse(res, 200, 'Payment links fetched successfully.', formatted);
});

/**
 * POST /api/v1/payment-links
 * Generates a shareable payment link for a customer (e.g. course deposit).
 */
exports.generatePaymentLink = catchAsync(async (req, res, next) => {
  const { customerId, amount, description, expiresAt } = req.body;

  if (!customerId) return next(new AppError('customerId is required.', 400));

  const customer = await Customer.findById(customerId);
  if (!customer) return next(new AppError('Customer not found.', 404));

  const paymentLink = await PaymentLink.create({
    customerId,
    amount,
    description,
    expiresAt: expiresAt || null,
    createdBy: req.user._id,
  });

  await logActivity({
    entityType: 'customer',
    entityId: customerId,
    type: 'payment_link',
    description: `Payment link generated for AED ${Number(amount).toLocaleString()} — ${description}`,
    performedBy: req.user._id,
  });

  return sendResponse(res, 201, 'Payment link generated.', paymentLink);
});

/**
 * PATCH /api/v1/payment-links/:id/cancel
 */
exports.cancelPaymentLink = catchAsync(async (req, res, next) => {
  const link = await PaymentLink.findById(req.params.id);
  if (!link) return next(new AppError('Payment link not found.', 404));

  if (link.status !== 'pending') {
    return next(new AppError(`Only pending links can be cancelled (current status: ${link.status}).`, 400));
  }

  link.status = 'cancelled';
  link.cancelledAt = new Date();
  await link.save();

  return sendResponse(res, 200, 'Payment link cancelled.', link);
});

/**
 * GET /api/v1/payment-links/public/:token
 * Public endpoint to fetch payment link details for checkout
 */
exports.getPublicPaymentLink = catchAsync(async (req, res, next) => {
  const { token } = req.params;
  const link = await PaymentLink.findOne({ token }).populate('customerId', 'fullName email phone company');

  if (!link) {
    return next(new AppError('Payment link not found or invalid.', 404));
  }

  // Lazily check expiry
  if (link.applyExpiryIfNeeded()) {
    await link.save();
  }

  let availableGateways = [];
  try {
    const PaymentGatewayService = require('../integrations/PaymentGatewayService');
    availableGateways = PaymentGatewayService.getAvailableProviders() || [];
  } catch (err) {
    availableGateways = [];
  }
  if (!availableGateways || availableGateways.length === 0) {
    availableGateways = ['PayTabs', 'TotalPay', 'Tabby'];
  }

  const payload = {
    _id: link._id,
    token: link.token,
    amount: link.amount,
    currency: 'AED',
    description: link.description,
    status: link.status,
    url: link.url,
    expiresAt: link.expiresAt,
    paidAt: link.paidAt,
    createdAt: link.createdAt,
    customer: link.customerId ? {
      fullName: link.customerId.fullName,
      email: link.customerId.email,
      phone: link.customerId.phone,
    } : null,
    availableGateways,
  };

  return sendResponse(res, 200, 'Payment link details fetched successfully.', payload);
});

/**
 * POST /api/v1/payment-links/public/:token/checkout
 * Public endpoint to initiate online payment gateway checkout for a payment link
 */
exports.createPublicPaymentLinkCheckout = catchAsync(async (req, res, next) => {
  const { token } = req.params;
  const { providerName = 'PayTabs', returnUrl } = req.body;

  const link = await PaymentLink.findOne({ token }).populate('customerId');
  if (!link) {
    return next(new AppError('Payment link not found or invalid.', 404));
  }

  if (link.applyExpiryIfNeeded()) {
    await link.save();
  }

  if (link.status !== 'pending') {
    return next(new AppError(`This payment link is ${link.status} and cannot be processed.`, 400));
  }

  const PaymentGatewayService = require('../integrations/PaymentGatewayService');

  const pseudoInvoice = {
    _id: link._id,
    invoiceNumber: `PAY-${link.token.slice(-6).toUpperCase()}`,
    balanceDue: link.amount,
    totalAmount: link.amount,
  };

  const defaultReturnUrl = `https://aquafishinghub.com/l/${link.token}?completed=true`;

  const session = await PaymentGatewayService.createCheckoutSession({
    providerName,
    invoice: pseudoInvoice,
    amount: link.amount,
    currency: 'AED',
    customer: link.customerId,
    returnUrl: returnUrl || defaultReturnUrl,
  });

  return sendResponse(res, 200, 'Checkout session created successfully.', session);
});

/**
 * POST /api/v1/payment-links/public/:token/confirm
 * Public endpoint to mark payment link completed upon successful gateway return
 */
exports.confirmPublicPaymentLink = catchAsync(async (req, res, next) => {
  const { token } = req.params;
  const { gateway = 'Online Gateway', reference = '' } = req.body;

  const link = await PaymentLink.findOne({ token });
  if (!link) {
    return next(new AppError('Payment link not found.', 404));
  }

  if (link.status === 'pending') {
    link.status = 'paid';
    link.paidAt = new Date();
    await link.save();
  }

  // Ensure PaymentTransaction exists for financial records
  const PaymentTransaction = require('../models/PaymentTransaction');
  const Receipt = require('../models/Receipt');
  const crypto = require('crypto');

  let transaction = await PaymentTransaction.findOne({
    $or: [
      { paymentLink: link._id },
      { providerTransactionId: reference || link.token },
      { gatewayReference: reference || link.token },
    ],
  });

  if (!transaction) {
    const isTabby = String(gateway).toLowerCase().includes('tabby');
    const isPayTabs = String(gateway).toLowerCase().includes('paytabs');
    const provider = isTabby ? 'Tabby' : (isPayTabs ? 'PayTabs' : 'Other');
    const paymentMethod = isTabby ? 'Tabby' : (isPayTabs ? 'PayTabs' : 'Online Payment');

    transaction = await PaymentTransaction.create({
      transactionId: `TXN-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      paymentLink: link._id,
      customer: link.customerId,
      amount: link.amount,
      paymentMethod,
      status: 'Completed',
      provider,
      providerTransactionId: reference || link.token,
      currency: 'AED',
      gatewayReference: reference || link.token,
      paidAt: link.paidAt || new Date(),
      notes: `Payment link (${link.token}) paid via ${gateway}`,
    });
  }

  // Ensure Receipt exists for financial records
  const existingReceipt = await Receipt.findOne({ payment: transaction._id });
  if (!existingReceipt) {
    try {
      await Receipt.create({
        receiptNumber: `RCT-${Date.now().toString().slice(-6)}`,
        payment: transaction._id,
        paymentLink: link._id,
        customer: link.customerId,
        amountPaid: link.amount,
        date: link.paidAt || new Date(),
        paymentMethod: transaction.paymentMethod || gateway,
        notes: `Receipt for Payment Link (${link.token}) via ${gateway}`,
      });
    } catch (rErr) {
      console.warn('Receipt creation warning:', rErr.message);
    }
  }

  try {
    await logActivity({
      entityType: 'customer',
      entityId: link.customerId,
      type: 'payment_link',
      description: `Payment link of AED ${Number(link.amount).toLocaleString()} paid via ${gateway}. Ref: ${reference || link.token}`,
      performedBy: null,
    });
  } catch (_) {}

  return sendResponse(res, 200, 'Payment confirmed successfully.', link);
});
