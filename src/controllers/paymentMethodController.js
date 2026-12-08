const mongoose = require('mongoose');
const PaymentMethodConfig = require('../models/PaymentMethodConfig');
const { PAYMENT_METHOD_STATUSES } = require('../models/PaymentMethodConfig');
const PaymentMethodSelection = require('../models/PaymentMethodSelection');
const { SELECTION_STATUSES } = require('../models/PaymentMethodSelection');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Customer = require('../models/Customer');
const PaymentGatewayService = require('../integrations/PaymentGatewayService');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ELIGIBLE_INVOICE_STATUSES = ['Sent', 'Draft', 'Partially Paid', 'Overdue'];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getBusinessSupportedMethods() {
  const enumVals = PaymentTransaction.schema.path('paymentMethod')?.enumValues || [];
  const configuredProviders = PaymentGatewayService.getAvailableProviders();
  return {
    supportedPaymentMethods: enumVals,
    activeGatewayProviders: configuredProviders,
  };
}

async function generateUniqueMethodId() {
  for (let i = 0; i < 25; i++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `PM-${suffix}`;
    if (!(await PaymentMethodConfig.exists({ paymentMethodId: candidate }))) {
      return candidate;
    }
  }
  return `PM-${Date.now().toString().slice(-6)}`;
}

async function generateUniqueRequestId() {
  for (let i = 0; i < 25; i++) {
    const suffix = Math.floor(100000 + Math.random() * 900000);
    const candidate = `PMR-${suffix}`;
    if (!(await PaymentMethodSelection.exists({ requestId: candidate }))) {
      return candidate;
    }
  }
  return `PMR-${Date.now().toString().slice(-8)}`;
}

/**
 * GET /api/v1/payment-methods/supported
 * Returns business-supported payment method names & gateway providers already in the ERP.
 */
exports.getBusinessSupportedMethods = catchAsync(async (req, res) => {
  sendResponse(
    res,
    200,
    'Supported payment methods retrieved successfully',
    getBusinessSupportedMethods()
  );
});

/**
 * GET /api/v1/payment-methods/configs
 * Lists configured payment methods with search & status filtering.
 */
exports.getPaymentMethodConfigs = catchAsync(async (req, res) => {
  const { search = '', status = 'all' } = req.query;
  const query = {};

  if (status && status !== 'all') {
    if (!PAYMENT_METHOD_STATUSES.includes(status)) {
      throw new AppError(
        `Invalid status filter. Allowed: ${PAYMENT_METHOD_STATUSES.join(', ')}`,
        400
      );
    }
    query.status = status;
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const regex = new RegExp(escapeRegex(trimmed), 'i');
    query.$or = [
      { paymentMethodId: regex },
      { paymentMethodName: regex },
      { supportedBusinessMethod: regex },
      { description: regex },
    ];
  }

  const methods = await PaymentMethodConfig.find(query)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .sort({ status: 1, paymentMethodName: 1 })
    .lean();

  sendResponse(res, 200, 'Payment methods retrieved successfully', { methods });
});

/**
 * POST /api/v1/payment-methods/configs
 * Configures a business-supported or admin-approved payment method.
 */
exports.createPaymentMethodConfig = catchAsync(async (req, res) => {
  const {
    paymentMethodName,
    supportedBusinessMethod = '',
    description = '',
    status = 'Active',
    adminApproved = true,
  } = req.body;

  const trimmedName = String(paymentMethodName || '').trim();
  if (!trimmedName) {
    throw new AppError('Payment Method Name is required.', 400);
  }

  if (!PAYMENT_METHOD_STATUSES.includes(status)) {
    throw new AppError(
      `Invalid payment method status. Allowed: ${PAYMENT_METHOD_STATUSES.join(', ')}`,
      400
    );
  }

  const supportedList = PaymentTransaction.schema.path('paymentMethod')?.enumValues || [];
  const channel = String(supportedBusinessMethod || '').trim();

  if (channel && !supportedList.includes(channel)) {
    throw new AppError(
      `Unsupported payment gateway/channel "${channel}". Must match business-supported methods or leave blank for admin-approved method.`,
      400
    );
  }

  if (!supportedList.includes(trimmedName) && adminApproved !== true) {
    throw new AppError(
      `Payment method "${trimmedName}" is not a predefined business method and requires explicit administrator approval.`,
      400
    );
  }

  const normalizedName = trimmedName.toLowerCase();
  if (await PaymentMethodConfig.exists({ normalizedName })) {
    throw new AppError(`Payment method "${trimmedName}" already exists.`, 409);
  }

  const paymentMethodId = await generateUniqueMethodId();

  const created = await PaymentMethodConfig.create({
    paymentMethodId,
    paymentMethodName: trimmedName,
    normalizedName,
    supportedBusinessMethod: channel || (supportedList.includes(trimmedName) ? trimmedName : ''),
    description: String(description || '').trim(),
    status,
    adminApproved: Boolean(adminApproved),
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });

  const populated = await PaymentMethodConfig.findById(created._id)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .lean();

  sendResponse(res, 201, 'Payment method configured successfully', { method: populated });
});

