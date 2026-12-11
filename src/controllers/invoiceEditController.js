const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const User = require('../models/User');
const Customer = require('../models/Customer');
const StudentProfile = require('../models/StudentProfile');
const InvoiceEditAuditLog = require('../models/InvoiceEditAuditLog');
const TaxConfiguration = require('../models/TaxConfiguration');
const { _helpers: taxHelpers } = require('./taxManagementController');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const LOCKED_STATUSES = ['Paid', 'Refunded', 'Partially Refunded', 'Cancelled'];
const ELEVATED_ROLE_SLUGS = ['admin', 'super-admin'];

async function getPermittedTaxRates(existingRate = 0) {
  const configs = await TaxConfiguration.find({ status: 'Active' }).select('taxRate').lean();
  const rates = new Set([0]);
  if (Number.isFinite(Number(existingRate)) && Number(existingRate) >= 0) {
    rates.add(Number(existingRate));
  }
  for (const cfg of configs) {
    const r = Number(cfg.taxRate);
    if (Number.isFinite(r) && r >= 0) rates.add(r);
  }
  return Array.from(rates);
}

function toCents(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function fromCents(cents) {
  return Math.round(Number(cents) || 0) / 100;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSnapshot(inv) {
  return {
    invoiceNumber: inv.invoiceNumber,
    issuedDate: inv.issuedDate,
    dueDate: inv.dueDate,
    notes: inv.notes || '',
    paymentTerms: inv.paymentTerms || 'Net 15 Days',
    taxRate: Number(inv.taxRate ?? 0),
    taxAmount: Number(inv.taxAmount || 0),
    discount: Number(inv.discount || 0),
    subtotal: Number(inv.subtotal || 0),
    totalExcludingTax: Number(inv.totalExcludingTax ?? inv.subtotal ?? 0),
    totalAmount: Number(inv.totalAmount || 0),
    amountPaid: Number(inv.amountPaid || 0),
    amountRefunded: Number(inv.amountRefunded || 0),
    balanceDue: Number(inv.balanceDue || 0),
    status: inv.status,
    lineItems: (inv.lineItems || []).map((it) => ({
      item: it.item || '',
      description: it.description || '',
      quantity: Number(it.quantity || 1),
      unitPrice: Number(it.unitPrice || 0),
      amount: Number(it.amount || 0),
      taxRate: Number(it.taxRate ?? inv.taxRate ?? 0),
      taxAmount: Number(it.taxAmount || 0),
      program: it.program ? String(it.program) : null,
    })),
  };
}

/**
 * Evaluates business rules, associated payments, associated refunds, and financial implications.
 */
async function evaluateInvoiceEligibility(invoice) {
  const [payments, refunds] = await Promise.all([
    PaymentTransaction.find({
      invoice: invoice._id,
      status: { $in: ['Completed', 'Refunded', 'Partially Refunded'] },
    })
      .select('transactionId amount paymentMethod status createdAt')
      .sort({ createdAt: -1 })
      .lean(),
    Refund.find({ invoice: invoice._id })
      .select('refundId amount reason status processedAt createdAt')
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const completedPaymentCents = payments.reduce((s, p) => s + toCents(p.amount), 0);
  const recordedPaidCents = toCents(invoice.amountPaid);
  const effectivePaidCents = Math.max(completedPaymentCents, recordedPaidCents);
  const refundCents = refunds.reduce((s, r) => s + toCents(r.amount), 0);
  const hasPayments = payments.length > 0 || effectivePaidCents > 0;
  const hasRefunds = refunds.length > 0 || toCents(invoice.amountRefunded) > 0;
  const isLockedStatus = LOCKED_STATUSES.includes(invoice.status);

  const warnings = [];
  if (hasRefunds) {
    warnings.push(
      `This invoice has ${refunds.length} associated refund record(s) totaling ${fromCents(Math.max(refundCents, toCents(invoice.amountRefunded))).toFixed(2)} AED. Existing refund and payment records are protected and cannot be modified.`
    );
  }
  if (invoice.status === 'Paid' || (effectivePaidCents > 0 && toCents(invoice.balanceDue) === 0 && !hasRefunds)) {
    warnings.push(
      `Invoice ${invoice.invoiceNumber} is Paid (${fromCents(effectivePaidCents).toFixed(2)} AED settled). Paid invoices cannot be silently modified.`
    );
  } else if (hasPayments && !hasRefunds) {
    warnings.push(
      `Invoice ${invoice.invoiceNumber} has ${payments.length} completed payment record(s) totaling ${fromCents(effectivePaidCents).toFixed(2)} AED. Updated total cannot be below paid amount, and Admin/Super-Admin confirmation is required.`
    );
  }

  let canEdit = true;
  let requiresSensitiveAuthorization = false;
  let lockReason = '';

  if (isLockedStatus) {
    canEdit = false;
    lockReason = `Invoices with status "${invoice.status}" cannot be edited directly.`;
  } else if (hasRefunds) {
    canEdit = false;
    lockReason = 'Invoices with associated refund records cannot be edited to preserve refund integrity.';
  } else if (hasPayments) {
    canEdit = true;
    requiresSensitiveAuthorization = true;
  }

  return {
    canEdit,
    requiresSensitiveAuthorization,
    lockReason,
    isLockedStatus,
    hasPayments,
    hasRefunds,
    paymentsCount: payments.length,
    refundsCount: refunds.length,
    effectiveAmountPaid: fromCents(effectivePaidCents),
    refundedAmount: fromCents(Math.max(refundCents, toCents(invoice.amountRefunded))),
    payments,
    refunds,
    warnings,
  };
}

/**
 * Enriches invoices with Student & Customer details (including Customer fallback & StudentProfile codes).
 */
async function enrichInvoicesList(rawInvoices) {
  const list = rawInvoices.map((inv) => (inv.toObject ? inv.toObject() : { ...inv }));
  const unresolvedIds = new Set();
  const userIds = new Set();

  for (const inv of list) {
    if (inv.customer?._id) userIds.add(String(inv.customer._id));
    else if (inv.customer) unresolvedIds.add(String(inv.customer));

    if (inv.student?._id) userIds.add(String(inv.student._id));
    else if (inv.student) unresolvedIds.add(String(inv.student));
  }

  const [customers, profiles] = await Promise.all([
    unresolvedIds.size > 0
      ? Customer.find({ _id: { $in: Array.from(unresolvedIds) } })
          .select('fullName email phone')
          .lean()
      : [],
    userIds.size > 0
      ? StudentProfile.find({ user: { $in: Array.from(userIds) } })
          .select('user studentCode')
          .lean()
      : [],
  ]);

  const custMap = new Map(customers.map((c) => [String(c._id), c]));
  const profileCodeMap = new Map(profiles.map((p) => [String(p.user), p.studentCode]));

  for (const inv of list) {
    const cId = String(inv.customer?._id || inv.customer || '');
    if ((!inv.customer || !inv.customer.fullName) && custMap.has(cId)) {
      inv.customer = custMap.get(cId);
    }
    const sId = String(inv.student?._id || inv.student || '');
    if ((!inv.student || !inv.student.fullName) && custMap.has(sId)) {
      inv.student = custMap.get(sId);
    }
    if (inv.student && !inv.student.studentCode && profileCodeMap.has(sId)) {
      inv.student.studentCode = profileCodeMap.get(sId);
    }
  }
  return list;
}

/**
 * Computes & validates updated invoice values in integer cents.
 */
async function computeUpdatedInvoiceValues(existingInvoice, body) {
  const { issuedDate, dueDate, notes, lineItems, taxRate, discount, paymentTerms } = body;

  const nextIssuedDate =
    issuedDate !== undefined ? new Date(issuedDate) : new Date(existingInvoice.issuedDate);
  if (Number.isNaN(nextIssuedDate.getTime())) {
    throw new AppError('Invalid invoice date.', 400);
  }

  const nextDueDate =
    dueDate !== undefined ? new Date(dueDate) : new Date(existingInvoice.dueDate);
  if (Number.isNaN(nextDueDate.getTime())) {
    throw new AppError('Invalid due date.', 400);
  }

  const issuedDay = new Date(nextIssuedDate.toISOString().slice(0, 10));
  const dueDay = new Date(nextDueDate.toISOString().slice(0, 10));
  if (dueDay < issuedDay) {
    throw new AppError('Due date cannot be earlier than invoice date.', 400);
  }

  const permittedRates = await getPermittedTaxRates(existingInvoice.taxRate);
  const nextTaxRate =
    taxRate !== undefined && taxRate !== null && taxRate !== ''
      ? Number(taxRate)
      : Number(existingInvoice.taxRate ?? 0);

  if (!Number.isFinite(nextTaxRate) || nextTaxRate < 0 || nextTaxRate > 100 || !permittedRates.includes(nextTaxRate)) {
    throw new AppError(
      `Invalid tax rate (${taxRate}%). Permitted ERP tax rates: ${permittedRates.join('%, ')}%.`,
      400
    );
  }

  const sourceItems = Array.isArray(lineItems) ? lineItems : existingInvoice.lineItems || [];
  if (sourceItems.length === 0) {
    throw new AppError('Invoice must contain at least one valid line item.', 400);
  }

  let subtotalCents = 0;
  let itemDiscCentsTotal = 0;
  let taxCentsTotal = 0;

  const computedItems = sourceItems.map((raw, idx) => {
    const title = String(raw.item || raw.description || '').trim();
    if (!title) {
      throw new AppError(`Invoice item #${idx + 1} requires an item title or description.`, 400);
    }

    const qty = Number(raw.quantity !== undefined ? raw.quantity : 1);
    if (!Number.isFinite(qty) || qty < 1) {
      throw new AppError(`Item "${title}" quantity must be at least 1.`, 400);
    }

    const unitNum = Number(raw.unitPrice);
    if (!Number.isFinite(unitNum) || unitNum < 0) {
      throw new AppError(`Item "${title}" has an invalid amount / unit price.`, 400);
    }

    const unitCents = toCents(unitNum);
    const baseCents = Math.round(qty * unitCents);
    subtotalCents += baseCents;

    let itemDiscCents = 0;
    let discType = 'fixed';
    let discValue = 0;
    if (raw.discount) {
      if (typeof raw.discount === 'object') {
        discType = raw.discount.type === 'percentage' ? 'percentage' : 'fixed';
        discValue = Math.max(0, Number(raw.discount.value) || 0);
        itemDiscCents =
          discType === 'percentage'
            ? Math.round((baseCents * Math.min(100, discValue)) / 100)
            : Math.min(baseCents, toCents(discValue));
      } else {
        discValue = Math.max(0, Number(raw.discount) || 0);
        itemDiscCents = Math.min(baseCents, toCents(discValue));
      }
    }
    itemDiscCentsTotal += itemDiscCents;

    const useItemSpecificRate =
      Array.isArray(lineItems) &&
      raw.taxRate !== undefined &&
      raw.taxRate !== null &&
      raw.taxRate !== '';
    const itemTaxRate = useItemSpecificRate ? Number(raw.taxRate) : nextTaxRate;

    if (!Number.isFinite(itemTaxRate) || itemTaxRate < 0 || itemTaxRate > 100 || !permittedRates.includes(itemTaxRate)) {
      throw new AppError(
        `Item "${title}" tax rate must match permitted tax settings (${permittedRates.join('%, ')}%).`,
        400
      );
    }

    const taxableCents = Math.max(0, baseCents - itemDiscCents);
    const itemTaxCents = Math.round((taxableCents * itemTaxRate) / 100);
    taxCentsTotal += itemTaxCents;

    return {
      item: title,
      description: String(raw.description || '').trim(),
      quantity: qty,
      unitPrice: fromCents(unitCents),
      amount: fromCents(taxableCents + itemTaxCents),
      discount: {
        type: discType,
        value: discValue,
        amount: fromCents(itemDiscCents),
      },
      taxRate: itemTaxRate,
      taxAmount: fromCents(itemTaxCents),
      program: raw.program || null,
    };
  });

  if (subtotalCents <= 0) {
    throw new AppError('Recalculated invoice subtotal must be strictly greater than zero.', 400);
  }

  const extraDiscountNum =
    discount !== undefined ? Number(discount) : Number(existingInvoice.discount || 0);
  if (!Number.isFinite(extraDiscountNum) || extraDiscountNum < 0) {
    throw new AppError('Discount cannot be negative.', 400);
  }

  // If line items have item discounts, avoid double counting when discount is omitted
  const extraDiscCents =
    discount !== undefined ? toCents(extraDiscountNum) : Math.max(0, toCents(existingInvoice.discount) - itemDiscCentsTotal);

  const totalDiscountCents = Math.min(subtotalCents, itemDiscCentsTotal + Math.max(0, extraDiscCents));
  const totalExcludingTaxCents = Math.max(0, subtotalCents - totalDiscountCents);

  if (extraDiscCents > 0) {
    taxCentsTotal = Math.round((totalExcludingTaxCents * nextTaxRate) / 100);
  }

  const totalAmountCents = totalExcludingTaxCents + taxCentsTotal;
  const amountPaidCents = toCents(existingInvoice.amountPaid);
  const balanceDueCents = Math.max(0, totalAmountCents - amountPaidCents);

  return {
    issuedDate: nextIssuedDate,
    dueDate: nextDueDate,
    notes:
      notes !== undefined ? String(notes).trim() : String(existingInvoice.notes || ''),
    paymentTerms:
      paymentTerms !== undefined
        ? String(paymentTerms).trim() || 'Net 15 Days'
        : existingInvoice.paymentTerms || 'Net 15 Days',
    taxRate: nextTaxRate,
    taxAmount: fromCents(taxCentsTotal),
    discount: fromCents(totalDiscountCents),
    subtotal: fromCents(subtotalCents),
    totalExcludingTax: fromCents(totalExcludingTaxCents),
    totalAmount: fromCents(totalAmountCents),
    balanceDue: fromCents(balanceDueCents),
    lineItems: computedItems,
  };
}

/**
 * GET /api/v1/invoice-editing/search
 * Searches invoices by Invoice Number, Student Name, or Student ID (studentCode / ObjectId).
 */
exports.searchInvoicesForEdit = catchAsync(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || 'all').trim();
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));

  const query = {};
  if (status && status !== 'all') {
    query.status = status;
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');

    const [matchingUsers, matchingProfiles, matchingCustomers] = await Promise.all([
      User.find({ $or: [{ fullName: regex }, { studentCode: regex }, { email: regex }] })
        .select('_id')
        .lean(),
      StudentProfile.find({ studentCode: regex }).select('user').lean(),
      Customer.find({ $or: [{ fullName: regex }, { email: regex }] })
        .select('_id')
        .lean(),
    ]);

    const candidateIds = [
      ...new Set([
        ...matchingUsers.map((u) => String(u._id)),
        ...matchingProfiles.map((p) => String(p.user)),
        ...matchingCustomers.map((c) => String(c._id)),
      ]),
    ];

    const orClauses = [{ invoiceNumber: regex }];
    if (mongoose.isValidObjectId(search)) {
      orClauses.push({ _id: search }, { student: search }, { customer: search });
    }
    if (candidateIds.length > 0) {
      orClauses.push({ student: { $in: candidateIds } }, { customer: { $in: candidateIds } });
    }

    query.$or = orClauses;
  }

  const rawInvoices = await Invoice.find(query)
    .populate('customer', 'fullName email phone studentCode')
    .populate('student', 'fullName email phone studentCode')
    .populate('program', 'title code price')
    .populate('branch', 'name code')
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(limit);

  const enriched = await enrichInvoicesList(rawInvoices);

  // Attach lightweight payment/refund count & eligibility flags
  const invIds = enriched.map((i) => i._id);
  const [payAgg, refAgg] = await Promise.all([
    invIds.length > 0
      ? PaymentTransaction.aggregate([
          {
            $match: {
              invoice: { $in: invIds },
              status: { $in: ['Completed', 'Refunded', 'Partially Refunded'] },
            },
          },
          { $group: { _id: '$invoice', count: { $sum: 1 }, total: { $sum: '$amount' } } },
        ])
      : [],
    invIds.length > 0
      ? Refund.aggregate([
          { $match: { invoice: { $in: invIds } } },
          { $group: { _id: '$invoice', count: { $sum: 1 }, total: { $sum: '$amount' } } },
        ])
      : [],
  ]);

  const payMap = new Map(payAgg.map((r) => [String(r._id), r]));
  const refMap = new Map(refAgg.map((r) => [String(r._id), r]));

  const invoices = enriched.map((inv) => {
    const p = payMap.get(String(inv._id));
    const r = refMap.get(String(inv._id));
    const hasPayments = Boolean(p?.count > 0 || Number(inv.amountPaid || 0) > 0);
    const hasRefunds = Boolean(r?.count > 0 || Number(inv.amountRefunded || 0) > 0);
    const isLocked = LOCKED_STATUSES.includes(inv.status) || hasRefunds;

    return {
      ...inv,
      editEligibility: {
        canEdit: !isLocked,
        requiresSensitiveAuthorization: !isLocked && hasPayments,
        hasPayments,
        hasRefunds,
        paymentsCount: p?.count || 0,
        refundsCount: r?.count || 0,
      },
    };
  });

  sendResponse(res, 200, 'Invoices retrieved for editing', { invoices });
});

