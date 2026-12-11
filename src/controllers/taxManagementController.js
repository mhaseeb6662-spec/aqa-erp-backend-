const mongoose = require('mongoose');
const TaxConfiguration = require('../models/TaxConfiguration');
const { TAX_STATUSES } = require('../models/TaxConfiguration');
const TaxConfigurationAuditLog = require('../models/TaxConfigurationAuditLog');
const InvoiceTaxRecord = require('../models/InvoiceTaxRecord');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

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

function buildConfigSnapshot(cfg) {
  return {
    taxCode: cfg.taxCode,
    taxName: cfg.taxName,
    taxRate: Number(cfg.taxRate),
    taxType: cfg.taxType,
    description: cfg.description || '',
    status: cfg.status,
    effectiveDate: cfg.effectiveDate || null,
    allowExemption: cfg.allowExemption !== false,
  };
}

/**
 * Resolves an active, date-eligible TaxConfiguration by ObjectId or Tax Code.
 */
async function resolveEligibleTaxConfig(identifier, referenceDate = new Date()) {
  if (!identifier) return null;
  const trimmed = String(identifier).trim();
  const lookup = mongoose.isValidObjectId(trimmed)
    ? { _id: trimmed }
    : { taxCode: trimmed.toUpperCase() };

  const cfg = await TaxConfiguration.findOne(lookup).lean();
  if (!cfg) {
    throw new AppError(`Tax configuration "${trimmed}" was not found.`, 404);
  }
  if (cfg.status !== 'Active') {
    throw new AppError(`Tax configuration "${cfg.taxName}" (${cfg.taxCode}) is Inactive.`, 400);
  }
  if (cfg.effectiveDate) {
    const effDay = new Date(cfg.effectiveDate).toISOString().slice(0, 10);
    const refDay = new Date(referenceDate || Date.now()).toISOString().slice(0, 10);
    if (refDay < effDay) {
      throw new AppError(
        `Tax configuration "${cfg.taxName}" (${cfg.taxCode}) is not effective until ${effDay}.`,
        400
      );
    }
  }
  return cfg;
}

/**
 * Centralized, high-precision backend tax calculation engine.
 * Supports multiple eligible items, different tax rates, decimal rates, zero tax, and approved exemptions.
 */