/**
 * PUT / PATCH /api/v1/payment-methods/configs/:id
 * Updates description, name, or Active/Inactive status of a payment method configuration.
 */
exports.updatePaymentMethodConfig = catchAsync(async (req, res) => {
  const { id } = req.params;
  const lookup = mongoose.isValidObjectId(id)
    ? { _id: id }
    : { paymentMethodId: String(id).trim().toUpperCase() };

  const cfg = await PaymentMethodConfig.findOne(lookup);
  if (!cfg) {
    throw new AppError('Payment method configuration not found.', 404);
  }

  const { paymentMethodName, description, status, supportedBusinessMethod } = req.body;

  if (paymentMethodName !== undefined) {
    const trimmed = String(paymentMethodName || '').trim();
    if (!trimmed) throw new AppError('Payment Method Name cannot be empty.', 400);
    const normalizedName = trimmed.toLowerCase();
    const dup = await PaymentMethodConfig.exists({ normalizedName, _id: { $ne: cfg._id } });
    if (dup) throw new AppError(`Payment method "${trimmed}" already exists.`, 409);
    cfg.paymentMethodName = trimmed;
    cfg.normalizedName = normalizedName;
  }

  if (supportedBusinessMethod !== undefined) {
    const supportedList = PaymentTransaction.schema.path('paymentMethod')?.enumValues || [];
    const channel = String(supportedBusinessMethod || '').trim();
    if (channel && !supportedList.includes(channel)) {
      throw new AppError(`Unsupported payment channel "${channel}".`, 400);
    }
    cfg.supportedBusinessMethod = channel;
  }

  if (description !== undefined) {
    cfg.description = String(description || '').trim();
  }

  if (status !== undefined) {
    if (!PAYMENT_METHOD_STATUSES.includes(status)) {
      throw new AppError(
        `Invalid status. Allowed: ${PAYMENT_METHOD_STATUSES.join(', ')}`,
        400
      );
    }
    cfg.status = status;
  }

  cfg.updatedBy = req.user._id;
  await cfg.save();

  const populated = await PaymentMethodConfig.findById(cfg._id)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .lean();

  sendResponse(res, 200, 'Payment method configuration updated successfully', {
    method: populated,
  });
});

/**
 * GET /api/v1/payment-methods/eligible-invoices
 * Returns open invoices eligible for selecting a payment method (balanceDue > 0).
 */
exports.getEligibleInvoices = catchAsync(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const query = {
    status: { $in: ELIGIBLE_INVOICE_STATUSES },
    balanceDue: { $gt: 0 },
  };
  if (search) {
    query.invoiceNumber = new RegExp(escapeRegex(search), 'i');
  }

  const invoices = await Invoice.find(query)
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();

  sendResponse(res, 200, 'Eligible invoices retrieved successfully', { invoices });
});

/**
 * POST /api/v1/payment-methods/selections
 * Records a payment method selection for an eligible invoice payment request.
 * Does NOT confirm payment receipt or alter invoice balances.
 */
