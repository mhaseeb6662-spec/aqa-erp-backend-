const mongoose = require('mongoose');
const Expense = require('../models/Expense');
const { EXPENSE_STATUSES } = require('../models/Expense');
const ExpenseAuditLog = require('../models/ExpenseAuditLog');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const POSTED_STATUSES = ['Recorded', 'Paid'];

function toCents(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

function fromCents(cents) {
  return Math.round(Number(cents) || 0) / 100;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeXml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeCsvCell(value) {
  const raw = String(value === null || value === undefined ? '' : value);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

function formatDateKeyUTC(dateValue) {
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function formatMonthKeyUTC(dateValue) {
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 7);
}

function formatMonthLabel(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || '—';
  const [y, m] = monthKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function formatUserDisplay(user) {
  if (!user) return 'System';
  const name = user.fullName || `${user.firstName || ''} ${user.lastName || ''}`.trim();
  return name || user.email || 'Authorized Staff';
}

function parseDateBound(raw, isEndOfDay) {
  if (!raw || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) {
    throw new AppError(`Invalid date filter "${trimmed}".`, 400);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    if (isEndOfDay) {
      dt.setUTCHours(23, 59, 59, 999);
    } else {
      dt.setUTCHours(0, 0, 0, 0);
    }
  } else if (isEndOfDay) {
    dt.setUTCHours(23, 59, 59, 999);
  }
  return dt;
}

/**
 * Returns canonical UTC calendar boundaries for Daily, Weekly (Mon-Sun), Monthly, and Yearly rollups
 * relative to a reference date (defaults to current timestamp).
 */
function getPeriodBoundaries(refDateInput) {
  const ref = refDateInput ? new Date(refDateInput) : new Date();
  const y = ref.getUTCFullYear();
  const m = ref.getUTCMonth();
  const d = ref.getUTCDate();

  const dayStart = new Date(Date.UTC(y, m, d, 0, 0, 0, 0));
  const dayEnd = new Date(Date.UTC(y, m, d, 23, 59, 59, 999));

  // ISO week (Monday = 0 .. Sunday = 6)
  const dayOfWeek = (ref.getUTCDay() + 6) % 7;
  const weekStart = new Date(Date.UTC(y, m, d - dayOfWeek, 0, 0, 0, 0));
  const weekEnd = new Date(Date.UTC(y, m, d - dayOfWeek + 6, 23, 59, 59, 999));

  const monthStart = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0));
  const monthEnd = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999));

  const yearStart = new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0));
  const yearEnd = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));

  return { dayStart, dayEnd, weekStart, weekEnd, monthStart, monthEnd, yearStart, yearEnd };
}

/**
 * Shared single-source-of-truth Expense Calculation & Reporting engine.
 * Guarantees Dashboard KPIs, Charts, Reports, Excel exports, and PDF exports all match 100%.
 */