async function calculateTaxBreakdown({
  lineItems = [],
  taxConfigId = null,
  invoiceDiscount = 0,
  invoiceDate = new Date(),
  isTaxExempt = false,
  exemptionReason = '',
  fallbackTaxRate = null,
}) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    throw new AppError('At least one line item is required for tax calculation.', 400);
  }

  let defaultCfg = null;
  if (taxConfigId) {
    defaultCfg = await resolveEligibleTaxConfig(taxConfigId, invoiceDate);
  }

  const trimmedReason = String(exemptionReason || '').trim();
  if (isTaxExempt && !trimmedReason) {
    throw new AppError('An exemption reason is required when applying a tax exemption.', 400);
  }
  if (isTaxExempt && defaultCfg && defaultCfg.allowExemption === false) {
    throw new AppError(
      `Tax exemption is not permitted for "${defaultCfg.taxName}" (${defaultCfg.taxCode}).`,
      400
    );
  }

  // Pre-resolve unique line-level taxConfigIds cleanly
  const itemCfgIds = [
    ...new Set(lineItems.map((it) => it.taxConfigId).filter(Boolean).map(String)),
  ];
  const itemCfgMap = new Map();
  for (const cid of itemCfgIds) {
    itemCfgMap.set(cid, await resolveEligibleTaxConfig(cid, invoiceDate));
  }

  let subtotalCents = 0;
  let itemDiscountCentsTotal = 0;

  const preparedItems = lineItems.map((raw, idx) => {
    const title = String(raw.item || raw.description || `Item #${idx + 1}`).trim();
    const qty = Number(raw.quantity !== undefined ? raw.quantity : 1);
    if (!Number.isFinite(qty) || qty < 1) {
      throw new AppError(`Item "${title}" quantity must be at least 1.`, 400);
    }
    const unitNum = Number(raw.unitPrice);
    if (!Number.isFinite(unitNum) || unitNum < 0) {
      throw new AppError(`Item "${title}" has an invalid unit price.`, 400);
    }

    const unitPriceCents = toCents(unitNum);
    const baseCents = Math.round(qty * unitPriceCents);
    subtotalCents += baseCents;

    let itemDiscCents = 0;
    if (raw.discount) {
      if (typeof raw.discount === 'object') {
        const val = Math.max(0, Number(raw.discount.value) || 0);
        itemDiscCents =
          raw.discount.type === 'percentage'
            ? Math.round((baseCents * Math.min(100, val)) / 100)
            : Math.min(baseCents, toCents(val));
      } else {
        itemDiscCents = Math.min(baseCents, Math.max(0, toCents(raw.discount)));
      }
    }
    itemDiscountCentsTotal += itemDiscCents;

    const itemCfg = raw.taxConfigId ? itemCfgMap.get(String(raw.taxConfigId)) : defaultCfg;
    const itemExempt = Boolean(isTaxExempt || raw.isTaxExempt);

    if (raw.isTaxExempt && itemCfg && itemCfg.allowExemption === false) {
      throw new AppError(
        `Tax exemption is not permitted for item "${title}" under "${itemCfg.taxCode}".`,
        400
      );
    }

    let effectiveRate = 0;
    if (!itemExempt) {
      if (itemCfg) {
        effectiveRate = Number(itemCfg.taxRate);
      } else if (raw.taxRate !== undefined && raw.taxRate !== null && raw.taxRate !== '') {
        const r = Number(raw.taxRate);
        if (!Number.isFinite(r) || r < 0 || r > 100) {
          throw new AppError(`Invalid item tax rate "${raw.taxRate}".`, 400);
        }
        effectiveRate = r;
      } else if (fallbackTaxRate !== null && fallbackTaxRate !== undefined) {
        effectiveRate = Number(fallbackTaxRate);
      }
    }

    const taxableCents = Math.max(0, baseCents - itemDiscCents);
    return {
      raw,
      title,
      qty,
      unitPriceCents,
      baseCents,
      itemDiscCents,
      taxableCents,
      effectiveRate,
      itemExempt,
      itemCfg,
    };
  });

  const extraDiscountNum = Math.max(0, Number(invoiceDiscount) || 0);
  const extraDiscountCents = toCents(extraDiscountNum);
  const netBeforeExtraCents = Math.max(0, subtotalCents - itemDiscountCentsTotal);
  const appliedExtraCents = Math.min(netBeforeExtraCents, extraDiscountCents);
  const totalDiscountCents = itemDiscountCentsTotal + appliedExtraCents;
  const totalTaxableCents = Math.max(0, subtotalCents - totalDiscountCents);

  // Allocate invoice-level discount proportionally across items so mixed tax rates stay cent-exact
  let totalTaxCents = 0;
  let allocatedExtraUsed = 0;
  const computedItems = preparedItems.map((p, idx) => {
    let adjustedTaxableCents = p.taxableCents;
    if (appliedExtraCents > 0 && netBeforeExtraCents > 0) {
      const share =
        idx === preparedItems.length - 1
          ? appliedExtraCents - allocatedExtraUsed
          : Math.round((appliedExtraCents * p.taxableCents) / netBeforeExtraCents);
      allocatedExtraUsed += share;
      adjustedTaxableCents = Math.max(0, p.taxableCents - share);
    }

    const itemTaxCents = p.itemExempt
      ? 0
      : Math.round((adjustedTaxableCents * p.effectiveRate) / 100);
    totalTaxCents += itemTaxCents;

    return {
      item: p.title,
      description: String(p.raw.description || '').trim(),
      quantity: p.qty,
      unitPrice: fromCents(p.unitPriceCents),
      subtotal: fromCents(p.baseCents),
      taxableAmount: fromCents(adjustedTaxableCents),
      taxRate: p.effectiveRate,
      taxAmount: fromCents(itemTaxCents),
      amount: fromCents(adjustedTaxableCents + itemTaxCents),
      isTaxExempt: p.itemExempt,
      taxConfiguration: p.itemCfg?._id || null,
      taxCode: p.itemCfg?.taxCode || '',
      taxName: p.itemCfg?.taxName || '',
      taxType: p.itemCfg?.taxType || '',
    };
  });

  const subtotal = fromCents(subtotalCents);
  const discount = fromCents(totalDiscountCents);
  const taxableAmount = fromCents(totalTaxableCents);
  const taxAmount = fromCents(totalTaxCents);
  const totalAmount = fromCents(totalTaxableCents + totalTaxCents);

  // Summary rate: configured rate if uniform, or weighted effective rate rounded to 2 decimals
  const uniqueRates = [...new Set(computedItems.map((it) => it.taxRate))];
  const summaryTaxRate = isTaxExempt
    ? 0
    : uniqueRates.length === 1
    ? uniqueRates[0]
    : defaultCfg
    ? Number(defaultCfg.taxRate)
    : totalTaxableCents > 0
    ? Number(((totalTaxCents / totalTaxableCents) * 100).toFixed(2))
    : 0;

  return {
    taxConfiguration: defaultCfg,
    subtotal,
    discount,
    taxableAmount,
    taxRate: summaryTaxRate,
    taxAmount,
    totalAmount,
    isExempt: Boolean(isTaxExempt),
    exemptionReason: trimmedReason,
    items: computedItems,
  };
}