exports.createPaymentMethodSelection = catchAsync(async (req, res) => {
  const {
    invoiceId,
    paymentMethodConfigId,
    requestedAmount,
    methodReference = '',
    notes = '',
  } = req.body;

  if (!invoiceId || !mongoose.isValidObjectId(invoiceId)) {
    throw new AppError('Valid eligible invoice ID is required.', 400);
  }
  if (!paymentMethodConfigId || !mongoose.isValidObjectId(paymentMethodConfigId)) {
    throw new AppError('Valid payment method selection is required.', 400);
  }

  const [invoice, methodCfg] = await Promise.all([
    Invoice.findById(invoiceId),
    PaymentMethodConfig.findById(paymentMethodConfigId).lean(),
  ]);

  if (!invoice) {
    throw new AppError('Invoice not found.', 404);
  }
  if (!ELIGIBLE_INVOICE_STATUSES.includes(invoice.status) || Number(invoice.balanceDue || 0) <= 0) {
    throw new AppError(
      `Invoice ${invoice.invoiceNumber} is not eligible for payment method selection (status: ${invoice.status}, balanceDue: ${invoice.balanceDue}).`,
      400
    );
  }

  if (!methodCfg) {
    throw new AppError('Selected payment method configuration was not found.', 404);
  }
  if (methodCfg.status !== 'Active') {
    throw new AppError(
      `Payment method "${methodCfg.paymentMethodName}" is currently Inactive and cannot be selected.`,
      400
    );
  }

  const amtNum =
    requestedAmount !== undefined && requestedAmount !== ''
      ? Number(requestedAmount)
      : Number(invoice.balanceDue);

  if (!Number.isFinite(amtNum) || amtNum <= 0) {
    throw new AppError('Requested payment amount must be strictly greater than zero.', 400);
  }
  if (amtNum > Number(invoice.balanceDue) + 0.001) {
    throw new AppError(
      `Requested amount (${amtNum.toFixed(2)} AED) cannot exceed invoice balance due (${Number(invoice.balanceDue).toFixed(2)} AED).`,
      400
    );
  }

  const requestId = await generateUniqueRequestId();

  const created = await PaymentMethodSelection.create({
    requestId,
    invoice: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    customer: invoice.customer,
    student: invoice.student || invoice.customer,
    requestedAmount: Math.round(amtNum * 100) / 100,
    paymentMethodConfig: methodCfg._id,
    paymentMethodId: methodCfg.paymentMethodId,
    paymentMethodName: methodCfg.paymentMethodName,
    methodReference: String(methodReference || '').trim(),
    status: 'Method Selected',
    paymentConfirmed: false, // Explicit: selection NEVER fakes or confirms payment
    notes: String(notes || '').trim(),
    selectedBy: req.user._id,
    updatedBy: req.user._id,
  });

  const populated = await PaymentMethodSelection.findById(created._id)
    .populate('invoice', 'invoiceNumber totalAmount balanceDue status dueDate')
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .populate('paymentMethodConfig', 'paymentMethodId paymentMethodName description status')
    .populate('selectedBy', 'fullName email')
    .lean();

  sendResponse(
    res,
    201,
    'Payment method selected for request (payment remains unconfirmed until processed)',
    { selection: populated }
  );
});

/**
 * PUT / PATCH /api/v1/payment-methods/selections/:id
 * Updates the selected payment method or reference for an open payment request.
 */
exports.updatePaymentMethodSelection = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid selection ID.', 400);
  }

  const selection = await PaymentMethodSelection.findById(id);
  if (!selection) {
    throw new AppError('Payment method selection record not found.', 404);
  }
  if (selection.status === 'Cancelled') {
    throw new AppError('Cancelled payment requests cannot be modified.', 400);
  }

  const { paymentMethodConfigId, methodReference, status, notes } = req.body;

  if (paymentMethodConfigId) {
    if (!mongoose.isValidObjectId(paymentMethodConfigId)) {
      throw new AppError('Invalid payment method ID.', 400);
    }
    const cfg = await PaymentMethodConfig.findById(paymentMethodConfigId).lean();
    if (!cfg) throw new AppError('Payment method configuration not found.', 404);
    if (cfg.status !== 'Active') {
      throw new AppError(`Payment method "${cfg.paymentMethodName}" is Inactive.`, 400);
    }
    selection.paymentMethodConfig = cfg._id;
    selection.paymentMethodId = cfg.paymentMethodId;
    selection.paymentMethodName = cfg.paymentMethodName;
  }

  if (methodReference !== undefined) {
    selection.methodReference = String(methodReference || '').trim();
  }
  if (notes !== undefined) {
    selection.notes = String(notes || '').trim();
  }
  if (status !== undefined) {
    if (!SELECTION_STATUSES.includes(status)) {
      throw new AppError(`Invalid status. Allowed: ${SELECTION_STATUSES.join(', ')}`, 400);
    }
    selection.status = status;
  }

  selection.updatedBy = req.user._id;
  await selection.save();

  const populated = await PaymentMethodSelection.findById(selection._id)
    .populate('invoice', 'invoiceNumber totalAmount balanceDue status dueDate')
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .populate('paymentMethodConfig', 'paymentMethodId paymentMethodName description status')
    .populate('selectedBy', 'fullName email')
    .lean();

  sendResponse(res, 200, 'Payment method selection updated successfully', {
    selection: populated,
  });
});