/**
 * GET /api/v1/invoice-editing/:id
 * Loads a single invoice with eligibility status, financial implications, and edit history.
 */
exports.getInvoiceForEdit = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }

  const raw = await Invoice.findById(id)
    .populate('customer', 'fullName email phone studentCode')
    .populate('student', 'fullName email phone studentCode')
    .populate('program', 'title code price')
    .populate('branch', 'name code');

  if (!raw) {
    throw new AppError('Invoice not found.', 404);
  }

  const [enriched] = await enrichInvoicesList([raw]);
  const [eligibility, editHistory] = await Promise.all([
    evaluateInvoiceEligibility(enriched),
    InvoiceEditAuditLog.find({ invoice: enriched._id })
      .populate('modifiedBy', 'fullName email')
      .sort({ modificationDate: -1, createdAt: -1 })
      .lean(),
  ]);

  sendResponse(res, 200, 'Invoice details loaded for editing', {
    invoice: enriched,
    eligibility,
    editHistory,
  });
});

async function computeUpdatedValuesWithAdvancedTax(existingInvoice, body) {
  const rawItems = Array.isArray(body.lineItems) ? body.lineItems : existingInvoice.lineItems || [];
  const usesAdvancedTax =
    Boolean(body.taxConfigId) ||
    Boolean(body.isTaxExempt) ||
    rawItems.some((it) => Boolean(it.taxConfigId) || Boolean(it.isTaxExempt));

  if (!usesAdvancedTax) {
    return {
      nextCalc: await computeUpdatedInvoiceValues(existingInvoice, body),
      advancedTaxBreakdown: null,
    };
  }

  const baseCalc = await computeUpdatedInvoiceValues(existingInvoice, { ...body, taxRate: 0 });
  const taxCalc = await taxHelpers.calculateTaxBreakdown({
    lineItems: baseCalc.lineItems.map((it, idx) => ({
      ...it,
      taxConfigId: rawItems[idx]?.taxConfigId || null,
      isTaxExempt: Boolean(rawItems[idx]?.isTaxExempt),
    })),
    taxConfigId: body.taxConfigId || null,
    invoiceDiscount: baseCalc.discount,
    invoiceDate: baseCalc.issuedDate,
    isTaxExempt: Boolean(body.isTaxExempt),
    exemptionReason: body.exemptionReason || '',
    fallbackTaxRate:
      body.taxRate !== undefined && body.taxRate !== null && body.taxRate !== ''
        ? Number(body.taxRate)
        : Number(existingInvoice.taxRate ?? 0),
  });

  const updatedLineItems = baseCalc.lineItems.map((it, idx) => ({
    ...it,
    taxRate: taxCalc.items[idx]?.taxRate ?? taxCalc.taxRate,
    taxAmount: taxCalc.items[idx]?.taxAmount ?? 0,
    amount: taxCalc.items[idx]?.amount ?? it.amount,
  }));

  const amountPaidCents = toCents(existingInvoice.amountPaid);
  const totalAmountCents = toCents(taxCalc.totalAmount);
  const balanceDue = fromCents(Math.max(0, totalAmountCents - amountPaidCents));

  return {
    nextCalc: {
      ...baseCalc,
      taxRate: taxCalc.taxRate,
      taxAmount: taxCalc.taxAmount,
      totalExcludingTax: taxCalc.taxableAmount,
      totalAmount: taxCalc.totalAmount,
      balanceDue,
      lineItems: updatedLineItems,
    },
    advancedTaxBreakdown: taxCalc,
  };
}