/**
 * Persists an immutable historical tax snapshot for an invoice.
 */
async function recordInvoiceTaxSnapshot({ invoice, taxCalc, userId }) {
  return InvoiceTaxRecord.create({
    invoice: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    taxConfiguration: taxCalc.taxConfiguration?._id || null,
    taxCode: taxCalc.taxConfiguration?.taxCode || '',
    taxName: taxCalc.taxConfiguration?.taxName || (taxCalc.isExempt ? 'Tax Exempt' : ''),
    taxType: taxCalc.taxConfiguration?.taxType || (taxCalc.isExempt ? 'Exempt' : ''),
    taxRate: taxCalc.taxRate,
    subtotal: taxCalc.subtotal,
    discount: taxCalc.discount,
    taxableAmount: taxCalc.taxableAmount,
    taxAmount: taxCalc.taxAmount,
    totalAmount: taxCalc.totalAmount,
    isExempt: taxCalc.isExempt,
    exemptionReason: taxCalc.exemptionReason || '',
    itemTaxSnapshots: taxCalc.items.map((it) => ({
      item: it.item,
      taxConfiguration: it.taxConfiguration,
      taxCode: it.taxCode,
      taxName: it.taxName,
      taxType: it.taxType,
      taxableAmount: it.taxableAmount,
      taxRate: it.taxRate,
      taxAmount: it.taxAmount,
      isExempt: it.isTaxExempt,
    })),
    appliedBy: userId,
    appliedAt: new Date(),
  });
}

/**
 * GET /api/v1/tax-management/configs
 * Lists tax configurations with search and status filters.
 */