async function computeExpenseAnalyticsAndReports(queryParams = {}) {
  const {
    startDate = '',
    endDate = '',
    dateFrom = '',
    dateTo = '',
    category = 'all',
    branchId = '',
    status = 'all',
    expenseReference = '',
    search = '',
    referenceDate = '',
  } = queryParams;

  const effectiveStartRaw = startDate || dateFrom;
  const effectiveEndRaw = endDate || dateTo;
  const parsedStart = parseDateBound(effectiveStartRaw, false);
  const parsedEnd = parseDateBound(effectiveEndRaw, true);

  if (parsedStart && parsedEnd && parsedStart > parsedEnd) {
    throw new AppError('Start Date cannot be later than End Date.', 400);
  }

  const baseMatch = {};

  if (parsedStart || parsedEnd) {
    baseMatch.expenseDate = {};
    if (parsedStart) baseMatch.expenseDate.$gte = parsedStart;
    if (parsedEnd) baseMatch.expenseDate.$lte = parsedEnd;
  }

  if (category && category !== 'all') {
    baseMatch.category = String(category).trim();
  }

  if (branchId && branchId !== 'all') {
    if (!mongoose.isValidObjectId(branchId)) {
      throw new AppError('Invalid branch filter ID.', 400);
    }
    baseMatch.branch = new mongoose.Types.ObjectId(branchId);
  }

  if (expenseReference && String(expenseReference).trim()) {
    baseMatch.expenseReference = new RegExp(escapeRegex(String(expenseReference).trim()), 'i');
  }

  if (search && String(search).trim()) {
    const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
    baseMatch.$or = [
      { expenseId: regex },
      { expenseReference: regex },
      { title: regex },
      { category: regex },
      { description: regex },
    ];
  }

  if (status && status !== 'all' && status !== 'posted') {
    if (!EXPENSE_STATUSES.includes(status)) {
      throw new AppError(
        `Invalid expense status filter. Allowed: all, posted, ${EXPENSE_STATUSES.join(', ')}`,
        400
      );
    }
    baseMatch.status = status;
  }

  const rawRows = await Expense.find(baseMatch)
    .populate('categoryRef', 'categoryId label status')
    .populate('branch', 'name code city')
    .populate('recordedBy', 'fullName firstName lastName email')
    .sort({ expenseDate: -1, createdAt: -1, _id: -1 })
    .lean();

  // Deduplicate by _id/expenseId & validate amounts/dates strictly
  const seenObjectIds = new Set();
  const seenExpenseIds = new Set();

  const validPostedRows = [];
  const voidedRows = [];
  let invalidSkippedCount = 0;

  for (const row of rawRows) {
    if (!row || !row._id) {
      invalidSkippedCount += 1;
      continue;
    }
    const oidStr = String(row._id);
    const expIdStr = String(row.expenseId || '').trim().toUpperCase();
    if (seenObjectIds.has(oidStr) || (expIdStr && seenExpenseIds.has(expIdStr))) {
      continue;
    }

    const amt = Number(row.amount);
    const expDate = row.expenseDate ? new Date(row.expenseDate) : null;
    if (!Number.isFinite(amt) || amt <= 0 || !expDate || Number.isNaN(expDate.getTime())) {
      invalidSkippedCount += 1;
      continue;
    }

    seenObjectIds.add(oidStr);
    if (expIdStr) seenExpenseIds.add(expIdStr);

    const isVoid = row.isVoided === true || row.status === 'Void' || !POSTED_STATUSES.includes(row.status);
    if (isVoid) {
      voidedRows.push(row);
    } else {
      validPostedRows.push(row);
    }
  }

  // Reference clock for Daily / Weekly / Monthly / Yearly summary rollups
  const refNow = referenceDate ? new Date(referenceDate) : parsedEnd || new Date();
  const periods = getPeriodBoundaries(Number.isNaN(refNow.getTime()) ? new Date() : refNow);

  let totalCents = 0;
  let dailyCents = 0;
  let weeklyCents = 0;
  let monthlyCents = 0;
  let yearlyCents = 0;
  let voidedExcludedCents = 0;

  let todayTransactionCount = 0;
  let weeklyTransactionCount = 0;
  let currentMonthTransactionCount = 0;
  let currentYearTransactionCount = 0;

  for (const vr of voidedRows) {
    voidedExcludedCents += toCents(vr.amount);
  }

  // Aggregation maps
  const dailyMap = new Map();
  const monthlyMap = new Map();
  const yearlyMap = new Map();
  const categoryMap = new Map();
  const branchMap = new Map();

  let unassignedBranchCents = 0;
  let unassignedBranchCount = 0;

  for (const row of validPostedRows) {
    const cents = toCents(row.amount);
    const dt = new Date(row.expenseDate);
    const ts = dt.getTime();
    const isPaid = row.status === 'Paid';

    totalCents += cents;

    if (ts >= periods.dayStart.getTime() && ts <= periods.dayEnd.getTime()) {
      dailyCents += cents;
      todayTransactionCount += 1;
    }
    if (ts >= periods.weekStart.getTime() && ts <= periods.weekEnd.getTime()) {
      weeklyCents += cents;
      weeklyTransactionCount += 1;
    }
    if (ts >= periods.monthStart.getTime() && ts <= periods.monthEnd.getTime()) {
      monthlyCents += cents;
      currentMonthTransactionCount += 1;
    }
    if (ts >= periods.yearStart.getTime() && ts <= periods.yearEnd.getTime()) {
      yearlyCents += cents;
      currentYearTransactionCount += 1;
    }

    // 1. Daily bucket
    const dayKey = formatDateKeyUTC(dt);
    const dayEntry = dailyMap.get(dayKey) || {
      date: dayKey,
      totalCents: 0,
      recordedCents: 0,
      paidCents: 0,
      transactionCount: 0,
    };
    dayEntry.totalCents += cents;
    if (isPaid) dayEntry.paidCents += cents;
    else dayEntry.recordedCents += cents;
    dayEntry.transactionCount += 1;
    dailyMap.set(dayKey, dayEntry);

    // 2. Monthly bucket
    const monthKey = formatMonthKeyUTC(dt);
    const monthEntry = monthlyMap.get(monthKey) || {
      month: monthKey,
      label: formatMonthLabel(monthKey),
      totalCents: 0,
      recordedCents: 0,
      paidCents: 0,
      transactionCount: 0,
    };
    monthEntry.totalCents += cents;
    if (isPaid) monthEntry.paidCents += cents;
    else monthEntry.recordedCents += cents;
    monthEntry.transactionCount += 1;
    monthlyMap.set(monthKey, monthEntry);

    // 3. Yearly bucket
    const yearKey = String(dt.getUTCFullYear());
    const yearEntry = yearlyMap.get(yearKey) || {
      year: yearKey,
      totalCents: 0,
      recordedCents: 0,
      paidCents: 0,
      transactionCount: 0,
    };
    yearEntry.totalCents += cents;
    if (isPaid) yearEntry.paidCents += cents;
    else yearEntry.recordedCents += cents;
    yearEntry.transactionCount += 1;
    yearlyMap.set(yearKey, yearEntry);

    // 4. Category bucket
    const catName = String(row.category || row.categoryRef?.label || 'Uncategorized').trim();
    const catCodeId = row.categoryRef?.categoryId || '';
    const catKey = catName.toLowerCase();
    const catEntry = categoryMap.get(catKey) || {
      category: catName,
      categoryId: catCodeId,
      totalCents: 0,
      recordedCents: 0,
      paidCents: 0,
      transactionCount: 0,
    };
    if (!catEntry.categoryId && catCodeId) catEntry.categoryId = catCodeId;
    catEntry.totalCents += cents;
    if (isPaid) catEntry.paidCents += cents;
    else catEntry.recordedCents += cents;
    catEntry.transactionCount += 1;
    categoryMap.set(catKey, catEntry);

    // 5. Branch bucket (where branch information exists)
    if (row.branch && row.branch._id) {
      const bId = String(row.branch._id);
      const bEntry = branchMap.get(bId) || {
        branchId: bId,
        branchName: row.branch.name || 'Unnamed Branch',
        branchCode: row.branch.code || '',
        city: row.branch.city || '',
        totalCents: 0,
        recordedCents: 0,
        paidCents: 0,
        transactionCount: 0,
      };
      bEntry.totalCents += cents;
      if (isPaid) bEntry.paidCents += cents;
      else bEntry.recordedCents += cents;
      bEntry.transactionCount += 1;
      branchMap.set(bId, bEntry);
    } else {
      unassignedBranchCents += cents;
      unassignedBranchCount += 1;
    }
  }

  const totalTransactions = validPostedRows.length;

  const dailyReport = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      totalAmount: fromCents(d.totalCents),
      recordedAmount: fromCents(d.recordedCents),
      paidAmount: fromCents(d.paidCents),
      transactionCount: d.transactionCount,
      percentage: totalCents > 0 ? Number(((d.totalCents / totalCents) * 100).toFixed(2)) : 0,
    }));

  const monthlyReport = Array.from(monthlyMap.values())
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((m) => ({
      month: m.month,
      label: m.label,
      totalAmount: fromCents(m.totalCents),
      recordedAmount: fromCents(m.recordedCents),
      paidAmount: fromCents(m.paidCents),
      transactionCount: m.transactionCount,
      percentage: totalCents > 0 ? Number(((m.totalCents / totalCents) * 100).toFixed(2)) : 0,
    }));

  const yearlyReport = Array.from(yearlyMap.values())
    .sort((a, b) => a.year.localeCompare(b.year))
    .map((y) => ({
      year: y.year,
      totalAmount: fromCents(y.totalCents),
      recordedAmount: fromCents(y.recordedCents),
      paidAmount: fromCents(y.paidCents),
      transactionCount: y.transactionCount,
      percentage: totalCents > 0 ? Number(((y.totalCents / totalCents) * 100).toFixed(2)) : 0,
    }));

  const categoryWiseExpenses = Array.from(categoryMap.values())
    .sort((a, b) => b.totalCents - a.totalCents || a.category.localeCompare(b.category))
    .map((c) => ({
      category: c.category,
      categoryId: c.categoryId,
      totalAmount: fromCents(c.totalCents),
      recordedAmount: fromCents(c.recordedCents),
      paidAmount: fromCents(c.paidCents),
      transactionCount: c.transactionCount,
      averageAmount:
        c.transactionCount > 0 ? fromCents(Math.round(c.totalCents / c.transactionCount)) : 0,
      percentage: totalCents > 0 ? Number(((c.totalCents / totalCents) * 100).toFixed(2)) : 0,
    }));

  const totalBranchAssignedCents = Array.from(branchMap.values()).reduce(
    (sum, b) => sum + b.totalCents,
    0
  );

  const branchWiseExpenses = Array.from(branchMap.values())
    .sort((a, b) => b.totalCents - a.totalCents || a.branchName.localeCompare(b.branchName))
    .map((b) => ({
      branchId: b.branchId,
      branchName: b.branchName,
      branchCode: b.branchCode,
      city: b.city,
      totalAmount: fromCents(b.totalCents),
      recordedAmount: fromCents(b.recordedCents),
      paidAmount: fromCents(b.paidCents),
      transactionCount: b.transactionCount,
      percentageOfTotal:
        totalCents > 0 ? Number(((b.totalCents / totalCents) * 100).toFixed(2)) : 0,
      percentageOfBranchTotal:
        totalBranchAssignedCents > 0
          ? Number(((b.totalCents / totalBranchAssignedCents) * 100).toFixed(2))
          : 0,
    }));

  // Detailed Transaction Report rows: when status === 'Void', show the voided rows for audit inspection
  // while keeping all financial summary totals strictly tied to posted expenses only.
  const detailedSourceRows = status === 'Void' ? voidedRows : validPostedRows;
  const detailedTransactions = detailedSourceRows.map((row) => ({
    _id: row._id,
    expenseId: row.expenseId,
    expenseReference: row.expenseReference || '',
    title: row.title,
    category: row.category,
    categoryId: row.categoryRef?.categoryId || '',
    expenseDate: row.expenseDate,
    expenseDateKey: formatDateKeyUTC(row.expenseDate),
    amount: fromCents(toCents(row.amount)),
    paymentMethod: row.paymentMethod || '',
    branchId: row.branch?._id || null,
    branchName: row.branch?.name || 'Unassigned',
    branchCode: row.branch?.code || '',
    status: row.status,
    isVoided: Boolean(row.isVoided || row.status === 'Void'),
    description: row.description || '',
    recordedByName: formatUserDisplay(row.recordedBy),
    recordedByEmail: row.recordedBy?.email || '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));

  const summary = {
    totalExpenses: fromCents(totalCents),
    dailyExpenses: fromCents(dailyCents),
    weeklyExpenses: fromCents(weeklyCents),
    monthlyExpenses: fromCents(monthlyCents),
    yearlyExpenses: fromCents(yearlyCents),
    expenseTransactionCount: totalTransactions,
    todayTransactionCount,
    weeklyTransactionCount,
    currentMonthTransactionCount,
    currentYearTransactionCount,
    averageExpenseAmount:
      totalTransactions > 0 ? fromCents(Math.round(totalCents / totalTransactions)) : 0,
    excludedVoidCount: voidedRows.length,
    excludedVoidAmount: fromCents(voidedExcludedCents),
    invalidSkippedCount,
    branchAssignedTotal: fromCents(totalBranchAssignedCents),
    unassignedBranchTotal: fromCents(unassignedBranchCents),
    unassignedBranchCount,
    currency: 'AED',
    periodRanges: {
      daily: {
        start: periods.dayStart.toISOString(),
        end: periods.dayEnd.toISOString(),
        label: formatDateKeyUTC(periods.dayStart),
      },
      weekly: {
        start: periods.weekStart.toISOString(),
        end: periods.weekEnd.toISOString(),
      },
      monthly: {
        start: periods.monthStart.toISOString(),
        end: periods.monthEnd.toISOString(),
        label: formatMonthKeyUTC(periods.monthStart),
      },
      yearly: {
        start: periods.yearStart.toISOString(),
        end: periods.yearEnd.toISOString(),
        label: String(periods.yearStart.getUTCFullYear()),
      },
    },
  };

  return {
    summary,
    charts: {
      dailyTrend: dailyReport,
      monthlyTrend: monthlyReport,
      categoryDistribution: categoryWiseExpenses,
      branchDistribution: branchWiseExpenses,
    },
    reports: {
      dailyReport,
      monthlyReport,
      yearlyReport,
      categoryReport: categoryWiseExpenses,
      branchReport: branchWiseExpenses,
      detailedReport: detailedTransactions,
    },
    appliedFilters: {
      startDate: parsedStart ? parsedStart.toISOString().slice(0, 10) : '',
      endDate: parsedEnd ? parsedEnd.toISOString().slice(0, 10) : '',
      category: category || 'all',
      branchId: branchId || 'all',
      status: status || 'all',
      expenseReference: expenseReference || '',
      search: search || '',
    },
  };
}

/**
 * Generates an Excel SpreadsheetML 2003 (.xls) workbook compatible with Microsoft Excel
 * and LibreOffice Calc using typed cells and zero external dependencies.
 */
function buildExcelWorkbookXml(sheetName, columns, rows) {
  const safeSheet = escapeXml(String(sheetName || 'ExpenseReport').slice(0, 31));
  const headerXml = columns
    .map(
      (col) =>
        `<Cell ss:StyleID="Header"><Data ss:Type="String">${escapeXml(col.label)}</Data></Cell>`
    )
    .join('');

  const rowsXml = rows
    .map((row) => {
      const cells = columns
        .map((col, idx) => {
          const val = row[idx];
          if (col.type === 'Number') {
            const num = Number(val || 0);
            const digits = col.decimals !== undefined ? col.decimals : 2;
            return `<Cell><Data ss:Type="Number">${Number.isFinite(num) ? num.toFixed(digits) : '0'}</Data></Cell>`;
          }
          return `<Cell><Data ss:Type="String">${escapeXml(val)}</Data></Cell>`;
        })
        .join('');
      return `<Row>${cells}</Row>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles>
  <Style ss:ID="Header">
   <Font ss:Bold="1" ss:Color="#FFFFFF"/>
   <Interior ss:Color="#0E7490" ss:Pattern="Solid"/>
  </Style>
 </Styles>
 <Worksheet ss:Name="${safeSheet}">
  <Table>
   <Row>${headerXml}</Row>
   ${rowsXml}
  </Table>
 </Worksheet>
</Workbook>`;
}

/**
 * Generates a valid multi-page PDF 1.4 binary document using built-in Courier font.
 */
function buildMultiPagePdfBuffer(allLines) {
  const escapePdfText = (txt) =>
    String(txt || '')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');

  const linesPerPage = 48;
  const pages = [];
  for (let i = 0; i < allLines.length; i += linesPerPage) {
    pages.push(allLines.slice(i, i + linesPerPage));
  }
  if (pages.length === 0) {
    pages.push(['AQUA FISHING HUB ERP - EXPENSE REPORT', 'No records matched selected filters.']);
  }

  // Object allocation:
  // 1 = Catalog, 2 = Pages, 3 = Font
  // For each page p (0..N-1): pageObjId = 4 + p*2, contentObjId = 5 + p*2
  const objects = [];
  const pageObjIds = [];

  for (let p = 0; p < pages.length; p++) {
    pageObjIds.push(4 + p * 2);
  }

  objects.push('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n');
  objects.push(`2 0 obj << /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >> endobj\n`);
  objects.push('3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Courier >> endobj\n');

  for (let p = 0; p < pages.length; p++) {
    const pageObjId = 4 + p * 2;
    const contentObjId = 5 + p * 2;
    const pageLines = [...pages[p], '', `Page ${p + 1} of ${pages.length} | Generated ${new Date().toISOString()}`];

    const streamOps = ['BT', '/F1 8.5 Tf', '32 762 Td', '13 TL'];
    pageLines.forEach((line, idx) => {
      if (idx === 0) streamOps.push(`(${escapePdfText(line)}) Tj`);
      else streamOps.push(`T* (${escapePdfText(line)}) Tj`);
    });
    streamOps.push('ET');
    const streamData = streamOps.join('\n');

    objects.push(
      `${pageObjId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjId} 0 R /Resources << /Font << /F1 3 0 R >> >> >> endobj\n`
    );
    objects.push(
      `${contentObjId} 0 obj << /Length ${Buffer.byteLength(streamData, 'utf8')} >>\nstream\n${streamData}\nendstream\nendobj\n`
    );
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

function buildReportExportTable(reportType, payload) {
  const { summary, reports } = payload;

  switch (reportType) {
    case 'daily':
      return {
        title: 'DAILY EXPENSE REPORT',
        sheetName: 'Daily Expense Report',
        columns: [
          { label: 'Date', type: 'String' },
          { label: 'Transactions', type: 'Number', decimals: 0 },
          { label: 'Recorded (AED)', type: 'Number' },
          { label: 'Paid (AED)', type: 'Number' },
          { label: 'Total Amount (AED)', type: 'Number' },
          { label: 'Share (%)', type: 'Number' },
        ],
        rows: [
          ...reports.dailyReport.map((r) => [
            r.date,
            r.transactionCount,
            r.recordedAmount,
            r.paidAmount,
            r.totalAmount,
            r.percentage,
          ]),
          [
            'GRAND TOTAL (Posted)',
            summary.expenseTransactionCount,
            reports.dailyReport.reduce((s, r) => s + r.recordedAmount, 0),
            reports.dailyReport.reduce((s, r) => s + r.paidAmount, 0),
            summary.totalExpenses,
            100,
          ],
        ],
      };

    case 'monthly':
      return {
        title: 'MONTHLY EXPENSE REPORT',
        sheetName: 'Monthly Expense Report',
        columns: [
          { label: 'Month Key', type: 'String' },
          { label: 'Month', type: 'String' },
          { label: 'Transactions', type: 'Number', decimals: 0 },
          { label: 'Recorded (AED)', type: 'Number' },
          { label: 'Paid (AED)', type: 'Number' },
          { label: 'Total Amount (AED)', type: 'Number' },
          { label: 'Share (%)', type: 'Number' },
        ],
        rows: [
          ...reports.monthlyReport.map((r) => [
            r.month,
            r.label,
            r.transactionCount,
            r.recordedAmount,
            r.paidAmount,
            r.totalAmount,
            r.percentage,
          ]),
          [
            'TOTAL',
            'All Months (Posted)',
            summary.expenseTransactionCount,
            reports.monthlyReport.reduce((s, r) => s + r.recordedAmount, 0),
            reports.monthlyReport.reduce((s, r) => s + r.paidAmount, 0),
            summary.totalExpenses,
            100,
          ],
        ],
      };

    case 'yearly':
      return {
        title: 'YEARLY EXPENSE REPORT',
        sheetName: 'Yearly Expense Report',
        columns: [
          { label: 'Year', type: 'String' },
          { label: 'Transactions', type: 'Number', decimals: 0 },
          { label: 'Recorded (AED)', type: 'Number' },
          { label: 'Paid (AED)', type: 'Number' },
          { label: 'Total Amount (AED)', type: 'Number' },
          { label: 'Share (%)', type: 'Number' },
        ],
        rows: [
          ...reports.yearlyReport.map((r) => [
            r.year,
            r.transactionCount,
            r.recordedAmount,
            r.paidAmount,
            r.totalAmount,
            r.percentage,
          ]),
          [
            'GRAND TOTAL (Posted)',
            summary.expenseTransactionCount,
            reports.yearlyReport.reduce((s, r) => s + r.recordedAmount, 0),
            reports.yearlyReport.reduce((s, r) => s + r.paidAmount, 0),
            summary.totalExpenses,
            100,
          ],
        ],
      };

    case 'category':
      return {
        title: 'CATEGORY-WISE EXPENSE REPORT',
        sheetName: 'Category Expense Report',
        columns: [
          { label: 'Category ID', type: 'String' },
          { label: 'Category Name', type: 'String' },
          { label: 'Transactions', type: 'Number', decimals: 0 },
          { label: 'Average (AED)', type: 'Number' },
          { label: 'Total Amount (AED)', type: 'Number' },
          { label: 'Share (%)', type: 'Number' },
        ],
        rows: [
          ...reports.categoryReport.map((r) => [
            r.categoryId || '-',
            r.category,
            r.transactionCount,
            r.averageAmount,
            r.totalAmount,
            r.percentage,
          ]),
          [
            '-',
            'GRAND TOTAL (Posted)',
            summary.expenseTransactionCount,
            summary.averageExpenseAmount,
            summary.totalExpenses,
            100,
          ],
        ],
      };

    case 'branch':
      return {
        title: 'BRANCH-WISE EXPENSE REPORT',
        sheetName: 'Branch Expense Report',
        columns: [
          { label: 'Branch Code', type: 'String' },
          { label: 'Branch Name', type: 'String' },
          { label: 'City', type: 'String' },
          { label: 'Transactions', type: 'Number', decimals: 0 },
          { label: 'Total Amount (AED)', type: 'Number' },
          { label: 'Share of All (%)', type: 'Number' },
        ],
        rows: [
          ...reports.branchReport.map((r) => [
            r.branchCode || '-',
            r.branchName,
            r.city || '-',
            r.transactionCount,
            r.totalAmount,
            r.percentageOfTotal,
          ]),
          [
            'TOTAL',
            'All Branch-Assigned Expenses',
            '-',
            reports.branchReport.reduce((s, r) => s + r.transactionCount, 0),
            summary.branchAssignedTotal,
            summary.totalExpenses > 0
              ? Number(((summary.branchAssignedTotal / summary.totalExpenses) * 100).toFixed(2))
              : 0,
          ],
        ],
      };

    case 'detailed':
    default:
      return {
        title: 'DETAILED EXPENSE TRANSACTION REPORT',
        sheetName: 'Detailed Expenses',
        columns: [
          { label: 'Expense ID', type: 'String' },
          { label: 'Reference', type: 'String' },
          { label: 'Date', type: 'String' },
          { label: 'Title', type: 'String' },
          { label: 'Category', type: 'String' },
          { label: 'Branch', type: 'String' },
          { label: 'Payment Method', type: 'String' },
          { label: 'Status', type: 'String' },
          { label: 'Amount (AED)', type: 'Number' },
          { label: 'Recorded By', type: 'String' },
        ],
        rows: reports.detailedReport.map((r) => [
          r.expenseId,
          r.expenseReference || '-',
          r.expenseDateKey || '-',
          r.title,
          r.category,
          r.branchName,
          r.paymentMethod || '-',
          r.status,
          r.amount,
          r.recordedByName,
        ]),
      };
  }
}

/**
 * GET /api/v1/expenses/reports/analytics
 * Automatic calculations, dashboard summary cards, chart datasets, and all 6 expense reports.
 */
exports.getExpenseAnalyticsAndReports = catchAsync(async (req, res) => {
  const result = await computeExpenseAnalyticsAndReports(req.query);
  sendResponse(res, 200, 'Expense analytics and reports retrieved successfully', result);
});

/**
 * GET /api/v1/expenses/reports/export/excel
 * Exports Daily, Monthly, Yearly, Category, Branch, or Detailed report to Excel (.xls).
 */
exports.exportExpenseReportExcel = catchAsync(async (req, res) => {
  const reportType = String(req.query.reportType || 'detailed').trim().toLowerCase();
  const payload = await computeExpenseAnalyticsAndReports(req.query);
  const spec = buildReportExportTable(reportType, payload);

  const xml = buildExcelWorkbookXml(spec.sheetName, spec.columns, spec.rows);
  const dateStamp = new Date().toISOString().slice(0, 10);

  res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="expense-report-${reportType}-${dateStamp}.xls"`
  );
  res.status(200).send(xml);
});

/**
 * GET /api/v1/expenses/reports/export/pdf
 * Exports Daily, Monthly, Yearly, Category, Branch, or Detailed report to PDF (.pdf).
 */
exports.exportExpenseReportPdf = catchAsync(async (req, res) => {
  const reportType = String(req.query.reportType || 'detailed').trim().toLowerCase();
  const payload = await computeExpenseAnalyticsAndReports(req.query);
  const spec = buildReportExportTable(reportType, payload);
  const { summary, appliedFilters } = payload;

  const fmtAed = (val) => `${Number(val || 0).toFixed(2)} AED`;
  const lines = [
    `AQUA FISHING HUB ERP - ${spec.title}`,
    '=======================================================================================',
    `Period Filter    : ${appliedFilters.startDate || 'All Time'} to ${appliedFilters.endDate || 'Present'}`,
    `Category / Status: ${appliedFilters.category} | Status Filter: ${appliedFilters.status} | Ref: ${appliedFilters.expenseReference || 'Any'}`,
    `Posted Total     : ${fmtAed(summary.totalExpenses)} (${summary.expenseTransactionCount} txns) | Excluded Voided: ${summary.excludedVoidCount}`,
    `Month / Year     : Month ${fmtAed(summary.monthlyExpenses)} | Year ${fmtAed(summary.yearlyExpenses)}`,
    '=======================================================================================',
  ];

  // Header line
  lines.push(spec.columns.map((c) => String(c.label).slice(0, 16).padEnd(16, ' ')).join(' | '));
  lines.push('---------------------------------------------------------------------------------------');

  if (spec.rows.length === 0) {
    lines.push('No expense records matched the selected filter criteria.');
  } else {
    for (const row of spec.rows) {
      const formatted = spec.columns.map((col, idx) => {
        const val = row[idx];
        const str =
          col.type === 'Number'
            ? Number(val || 0).toFixed(col.decimals !== undefined ? col.decimals : 2)
            : String(val ?? '-');
        return str.slice(0, 16).padEnd(16, ' ');
      });
      lines.push(formatted.join(' | '));
    }
  }

  const pdfBuffer = buildMultiPagePdfBuffer(lines);
  const dateStamp = new Date().toISOString().slice(0, 10);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="expense-report-${reportType}-${dateStamp}.pdf"`
  );
  res.status(200).send(pdfBuffer);
});

/**
 * GET /api/v1/expenses/reports/history/download
 * Downloads complete filtered Expense History including immutable audit trail counts & latest event.
 */
exports.downloadDetailedExpenseHistory = catchAsync(async (req, res) => {
  const format = String(req.query.format || 'csv').trim().toLowerCase();
  const payload = await computeExpenseAnalyticsAndReports(req.query);

  // Also include voided expenses in detailed history download when status === 'all' so audit download is complete
  const filterMatch = {};
  const { startDate, endDate, category, branchId, status, expenseReference } = payload.appliedFilters;
  if (startDate || endDate) {
    filterMatch.expenseDate = {};
    if (startDate) filterMatch.expenseDate.$gte = parseDateBound(startDate, false);
    if (endDate) filterMatch.expenseDate.$lte = parseDateBound(endDate, true);
  }
  if (category && category !== 'all') filterMatch.category = category;
  if (branchId && branchId !== 'all') filterMatch.branch = branchId;
  if (status && status !== 'all' && status !== 'posted') filterMatch.status = status;
  if (expenseReference) filterMatch.expenseReference = new RegExp(escapeRegex(expenseReference), 'i');

  const expenses = await Expense.find(filterMatch)
    .populate('branch', 'name code')
    .populate('recordedBy', 'fullName firstName lastName email')
    .sort({ updatedAt: -1, expenseDate: -1 })
    .lean();

  const expIds = expenses.map((e) => e._id);
  const logs =
    expIds.length > 0
      ? await ExpenseAuditLog.find({ expense: { $in: expIds } })
          .populate('performedBy', 'fullName firstName lastName email')
          .sort({ performedAt: -1, createdAt: -1 })
          .lean()
      : [];

  const logMap = new Map();
  for (const log of logs) {
    const k = String(log.expense);
    const list = logMap.get(k) || [];
    list.push(log);
    logMap.set(k, list);
  }

  const columns = [
    { label: 'Expense ID', type: 'String' },
    { label: 'Reference', type: 'String' },
    { label: 'Title', type: 'String' },
    { label: 'Category', type: 'String' },
    { label: 'Expense Date', type: 'String' },
    { label: 'Amount (AED)', type: 'Number' },
    { label: 'Branch', type: 'String' },
    { label: 'Status', type: 'String' },
    { label: 'Recorded By', type: 'String' },
    { label: 'Last Updated', type: 'String' },
    { label: 'Audit Events', type: 'Number', decimals: 0 },
    { label: 'Latest Audit Action', type: 'String' },
  ];

  const rows = expenses.map((e) => {
    const trail = logMap.get(String(e._id)) || [];
    const latest = trail[0];
    return [
      e.expenseId,
      e.expenseReference || '',
      e.title,
      e.category,
      formatDateKeyUTC(e.expenseDate) || '',
      Number(e.amount || 0),
      e.branch?.name || 'Unassigned',
      e.status,
      formatUserDisplay(e.recordedBy),
      (e.updatedAt || e.createdAt) ? new Date(e.updatedAt || e.createdAt).toISOString() : '',
      trail.length,
      latest ? `${latest.action} by ${formatUserDisplay(latest.performedBy)}` : 'CREATED',
    ];
  });

  const dateStamp = new Date().toISOString().slice(0, 10);

  if (format === 'excel' || format === 'xls') {
    const xml = buildExcelWorkbookXml('Detailed Expense History', columns, rows);
    res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="detailed-expense-history-${dateStamp}.xls"`
    );
    return res.status(200).send(xml);
  }

  const csvHeader = columns.map((c) => escapeCsvCell(c.label)).join(',');
  const csvBody = rows
    .map((r) => r.map((cell) => escapeCsvCell(cell)).join(','))
    .join('\r\n');
  const csvContent = `${csvHeader}\r\n${csvBody}`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="detailed-expense-history-${dateStamp}.csv"`
  );
  return res.status(200).send(csvContent);
});

module.exports._helpers = {
  computeExpenseAnalyticsAndReports,
  buildReportExportTable,
  toCents,
  fromCents,
  getPeriodBoundaries,
};