/**
 * GET /api/v1/payment-methods/selections
 * Lists payment method selections with search and filtering by payment method.
 */
exports.getPaymentMethodSelections = catchAsync(async (req, res) => {
  const { search = '', paymentMethod = '', paymentMethodConfigId = '', status = 'all' } = req.query;
  const query = {};

  if (status && status !== 'all') {
    if (!SELECTION_STATUSES.includes(status)) {
      throw new AppError(`Invalid status filter. Allowed: ${SELECTION_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
  }

  if (paymentMethodConfigId) {
    if (!mongoose.isValidObjectId(paymentMethodConfigId)) {
      throw new AppError('Invalid paymentMethodConfigId filter.', 400);
    }
    query.paymentMethodConfig = paymentMethodConfigId;
  } else if (paymentMethod && paymentMethod !== 'all') {
    const trimmedMethod = String(paymentMethod).trim();
    const regex = new RegExp(`^${escapeRegex(trimmedMethod)}$`, 'i');
    query.$or = [{ paymentMethodId: regex }, { paymentMethodName: regex }];
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const regex = new RegExp(escapeRegex(trimmed), 'i');
    const searchOr = [
      { requestId: regex },
      { invoiceNumber: regex },
      { paymentMethodId: regex },
      { paymentMethodName: regex },
      { methodReference: regex },
    ];
    query.$and = [...(query.$and || []), { $or: searchOr }];
  }

  const selections = await PaymentMethodSelection.find(query)
    .populate('invoice', 'invoiceNumber totalAmount balanceDue status dueDate')
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .populate('paymentMethodConfig', 'paymentMethodId paymentMethodName description status')
    .populate('selectedBy', 'fullName email')
    .sort({ createdAt: -1 })
    .lean();

  sendResponse(res, 200, 'Payment method selections retrieved successfully', { selections });
});

/**
 * GET /api/v1/payment-methods/payments-overview
 * Read-only search and filter of existing PaymentTransaction records by Payment Method.
 */
exports.getExistingPaymentsByMethod = catchAsync(async (req, res) => {
  const { search = '', paymentMethod = 'all', status = 'all' } = req.query;
  const query = {};

  if (paymentMethod && paymentMethod !== 'all') {
    query.paymentMethod = String(paymentMethod).trim();
  }
  if (status && status !== 'all') {
    query.status = String(status).trim();
  }

  const rawPayments = await PaymentTransaction.find(query)
    .populate('invoice', 'invoiceNumber totalAmount status')
    .populate('customer', 'fullName email phone')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  // Enrich customer if referenced User wasn't populated from Customer collection
  const unresolvedCust = rawPayments
    .filter((p) => p.customer && !p.customer.fullName)
    .map((p) => p.customer);
  if (unresolvedCust.length > 0) {
    const custs = await Customer.find({ _id: { $in: unresolvedCust } })
      .select('fullName email phone')
      .lean();
    const map = new Map(custs.map((c) => [String(c._id), c]));
    for (const p of rawPayments) {
      if (p.customer && !p.customer.fullName && map.has(String(p.customer))) {
        p.customer = map.get(String(p.customer));
      }
    }
  }

  const trimmed = String(search || '').trim().toLowerCase();
  const filtered = trimmed
    ? rawPayments.filter(
        (p) =>
          (p.transactionId || '').toLowerCase().includes(trimmed) ||
          (p.invoice?.invoiceNumber || '').toLowerCase().includes(trimmed) ||
          (p.customer?.fullName || '').toLowerCase().includes(trimmed) ||
          (p.paymentMethod || '').toLowerCase().includes(trimmed) ||
          (p.gatewayReference || '').toLowerCase().includes(trimmed)
      )
    : rawPayments;

  sendResponse(res, 200, 'Payments filtered by payment method retrieved successfully', {
    payments: filtered,
  });
});