/**
 * POST /api/v1/invoice-editing/:id/preview
 * Computes previous vs updated values & checks eligibility without saving.
 */
exports.previewInvoiceEdit = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }

  const invoice = await Invoice.findById(id).lean();
  if (!invoice) {
    throw new AppError('Invoice not found.', 404);
  }

  const eligibility = await evaluateInvoiceEligibility(invoice);
  if (!eligibility.canEdit) {
    throw new AppError(eligibility.lockReason || 'This invoice is locked and cannot be edited.', 409);
  }

  const previousValues = buildSnapshot(invoice);
  const { nextCalc } = await computeUpdatedValuesWithAdvancedTax(invoice, req.body);

  if (toCents(nextCalc.totalAmount) < toCents(eligibility.effectiveAmountPaid)) {
    throw new AppError(
      `Updated total (${nextCalc.totalAmount.toFixed(2)} AED) cannot be less than already paid amount (${eligibility.effectiveAmountPaid.toFixed(2)} AED).`,
      400
    );
  }

  const updatedValues = {
    ...previousValues,
    ...nextCalc,
    status:
      toCents(nextCalc.balanceDue) === 0 && toCents(eligibility.effectiveAmountPaid) > 0
        ? 'Paid'
        : invoice.status,
  };

  sendResponse(res, 200, 'Invoice edit comparison calculated successfully', {
    previousValues,
    updatedValues,
    eligibility,
  });
});

