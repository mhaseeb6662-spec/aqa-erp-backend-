const mongoose = require('mongoose');
const Program = require('../models/Program');
const Branch = require('../models/Branch');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const Customer = require('../models/Customer');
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

function parseProgramIds(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const cleaned = [];
  const seen = new Set();

  for (const item of items) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    if (!mongoose.isValidObjectId(trimmed)) {
      throw new AppError(`Invalid program ID "${trimmed}" in filter.`, 400);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
  }
  return cleaned;
}

function parseCalendarDate(raw, isEnd) {
  if (!raw || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) {
    throw new AppError(`Invalid calendar date "${trimmed}".`, 400);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    if (isEnd) dt.setUTCHours(23, 59, 59, 999);
    else dt.setUTCHours(0, 0, 0, 0);
  } else if (isEnd) {
    dt.setUTCHours(23, 59, 59, 999);
  }
  return dt;
}

function formatMonthLabel(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || '—';
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function escapeCsvCell(value) {
  const raw = String(value === null || value === undefined ? '' : value);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

/**
 * Core single-source financial query builder supporting:
 * - Multiple deduplicated Program IDs
 * - Custom calendar startDate / endDate range
 * - Optional Branch filter
 * Returns Program-wise Revenue, Branch-wise Revenue, Monthly Revenue, and Transaction Records
 * with strict deduplication and integer-cent precision.
 */
async function computeFilteredFinancialReports(queryParams = {}) {
  const { programIds: rawProgramIds, programs: rawProgramsAlias, startDate = '', endDate = '', branchId = '' } =
    queryParams;

  const uniqueProgramIds = parseProgramIds(rawProgramIds || rawProgramsAlias);

  const parsedStart = parseCalendarDate(startDate, false);
  const parsedEnd = parseCalendarDate(endDate, true);
  if (parsedStart && parsedEnd && parsedStart > parsedEnd) {
    throw new AppError('Start Date cannot be later than End Date.', 400);
  }

  let validBranchId = null;
  if (branchId && branchId !== 'all') {
    if (!mongoose.isValidObjectId(branchId)) {
      throw new AppError('Invalid branch ID filter.', 400);
    }
    validBranchId = String(branchId);
  }

  // Validate selected programs exist in existing Program management
  const allPrograms = await Program.find({ status: { $ne: 'archived' } })
    .select('title code category price status')
    .sort({ title: 1 })
    .lean();

  const programCatalogMap = new Map(allPrograms.map((p) => [String(p._id), p]));
  const selectedPrograms = [];
  for (const pid of uniqueProgramIds) {
    const found = programCatalogMap.get(pid) || (await Program.findById(pid).select('title code category price status').lean());
    if (!found) {
      throw new AppError(`Selected program "${pid}" was not found.`, 404);
    }
    programCatalogMap.set(String(found._id), found);
    selectedPrograms.push(found);
  }

  // Fetch matching Invoices from DB (filtering cancelled/draft out of revenue ONLY if not applicable?
  // Preserve existing financeController convention: exclude Cancelled from active revenue invoices)
  const invoiceQuery = {
    status: { $ne: 'Cancelled' },
  };
  if (validBranchId) {
    invoiceQuery.branch = validBranchId;
  }
  if (parsedStart || parsedEnd) {
    const rangeClause = {};
    if (parsedStart) rangeClause.$gte = parsedStart;
    if (parsedEnd) rangeClause.$lte = parsedEnd;
    invoiceQuery.$or = [
      { issuedDate: rangeClause },
      { issuedDate: null, createdAt: rangeClause },
    ];
  }
  if (uniqueProgramIds.length > 0) {
    const progObjIds = uniqueProgramIds.map((id) => new mongoose.Types.ObjectId(id));
    const programMatchOr = [
      { program: { $in: progObjIds } },
      { 'lineItems.program': { $in: progObjIds } },
    ];
    if (invoiceQuery.$or) {
      invoiceQuery.$and = [{ $or: invoiceQuery.$or }, { $or: programMatchOr }];
      delete invoiceQuery.$or;
    } else {
      invoiceQuery.$or = programMatchOr;
    }
  }

  const rawInvoices = await Invoice.find(invoiceQuery)
    .populate('program', 'title code category price')
    .populate('branch', 'name code city')
    .populate('customer', 'fullName email studentCode')
    .populate('student', 'fullName email studentCode')
    .sort({ issuedDate: -1, createdAt: -1 })
    .lean();

  // Deduplicate invoices strictly by _id
  const seenInvoiceIds = new Set();
  const matchedInvoices = [];
  for (const inv of rawInvoices) {
    const key = String(inv._id);
    if (!seenInvoiceIds.has(key)) {
      seenInvoiceIds.add(key);
      matchedInvoices.push(inv);
    }
  }

  // Fetch actual PaymentTransactions and Refunds linked to the matched invoices
  // Apply uniform invoice scoping so empty selection and selecting all programs reconcile cleanly.
  const matchedInvoiceIds = matchedInvoices.map((i) => i._id);

  const paymentQuery = {
    status: { $in: ['Completed', 'Partially Refunded', 'Refunded'] },
    invoice: { $in: matchedInvoiceIds },
  };
  if (parsedStart || parsedEnd) {
    const rangeClause = {};
    if (parsedStart) rangeClause.$gte = parsedStart;
    if (parsedEnd) rangeClause.$lte = parsedEnd;
    paymentQuery.$or = [
      { paidAt: rangeClause },
      { paidAt: null, createdAt: rangeClause },
    ];
  }

  const refundQuery = {
    status: 'Processed',
    invoice: { $in: matchedInvoiceIds },
  };
  if (parsedStart || parsedEnd) {
    const rangeClause = {};
    if (parsedStart) rangeClause.$gte = parsedStart;
    if (parsedEnd) rangeClause.$lte = parsedEnd;
    refundQuery.$or = [
      { processedAt: rangeClause },
      { processedAt: null, createdAt: rangeClause },
    ];
  }

  const [rawPayments, rawRefunds] = await Promise.all([
    PaymentTransaction.find(paymentQuery)
      .populate('invoice', 'invoiceNumber program branch customer student totalAmount issuedDate')
      .populate('customer', 'fullName email')
      .sort({ paidAt: -1, createdAt: -1 })
      .lean(),
    Refund.find(refundQuery)
      .populate('invoice', 'invoiceNumber program branch')
      .sort({ processedAt: -1, createdAt: -1 })
      .lean(),
  ]);

  // Deduplicate PaymentTransactions & Refunds strictly
  const seenPaymentIds = new Set();
  const matchedPayments = [];
  for (const p of rawPayments) {
    const idStr = String(p._id);
    if (!seenPaymentIds.has(idStr)) {
      seenPaymentIds.add(idStr);
      matchedPayments.push(p);
    }
  }

  const seenRefundIds = new Set();
  const matchedRefunds = [];
  for (const r of rawRefunds) {
    const idStr = String(r._id);
    if (!seenRefundIds.has(idStr)) {
      seenRefundIds.add(idStr);
      matchedRefunds.push(r);
    }
  }

  // Enrich customer names from Customer fallback when User ref isn't populated
  const missingCustIds = new Set();
  for (const inv of matchedInvoices) {
    if (inv.student && !inv.student.fullName) missingCustIds.add(String(inv.student));
    if (inv.customer && !inv.customer.fullName) missingCustIds.add(String(inv.customer));
  }
  for (const pay of matchedPayments) {
    if (pay.customer && !pay.customer.fullName) missingCustIds.add(String(pay.customer));
  }
  const custFallbackMap = new Map();
  if (missingCustIds.size > 0) {
    const custDocs = await Customer.find({ _id: { $in: Array.from(missingCustIds) } })
      .select('fullName email')
      .lean();
    for (const c of custDocs) custFallbackMap.set(String(c._id), c);
  }

  // Map invoiceId -> resolved primary programId (preserving selected program priority for multi-item invoices)
  const selectedProgSet = new Set(uniqueProgramIds);
  const paymentsByInvoice = new Map();
  const refundsByInvoice = new Map();

  for (const pay of matchedPayments) {
    const invKey = String(pay.invoice?._id || pay.invoice || '');
    if (!invKey) continue;
    paymentsByInvoice.set(invKey, (paymentsByInvoice.get(invKey) || 0) + toCents(pay.amount));
  }
  for (const ref of matchedRefunds) {
    const invKey = String(ref.invoice?._id || ref.invoice || '');
    if (!invKey) continue;
    refundsByInvoice.set(invKey, (refundsByInvoice.get(invKey) || 0) + toCents(ref.amount));
  }

  function resolveInvoiceProgramIds(inv) {
    const foundIds = new Set();
    if (inv.program?._id) foundIds.add(String(inv.program._id));
    else if (inv.program) foundIds.add(String(inv.program));

    for (const li of inv.lineItems || []) {
      if (li.program) foundIds.add(String(li.program));
    }
    if (selectedProgSet.size > 0) {
      return [...foundIds].filter((id) => selectedProgSet.has(id));
    }
    return [...foundIds];
  }

  function getInvoiceSelectionRatio(inv) {
    if (selectedProgSet.size > 0 && (inv.lineItems || []).some((li) => li.program)) {
      const taggedItems = (inv.lineItems || []).filter((li) => li.program);
      const selectedItems = taggedItems.filter((li) => selectedProgSet.has(String(li.program)));
      if (taggedItems.length > selectedItems.length && selectedItems.length > 0) {
        return (
          selectedItems.reduce((s, li) => s + toCents(li.amount), 0) /
          Math.max(1, taggedItems.reduce((s, li) => s + toCents(li.amount), 0))
        );
      }
    }
    return 1;
  }

  const invoiceRatioMap = new Map();
  const invoiceAttributedMap = new Map();

  // Build Program-wise Revenue map
  const programAgg = new Map();
  const programsToInitialize = selectedPrograms.length > 0 ? selectedPrograms : allPrograms;
  for (const prog of programsToInitialize) {
    programAgg.set(String(prog._id), {
      programId: String(prog._id),
      programName: prog.title,
      programCode: prog.code || '',
      category: prog.category || '',
      price: Number(prog.price || 0),
      invoicesCount: 0,
      invoicedCents: 0,
      collectedCents: 0,
      refundedCents: 0,
      taxCents: 0,
      seenInvoices: new Set(),
    });
  }

  // Branch-wise Revenue map
  const branchAgg = new Map();
  let unassignedBranchInvoicedCents = 0;

  let totalInvoicedCents = 0;
  let totalTaxCents = 0;

  for (const inv of matchedInvoices) {
    const invIdStr = String(inv._id);
    const matchedProgIds = resolveInvoiceProgramIds(inv);
    const ratio = getInvoiceSelectionRatio(inv);
    invoiceRatioMap.set(invIdStr, ratio);

    // Strictly count collections/refunds from verified PaymentTransaction / Refund records inside date window
    const rawCollectedCents = paymentsByInvoice.get(invIdStr) || 0;
    const rawRefundCents = refundsByInvoice.get(invIdStr) || 0;

    const invInvoicedCents = Math.round(toCents(inv.totalAmount) * ratio);
    const invTaxCents = Math.round(toCents(inv.taxAmount) * ratio);
    const invCollectedCents = Math.round(rawCollectedCents * ratio);
    const invRefundCents = Math.round(rawRefundCents * ratio);

    invoiceAttributedMap.set(invIdStr, {
      invoicedCents: invInvoicedCents,
      collectedCents: invCollectedCents,
      refundCents: invRefundCents,
      taxCents: invTaxCents,
    });

    totalInvoicedCents += invInvoicedCents;
    totalTaxCents += invTaxCents;

    // Attribute cleanly per program bucket (avoid duplicating invoice across multiple buckets unless split per line item)
    if (matchedProgIds.length === 1) {
      const pid = matchedProgIds[0];
      if (!programAgg.has(pid)) {
        const pMeta = programCatalogMap.get(pid);
        programAgg.set(pid, {
          programId: pid,
          programName: pMeta?.title || inv.program?.title || 'Program',
          programCode: pMeta?.code || inv.program?.code || '',
          category: pMeta?.category || '',
          price: Number(pMeta?.price || 0),
          invoicesCount: 0,
          invoicedCents: 0,
          collectedCents: 0,
          refundedCents: 0,
          taxCents: 0,
          seenInvoices: new Set(),
        });
      }
      const bucket = programAgg.get(pid);
      if (!bucket.seenInvoices.has(invIdStr)) {
        bucket.seenInvoices.add(invIdStr);
        bucket.invoicesCount += 1;
        bucket.invoicedCents += invInvoicedCents;
        bucket.collectedCents += invCollectedCents;
        bucket.refundedCents += invRefundCents;
        bucket.taxCents += invTaxCents;
      }
    } else if (matchedProgIds.length > 1) {
      const taggedItems = (inv.lineItems || []).filter(
        (li) => li.program && matchedProgIds.includes(String(li.program))
      );
      const taggedSumCents = taggedItems.reduce((s, li) => s + toCents(li.amount), 0);

      for (const pid of matchedProgIds) {
        const bucket = programAgg.get(pid);
        if (!bucket) continue;
        let share = 1 / matchedProgIds.length;
        if (taggedSumCents > 0) {
          const progItemCents = taggedItems
            .filter((li) => String(li.program) === pid)
            .reduce((s, li) => s + toCents(li.amount), 0);
          share = progItemCents / taggedSumCents;
        }
        if (!bucket.seenInvoices.has(invIdStr)) {
          bucket.seenInvoices.add(invIdStr);
          bucket.invoicesCount += 1;
          bucket.invoicedCents += Math.round(invInvoicedCents * share);
          bucket.collectedCents += Math.round(invCollectedCents * share);
          bucket.refundedCents += Math.round(invRefundCents * share);
          bucket.taxCents += Math.round(invTaxCents * share);
        }
      }
    }

    // Branch attribution
    if (inv.branch && inv.branch._id) {
      const bId = String(inv.branch._id);
      const bBucket = branchAgg.get(bId) || {
        branchId: bId,
        branchName: inv.branch.name || 'Unnamed Branch',
        branchCode: inv.branch.code || '',
        city: inv.branch.city || '',
        invoicesCount: 0,
        invoicedCents: 0,
        collectedCents: 0,
        refundedCents: 0,
      };
      bBucket.invoicesCount += 1;
      bBucket.invoicedCents += invInvoicedCents;
      bBucket.collectedCents += invCollectedCents;
      bBucket.refundedCents += invRefundCents;
      branchAgg.set(bId, bBucket);
    } else {
      unassignedBranchInvoicedCents += invInvoicedCents;
    }
  }

  // Monthly Revenue rollup from verified completed payments & processed refunds
  const monthlyMap = new Map();
  let totalCollectedCents = 0;
  let totalRefundedCents = 0;

  for (const pay of matchedPayments) {
    const invKey = String(pay.invoice?._id || pay.invoice || '');
    const ratio = invKey && invoiceRatioMap.has(invKey) ? invoiceRatioMap.get(invKey) : 1;
    const cents = Math.round(toCents(pay.amount) * ratio);
    totalCollectedCents += cents;
    const dt = new Date(pay.paidAt || pay.createdAt);
    const period = dt.toISOString().slice(0, 7);
    const entry = monthlyMap.get(period) || {
      period,
      monthName: formatMonthLabel(period),
      collectedCents: 0,
      refundsCents: 0,
      transactionCount: 0,
    };
    entry.collectedCents += cents;
    entry.transactionCount += 1;
    monthlyMap.set(period, entry);
  }

  for (const ref of matchedRefunds) {
    const invKey = String(ref.invoice?._id || ref.invoice || '');
    const ratio = invKey && invoiceRatioMap.has(invKey) ? invoiceRatioMap.get(invKey) : 1;
    const cents = Math.round(toCents(ref.amount) * ratio);
    totalRefundedCents += cents;
    const dt = new Date(ref.processedAt || ref.createdAt);
    const period = dt.toISOString().slice(0, 7);
    const entry = monthlyMap.get(period) || {
      period,
      monthName: formatMonthLabel(period),
      collectedCents: 0,
      refundsCents: 0,
      transactionCount: 0,
    };
    entry.refundsCents += cents;
    monthlyMap.set(period, entry);
  }

  const programWiseRevenue = Array.from(programAgg.values())
    .filter((p) => selectedPrograms.length > 0 || p.invoicesCount > 0 || p.invoicedCents > 0)
    .sort((a, b) => b.invoicedCents - a.invoicedCents || a.programName.localeCompare(b.programName))
    .map((p) => ({
      programId: p.programId,
      programName: p.programName,
      programCode: p.programCode,
      category: p.category,
      price: p.price,
      invoicesCount: p.invoicesCount,
      invoicedAmount: fromCents(p.invoicedCents),
      collectedAmount: fromCents(p.collectedCents),
      refundedAmount: fromCents(p.refundedCents),
      netRevenue: fromCents(p.collectedCents - p.refundedCents),
      taxCollected: fromCents(p.taxCents),
      sharePercentage:
        totalInvoicedCents > 0 ? Number(((p.invoicedCents / totalInvoicedCents) * 100).toFixed(2)) : 0,
    }));

  const branchWiseRevenue = Array.from(branchAgg.values())
    .sort((a, b) => b.invoicedCents - a.invoicedCents)
    .map((b) => ({
      branchId: b.branchId,
      branchName: b.branchName,
      branchCode: b.branchCode,
      city: b.city,
      invoicesCount: b.invoicesCount,
      invoicedAmount: fromCents(b.invoicedCents),
      collectedAmount: fromCents(b.collectedCents),
      refundedAmount: fromCents(b.refundedCents),
      netRevenue: fromCents(b.collectedCents - b.refundedCents),
      sharePercentage:
        totalInvoicedCents > 0 ? Number(((b.invoicedCents / totalInvoicedCents) * 100).toFixed(2)) : 0,
    }));

  const monthlyRevenue = Array.from(monthlyMap.values())
    .sort((a, b) => a.period.localeCompare(b.period))
    .map((m) => ({
      period: m.period,
      monthName: m.monthName,
      transactionCount: m.transactionCount,
      collectedRevenue: fromCents(m.collectedCents),
      refunds: fromCents(m.refundsCents),
      netRevenue: fromCents(m.collectedCents - m.refundsCents),
    }));

  // Transaction Report Rows (invoices enriched cleanly)
  const transactions = matchedInvoices.map((inv) => {
    const stuObj =
      (inv.student && inv.student.fullName ? inv.student : null) ||
      (inv.customer && inv.customer.fullName ? inv.customer : null) ||
      custFallbackMap.get(String(inv.student || inv.customer)) ||
      {};
    const progIds = resolveInvoiceProgramIds(inv);
    const progNames = progIds
      .map((id) => programCatalogMap.get(id)?.title)
      .filter(Boolean)
      .join(', ');

    const attr = invoiceAttributedMap.get(String(inv._id));

    return {
      _id: inv._id,
      invoiceNumber: inv.invoiceNumber,
      transactionDate: inv.issuedDate || inv.createdAt,
      studentName: stuObj.fullName || 'Customer / Student',
      studentCode: stuObj.studentCode || '',
      programName: progNames || inv.program?.title || 'Multiple / General',
      branchName: inv.branch?.name || 'Unassigned',
      totalAmount: attr ? fromCents(attr.invoicedCents) : Number(inv.totalAmount || 0),
      amountPaid: attr ? fromCents(attr.collectedCents) : Number(inv.amountPaid || 0),
      amountRefunded: attr ? fromCents(attr.refundCents) : Number(inv.amountRefunded || 0),
      balanceDue: Number(inv.balanceDue || 0),
      taxAmount: attr ? fromCents(attr.taxCents) : Number(inv.taxAmount || 0),
      status: inv.status,
    };
  });

  const netCollectedCents = totalCollectedCents - totalRefundedCents;

  return {
    summary: {
      invoicesCount: matchedInvoices.length,
      paymentsCount: matchedPayments.length,
      refundsCount: matchedRefunds.length,
      totalInvoicedAmount: fromCents(totalInvoicedCents),
      totalCollectedRevenue: fromCents(totalCollectedCents),
      totalRefunds: fromCents(totalRefundedCents),
      netRevenue: fromCents(netCollectedCents),
      totalTaxAmount: fromCents(totalTaxCents),
      unassignedBranchInvoiced: fromCents(unassignedBranchInvoicedCents),
      currency: 'AED',
    },
    programWiseRevenue,
    branchWiseRevenue,
    monthlyRevenue,
    transactions,
    selectedPrograms: selectedPrograms.map((p) => ({
      _id: p._id,
      title: p.title,
      code: p.code || '',
      price: p.price || 0,
    })),
    appliedFilters: {
      programIds: uniqueProgramIds,
      startDate: parsedStart ? parsedStart.toISOString().slice(0, 10) : '',
      endDate: parsedEnd ? parsedEnd.toISOString().slice(0, 10) : '',
      branchId: validBranchId || '',
    },
  };
}

/**
 * GET /api/v1/financial-report-filters/programs
 * Retrieves searchable programs from existing Program Management + available financial date bounds.
 */
exports.getFilterableProgramsAndBounds = catchAsync(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const query = { status: { $ne: 'archived' } };
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [{ title: regex }, { code: regex }, { category: regex }];
  }

  const [programs, branches, dateBoundsAgg] = await Promise.all([
    Program.find(query).select('title code category price status').sort({ title: 1 }).lean(),
    Branch.find({ isActive: true }).select('name code city').sort({ name: 1 }).lean(),
    Invoice.aggregate([
      {
        $group: {
          _id: null,
          minDate: { $min: { $ifNull: ['$issuedDate', '$createdAt'] } },
          maxDate: { $max: { $ifNull: ['$issuedDate', '$createdAt'] } },
        },
      },
    ]),
  ]);

  const bounds = dateBoundsAgg[0] || {};
  sendResponse(res, 200, 'Filterable programs and date bounds retrieved', {
    programs,
    branches,
    dateBounds: {
      minDate: bounds.minDate ? new Date(bounds.minDate).toISOString().slice(0, 10) : null,
      maxDate: bounds.maxDate ? new Date(bounds.maxDate).toISOString().slice(0, 10) : null,
    },
  });
});