exports.getTaxConfigurations = catchAsync(async (req, res) => {
  const { search = '', status = 'all', activeForDate = '' } = req.query;
  const query = {};

  if (status && status !== 'all') {
    if (!TAX_STATUSES.includes(status)) {
      throw new AppError(`Invalid tax status filter. Allowed: ${TAX_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
  }

  if (activeForDate) {
    const dt = new Date(activeForDate);
    if (Number.isNaN(dt.getTime())) throw new AppError('Invalid activeForDate filter.', 400);
    dt.setUTCHours(23, 59, 59, 999);
    query.$and = [
      ...(query.$and || []),
      { $or: [{ effectiveDate: null }, { effectiveDate: { $lte: dt } }] },
    ];
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const regex = new RegExp(escapeRegex(trimmed), 'i');
    query.$or = [{ taxCode: regex }, { taxName: regex }, { taxType: regex }, { description: regex }];
  }

  const configurations = await TaxConfiguration.find(query)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .sort({ status: 1, taxName: 1 })
    .lean();

  sendResponse(res, 200, 'Tax configurations retrieved successfully', { configurations });
});

/**
 * POST /api/v1/tax-management/configs
 * Creates a new tax configuration and immutable audit entry. Restricted to authorized Admins.
 */
exports.createTaxConfiguration = catchAsync(async (req, res) => {
  const {
    taxName,
    taxCode,
    taxRate,
    taxType,
    description = '',
    status = 'Active',
    effectiveDate = null,
    allowExemption = true,
  } = req.body;

  const trimmedName = String(taxName || '').trim();
  const normalizedCode = String(taxCode || '').trim().toUpperCase();
  const trimmedType = String(taxType || '').trim();

  if (!trimmedName) throw new AppError('Tax Name is required.', 400);
  if (!normalizedCode) throw new AppError('Tax Code is required.', 400);
  if (!trimmedType) throw new AppError('Tax Type is required.', 400);

  const parsedRate = Number(taxRate);
  if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
    throw new AppError('Tax Rate must be a valid percentage between 0 and 100.', 400);
  }

  if (!TAX_STATUSES.includes(status)) {
    throw new AppError(`Invalid status. Allowed: ${TAX_STATUSES.join(', ')}`, 400);
  }

  let parsedEffectiveDate = null;
  if (effectiveDate !== null && effectiveDate !== undefined && String(effectiveDate).trim() !== '') {
    parsedEffectiveDate = new Date(effectiveDate);
    if (Number.isNaN(parsedEffectiveDate.getTime())) {
      throw new AppError('Invalid Effective Date.', 400);
    }
  }

  const dup = await TaxConfiguration.exists({
    $or: [{ taxCode: normalizedCode }, { normalizedName: trimmedName.toLowerCase() }],
  });
  if (dup) {
    throw new AppError(`A tax configuration with code "${normalizedCode}" or name "${trimmedName}" already exists.`, 409);
  }

  const created = await TaxConfiguration.create({
    taxCode: normalizedCode,
    taxName: trimmedName,
    normalizedName: trimmedName.toLowerCase(),
    taxRate: Math.round(parsedRate * 10000) / 10000,
    taxType: trimmedType,
    description: String(description || '').trim(),
    status,
    effectiveDate: parsedEffectiveDate,
    allowExemption: Boolean(allowExemption),
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });

  await TaxConfigurationAuditLog.create({
    taxConfiguration: created._id,
    taxCode: created.taxCode,
    action: 'CREATED',
    previousValues: null,
    updatedValues: buildConfigSnapshot(created),
    modificationReason: 'Initial tax configuration created',
    modifiedBy: req.user._id,
    modifiedAt: new Date(),
  });

  const populated = await TaxConfiguration.findById(created._id)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .lean();

  sendResponse(res, 201, 'Tax configuration created successfully', { configuration: populated });
});

/**
 * PUT / PATCH /api/v1/tax-management/configs/:id
 * Updates tax configuration & writes immutable TaxConfigurationAuditLog without changing old invoices.
 */
exports.updateTaxConfiguration = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid tax configuration ID.', 400);
  }

  const cfg = await TaxConfiguration.findById(id);
  if (!cfg) {
    throw new AppError('Tax configuration not found.', 404);
  }

  const {
    taxName,
    taxCode,
    taxRate,
    taxType,
    description,
    status,
    effectiveDate,
    allowExemption,
    modificationReason = '',
  } = req.body;

  const previousValues = buildConfigSnapshot(cfg);

  if (taxName !== undefined) {
    const trimmedName = String(taxName || '').trim();
    if (!trimmedName) throw new AppError('Tax Name cannot be empty.', 400);
    const dupName = await TaxConfiguration.exists({
      normalizedName: trimmedName.toLowerCase(),
      _id: { $ne: cfg._id },
    });
    if (dupName) throw new AppError(`Tax Name "${trimmedName}" already exists.`, 409);
    cfg.taxName = trimmedName;
    cfg.normalizedName = trimmedName.toLowerCase();
  }

  if (taxCode !== undefined) {
    const normalizedCode = String(taxCode || '').trim().toUpperCase();
    if (!normalizedCode) throw new AppError('Tax Code cannot be empty.', 400);
    const dupCode = await TaxConfiguration.exists({
      taxCode: normalizedCode,
      _id: { $ne: cfg._id },
    });
    if (dupCode) throw new AppError(`Tax Code "${normalizedCode}" already exists.`, 409);
    cfg.taxCode = normalizedCode;
  }

  if (taxRate !== undefined) {
    const parsedRate = Number(taxRate);
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
      throw new AppError('Tax Rate must be between 0 and 100.', 400);
    }
    cfg.taxRate = Math.round(parsedRate * 10000) / 10000;
  }

  if (taxType !== undefined) {
    const trimmedType = String(taxType || '').trim();
    if (!trimmedType) throw new AppError('Tax Type cannot be empty.', 400);
    cfg.taxType = trimmedType;
  }

  if (description !== undefined) {
    cfg.description = String(description || '').trim();
  }

  if (effectiveDate !== undefined) {
    if (effectiveDate === null || String(effectiveDate).trim() === '') {
      cfg.effectiveDate = null;
    } else {
      const dt = new Date(effectiveDate);
      if (Number.isNaN(dt.getTime())) throw new AppError('Invalid Effective Date.', 400);
      cfg.effectiveDate = dt;
    }
  }

  if (allowExemption !== undefined) {
    cfg.allowExemption = Boolean(allowExemption);
  }

  let action = 'UPDATED';
  if (status !== undefined) {
    if (!TAX_STATUSES.includes(status)) {
      throw new AppError(`Invalid tax status. Allowed: ${TAX_STATUSES.join(', ')}`, 400);
    }
    if (status !== cfg.status) {
      action = 'STATUS_CHANGED';
    }
    cfg.status = status;
  }

  cfg.updatedBy = req.user._id;
  await cfg.save();

  const updatedValues = buildConfigSnapshot(cfg);

  await TaxConfigurationAuditLog.create({
    taxConfiguration: cfg._id,
    taxCode: cfg.taxCode,
    action,
    previousValues,
    updatedValues,
    modificationReason: String(modificationReason || '').trim() || 'Updated tax configuration',
    modifiedBy: req.user._id,
    modifiedAt: new Date(),
  });

  const populated = await TaxConfiguration.findById(cfg._id)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .lean();

  sendResponse(res, 200, 'Tax configuration updated successfully (historical invoices remain unchanged)', {
    configuration: populated,
  });
});

/**
 * DELETE /api/v1/tax-management/configs/:id
 * Permanently removes an unwanted tax configuration while preserving immutable audit logs
 * and historical InvoiceTaxRecord snapshots.
 */
exports.deleteTaxConfiguration = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid tax configuration ID.', 400);
  }

  const cfg = await TaxConfiguration.findById(id);
  if (!cfg) {
    throw new AppError('Tax configuration not found.', 404);
  }

  const previousValues = buildConfigSnapshot(cfg);

  await TaxConfigurationAuditLog.create({
    taxConfiguration: cfg._id,
    taxCode: cfg.taxCode,
    action: 'DELETED',
    previousValues,
    updatedValues: { ...previousValues, deleted: true },
    modificationReason: String(req.body?.modificationReason || 'Removed by administrator').trim(),
    modifiedBy: req.user._id,
    modifiedAt: new Date(),
  });

  await TaxConfiguration.deleteOne({ _id: cfg._id });

  sendResponse(res, 200, 'Tax configuration removed permanently', {
    deletedId: id,
    taxCode: cfg.taxCode,
  });
});

/**
 * GET /api/v1/tax-management/configs/:id/history
 * Returns immutable audit history for a specific tax configuration.
 */
exports.getTaxConfigurationHistory = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid tax configuration ID.', 400);
  }

  const history = await TaxConfigurationAuditLog.find({ taxConfiguration: id })
    .populate('modifiedBy', 'fullName email')
    .sort({ modifiedAt: -1, createdAt: -1 })
    .lean();

  sendResponse(res, 200, 'Tax configuration audit history retrieved', { history });
});

/**
 * POST /api/v1/tax-management/calculate
 * Backend validation & calculation preview for eligible items and tax configurations.
 */
exports.calculateInvoiceTaxPreview = catchAsync(async (req, res) => {
  const breakdown = await calculateTaxBreakdown({
    lineItems: req.body.lineItems,
    taxConfigId: req.body.taxConfigId || null,
    invoiceDiscount: req.body.discount || 0,
    invoiceDate: req.body.invoiceDate || req.body.issuedDate || new Date(),
    isTaxExempt: Boolean(req.body.isTaxExempt),
    exemptionReason: req.body.exemptionReason || '',
    fallbackTaxRate: req.body.fallbackTaxRate ?? null,
  });

  sendResponse(res, 200, 'Tax calculation completed successfully', { calculation: breakdown });
});

/**
 * GET /api/v1/tax-management/invoices/:invoiceId/tax-record
 * Retrieves the preserved historical tax snapshot for an invoice.
 */
exports.getInvoiceTaxHistoryRecord = catchAsync(async (req, res) => {
  const { invoiceId } = req.params;
  if (!mongoose.isValidObjectId(invoiceId)) {
    throw new AppError('Invalid invoice ID.', 400);
  }

  const records = await InvoiceTaxRecord.find({ invoice: invoiceId })
    .populate('taxConfiguration', 'taxCode taxName taxRate taxType status')
    .populate('appliedBy', 'fullName email')
    .sort({ appliedAt: -1, createdAt: -1 })
    .lean();

  sendResponse(res, 200, 'Historical invoice tax records retrieved', {
    latestRecord: records[0] || null,
    records,
  });
});

module.exports._helpers = {
  calculateTaxBreakdown,
  recordInvoiceTaxSnapshot,
  resolveEligibleTaxConfig,
  toCents,
  fromCents,
};