/**
 * PUT / PATCH /api/v1/invoice-editing/:id
 * Validates business rules, authorization, financial implications, saves changes safely,
 * and records an immutable InvoiceEditAuditLog entry.
 */
exports.updateEligibleInvoice = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }

  const modificationReason = String(req.body.modificationReason || '').trim();
  if (!modificationReason) {
    throw new AppError('A modification reason is required to audit invoice edits.', 400);
  }

  const invoice = await Invoice.findById(id);
  if (!invoice) {
    throw new AppError('Invoice not found.', 404);
  }

  const eligibility = await evaluateInvoiceEligibility(invoice);
  if (!eligibility.canEdit) {
    throw new AppError(eligibility.lockReason || 'Invoice cannot be modified.', 409);
  }

  const roleSlug = req.user.role?.slug || '';
  if (eligibility.requiresSensitiveAuthorization) {
    if (!ELEVATED_ROLE_SLUGS.includes(roleSlug)) {
      throw new AppError(
        'Sensitive modification authorization required: only Admin or Super Admin can modify partially paid invoices with recorded payments.',
        403
      );
    }
    if (req.body.confirmFinancialImplications !== true) {
      throw new AppError(
        `Financial implications confirmation required before editing partially paid invoice ${invoice.invoiceNumber} (${eligibility.effectiveAmountPaid.toFixed(2)} AED already paid across ${eligibility.paymentsCount} payment(s)).`,
        409
      );
    }
  }

  const previousValues = buildSnapshot(invoice);
  const { nextCalc, advancedTaxBreakdown } = await computeUpdatedValuesWithAdvancedTax(
    invoice,
    req.body
  );

  if (toCents(nextCalc.totalAmount) < toCents(eligibility.effectiveAmountPaid)) {
    throw new AppError(
      `Updated total (${nextCalc.totalAmount.toFixed(2)} AED) cannot be lower than recorded payments (${eligibility.effectiveAmountPaid.toFixed(2)} AED).`,
      400
    );
  }

  const changedFields = [];
  if (new Date(previousValues.issuedDate).toISOString().slice(0, 10) !== nextCalc.issuedDate.toISOString().slice(0, 10)) {
    changedFields.push('issuedDate');
  }
  if (new Date(previousValues.dueDate).toISOString().slice(0, 10) !== nextCalc.dueDate.toISOString().slice(0, 10)) {
    changedFields.push('dueDate');
  }
  if (previousValues.notes !== nextCalc.notes) changedFields.push('notes');
  if (previousValues.taxRate !== nextCalc.taxRate) changedFields.push('taxRate');
  if (previousValues.subtotal !== nextCalc.subtotal) changedFields.push('subtotal');
  if (previousValues.taxAmount !== nextCalc.taxAmount) changedFields.push('taxAmount');
  if (previousValues.totalAmount !== nextCalc.totalAmount) changedFields.push('totalAmount');
  if (JSON.stringify(previousValues.lineItems) !== JSON.stringify(nextCalc.lineItems)) {
    changedFields.push('lineItems');
  }

  // Update only eligible invoice fields; NEVER overwrite amountPaid, amountRefunded, or PaymentTransaction/Refund rows
  invoice.issuedDate = nextCalc.issuedDate;
  invoice.dueDate = nextCalc.dueDate;
  invoice.notes = nextCalc.notes;
  invoice.paymentTerms = nextCalc.paymentTerms;
  invoice.taxRate = nextCalc.taxRate;
  invoice.taxAmount = nextCalc.taxAmount;
  invoice.discount = nextCalc.discount;
  invoice.subtotal = nextCalc.subtotal;
  invoice.totalExcludingTax = nextCalc.totalExcludingTax;
  invoice.totalAmount = nextCalc.totalAmount;
  invoice.balanceDue = nextCalc.balanceDue;
  invoice.lineItems = nextCalc.lineItems;

  if (toCents(nextCalc.balanceDue) === 0 && toCents(eligibility.effectiveAmountPaid) > 0) {
    invoice.status = 'Paid';
  }

  await invoice.save();

  const updatedValues = buildSnapshot(invoice);

  const auditLog = await InvoiceEditAuditLog.create({
    invoice: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    previousValues,
    updatedValues,
    changedFields,
    financialImplications: {
      hasPayments: eligibility.hasPayments,
      hasRefunds: eligibility.hasRefunds,
      paymentsCount: eligibility.paymentsCount,
      effectiveAmountPaid: eligibility.effectiveAmountPaid,
      authorizationConfirmed: Boolean(req.body.confirmFinancialImplications),
    },
    modifiedBy: req.user._id,
    modificationDate: new Date(),
    modificationReason,
  });

  if (advancedTaxBreakdown) {
    await taxHelpers.recordInvoiceTaxSnapshot({
      invoice,
      taxCalc: advancedTaxBreakdown,
      userId: req.user._id,
    });
  }

  const populatedAudit = await InvoiceEditAuditLog.findById(auditLog._id)
    .populate('modifiedBy', 'fullName email')
    .lean();

  const [populatedInvoice] = await enrichInvoicesList([
    await Invoice.findById(invoice._id)
      .populate('customer', 'fullName email phone studentCode')
      .populate('student', 'fullName email phone studentCode')
      .populate('program', 'title code price')
      .populate('branch', 'name code'),
  ]);

  sendResponse(res, 200, `Invoice ${invoice.invoiceNumber} updated and audited successfully`, {
    invoice: populatedInvoice,
    previousValues,
    updatedValues,
    auditLog: populatedAudit,
  });
});

/**
 * GET /api/v1/invoice-editing/:id/history
 * Returns complete immutable edit audit history for an invoice.
 */
exports.getInvoiceEditHistory = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }

  const history = await InvoiceEditAuditLog.find({ invoice: id })
    .populate('modifiedBy', 'fullName email')
    .sort({ modificationDate: -1, createdAt: -1 })
    .lean();

  sendResponse(res, 200, 'Invoice edit history retrieved successfully', { history });
});