/**
 * GET /api/v1/financial-report-filters/report
 * Generates multi-program & custom-date filtered revenue reports without modifying original reports.
 */
exports.getMultiProgramFilteredReport = catchAsync(async (req, res) => {
  const report = await computeFilteredFinancialReports(req.query);
  sendResponse(res, 200, 'Filtered financial report generated successfully', report);
});

/**
 * GET /api/v1/financial-report-filters/export/csv
 * Exports multi-program & custom-date filtered financial transactions and program summary as CSV.
 */
exports.exportFilteredReportCsv = catchAsync(async (req, res) => {
  const report = await computeFilteredFinancialReports(req.query);
  const { summary, transactions, appliedFilters } = report;

  const lines = [
    ['Invoice #', 'Date', 'Student', 'Program(s)', 'Branch', 'Total (AED)', 'Paid (AED)', 'Refunded (AED)', 'Status']
      .map(escapeCsvCell)
      .join(','),
    ...transactions.map((t) =>
      [
        t.invoiceNumber,
        t.transactionDate ? new Date(t.transactionDate).toISOString().slice(0, 10) : '',
        t.studentName,
        t.programName,
        t.branchName,
        t.totalAmount.toFixed(2),
        t.amountPaid.toFixed(2),
        t.amountRefunded.toFixed(2),
        t.status,
      ]
        .map(escapeCsvCell)
        .join(',')
    ),
    [
      'TOTAL',
      `${appliedFilters.startDate || 'All'} to ${appliedFilters.endDate || 'Present'}`,
      `${summary.invoicesCount} invoices`,
      `${report.selectedPrograms.length || 'All'} programs`,
      '',
      summary.totalInvoicedAmount.toFixed(2),
      summary.totalCollectedRevenue.toFixed(2),
      summary.totalRefunds.toFixed(2),
      '',
    ]
      .map(escapeCsvCell)
      .join(','),
  ];

  const dateStamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="filtered-program-revenue-${dateStamp}.csv"`
  );
  res.status(200).send(lines.join('\r\n'));
});

module.exports._helpers = { computeFilteredFinancialReports };
