const mongoose = require('mongoose');
const CreditWallet = require('../models/CreditWallet');
const { toCents, fromCents } = require('../models/CreditTransaction');
const CreditReportAuditLog = require('../models/CreditReportAuditLog');
const Customer = require('../models/Customer');
const { _helpers } = require('./creditTransactionController');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const { buildStudentCodeMap, escapeCsvCell, loadUnifiedHistory } = _helpers;

function escapeXml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates an Excel SpreadsheetML 2003 (.xls) workbook compatible with Microsoft Excel
 * and LibreOffice Calc using typed cells and zero external dependencies.
 */
function buildExcelWorkbookXml(sheetName, columns, rows) {
  const safeSheet = escapeXml(sheetName.slice(0, 31));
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
            return `<Cell><Data ss:Type="Number">${Number.isFinite(num) ? num.toFixed(2) : '0.00'}</Data></Cell>`;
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
 * Generates a valid, dependency-free PDF 1.4 binary document for Student Credit Statements.
 */
function buildStatementPdfBuffer(statement) {
  const escapePdfText = (txt) =>
    String(txt || '')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');

  const fmtAmt = (n) => `${Number(n || 0).toFixed(2)} AED`;
  const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '-');

  const lines = [
    'AQUA FISHING ACADEMY ERP - STUDENT CREDIT STATEMENT',
    '================================================================================',
    `Student Name     : ${statement.student.studentName}`,
    `Student ID       : ${statement.student.studentCode || statement.student.studentId}`,
    `Wallet ID        : ${statement.wallet.walletCode} (${statement.wallet.status})`,
    `Statement Period : ${statement.period.dateFrom ? fmtDate(statement.period.dateFrom) : 'Inception'} to ${statement.period.dateTo ? fmtDate(statement.period.dateTo) : 'Present'}`,
    '--------------------------------------------------------------------------------',
    `Opening Balance  : ${fmtAmt(statement.summary.openingBalance)}`,
    `Credit Added     : + ${fmtAmt(statement.summary.creditAdded)}`,
    `Credit Utilized  : - ${fmtAmt(statement.summary.creditUtilized)}`,
    `Reversed Credit  : ${statement.summary.reversedCredit >= 0 ? '+' : '-'} ${fmtAmt(Math.abs(statement.summary.reversedCredit))}`,
    `Closing Balance  : ${fmtAmt(statement.summary.closingBalance)}`,
    '================================================================================',
    'DATE       | TXN ID     | TYPE              | ADDED    | USED     | BALANCE',
    '--------------------------------------------------------------------------------',
  ];

  const txns = statement.transactions.slice(0, 35);
  if (txns.length === 0) {
    lines.push('No credit transactions posted during this statement period.');
  } else {
    for (const t of txns) {
      const dt = fmtDate(t.transactionDate).padEnd(10, ' ');
      const id = String(t.transactionId || '').slice(0, 10).padEnd(10, ' ');
      const typ = String(t.transactionType || '').slice(0, 17).padEnd(17, ' ');
      const add = Number(t.creditAdded || 0).toFixed(2).padStart(8, ' ');
      const use = Number(t.creditUsed || 0).toFixed(2).padStart(8, ' ');
      const bal = Number(t.runningBalance || 0).toFixed(2).padStart(8, ' ');
      lines.push(`${dt} | ${id} | ${typ} | ${add} | ${use} | ${bal}`);
    }
  }

  lines.push('--------------------------------------------------------------------------------');
  lines.push(`Generated At: ${new Date().toISOString()}`);

  const streamOps = ['BT', '/F1 9 Tf', '40 760 Td', '13 TL'];
  lines.forEach((line, idx) => {
    if (idx === 0) {
      streamOps.push(`(${escapePdfText(line)}) Tj`);
    } else {
      streamOps.push(`T* (${escapePdfText(line)}) Tj`);
    }
  });
  streamOps.push('ET');
  const streamData = streamOps.join('\n');

  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(streamData, 'utf8')} >>\nstream\n${streamData}\nendstream\nendobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Courier >> endobj\n',
  ];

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

/**
 * Shared computation for Credit Wallet Summary Report filtered by student, wallet,
 * date range, transaction type, and credit balance range.
 */
async function computeCreditSummaryData(queryParams = {}) {
  const {
    studentSearch = '',
    studentId = '',
    walletCode = '',
    dateFrom = '',
    dateTo = '',
    transactionType = 'all',
    minBalance,
    maxBalance,
  } = queryParams;

  const walletQuery = {};
  if (studentId) {
    if (!mongoose.isValidObjectId(studentId)) throw new AppError('Invalid studentId filter.', 400);
    walletQuery.student = studentId;
  }
  if (walletCode && String(walletCode).trim()) {
    const escaped = String(walletCode).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    walletQuery.walletCode = new RegExp(escaped, 'i');
  }
  if (minBalance !== undefined && minBalance !== '') {
    const minNum = Number(minBalance);
    if (!Number.isFinite(minNum)) throw new AppError('Invalid minBalance filter.', 400);
    walletQuery.availableCredit = { ...(walletQuery.availableCredit || {}), $gte: minNum };
  }
  if (maxBalance !== undefined && maxBalance !== '') {
    const maxNum = Number(maxBalance);
    if (!Number.isFinite(maxNum)) throw new AppError('Invalid maxBalance filter.', 400);
    walletQuery.availableCredit = { ...(walletQuery.availableCredit || {}), $lte: maxNum };
  }

  const wallets = await CreditWallet.find(walletQuery)
    .populate('student', 'fullName firstName lastName email phone')
    .sort({ availableCredit: -1, createdAt: -1 })
    .lean();

  const codeByEmail = await buildStudentCodeMap(wallets.map((w) => w.student));

  const trimmedStudent = String(studentSearch || '').trim().toLowerCase();
  const filteredWallets = wallets.filter((w) => {
    if (!trimmedStudent) return true;
    const st = w.student || {};
    const email = st.email ? String(st.email).toLowerCase() : '';
    const stCode = (email && codeByEmail.get(email)) || '';
    const hay = [
      st.fullName,
      st.firstName,
      st.lastName,
      st.email,
      st.phone,
      stCode,
      String(st._id || w.student || ''),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(trimmedStudent);
  });

  // Load actual posted transaction totals filtered by dateFrom/dateTo/transactionType if specified
  const hasTxnFilter = Boolean(dateFrom || dateTo || (transactionType && transactionType !== 'all'));
  const { items: filteredTxns } = await loadUnifiedHistory({
    dateFrom,
    dateTo,
    transactionType,
    sortOrder: 'asc',
  });

  const periodStatsByWallet = new Map();
  for (const t of filteredTxns) {
    const prev = periodStatsByWallet.get(t.walletId) || { addedCents: 0, usedCents: 0, count: 0 };
    prev.addedCents += toCents(t.creditAdded || 0);
    prev.usedCents += toCents(t.creditUsed || 0);
    prev.count += 1;
    periodStatsByWallet.set(t.walletId, prev);
  }

  let totalAvailableCents = 0;
  let totalAddedCents = 0;
  let totalUtilizedCents = 0;
  let studentsWithCredit = 0;
  let walletsWithZeroBalance = 0;

  const walletRows = filteredWallets
    .filter((w) => !hasTxnFilter || periodStatsByWallet.has(String(w._id)) || (!dateFrom && !dateTo && transactionType === 'all'))
    .map((w) => {
      const st = w.student || {};
      const email = st.email ? String(st.email).toLowerCase() : '';
      const studentCode = (email && codeByEmail.get(email)) || '';
      const periodStats = periodStatsByWallet.get(String(w._id)) || {
        addedCents: 0,
        usedCents: 0,
        count: 0,
      };

      const availCents = toCents(w.availableCredit);
      const addedCents = hasTxnFilter ? periodStats.addedCents : toCents(w.totalCreditAdded);
      const usedCents = hasTxnFilter ? periodStats.usedCents : toCents(w.totalCreditUsed);

      totalAvailableCents += availCents;
      totalAddedCents += addedCents;
      totalUtilizedCents += usedCents;
      if (availCents > 0) studentsWithCredit += 1;
      if (availCents === 0) walletsWithZeroBalance += 1;

      return {
        _id: String(w._id),
        walletCode: w.walletCode,
        studentId: String(st._id || w.student || ''),
        studentCode,
        studentName: st.fullName || 'Unknown Student',
        studentEmail: st.email || '',
        availableCredit: fromCents(availCents),
        creditAdded: fromCents(addedCents),
        creditUtilized: fromCents(usedCents),
        transactionCount: periodStats.count,
        status: w.status,
        lastTransactionDate: w.lastTransactionDate,
        createdAt: w.createdAt,
      };
    });

  return {
    summary: {
      totalWallets: walletRows.length,
      totalCreditAdded: fromCents(totalAddedCents),
      totalCreditUtilized: fromCents(totalUtilizedCents),
      totalAvailableCredit: fromCents(totalAvailableCents),
      studentsWithCredit,
      walletsWithZeroBalance,
    },
    wallets: walletRows,
  };
}

/**
 * Shared computation for an individual Student Credit Statement from actual posted transactions.
 * Reconciles Opening Balance + Credit Added - Credit Utilized + Reversed Credit = Closing Balance.
 */
async function computeStudentStatementData(studentId, queryParams = {}) {
  if (!mongoose.isValidObjectId(studentId)) {
    throw new AppError('Invalid student ID format.', 400);
  }

  const student = await Customer.findById(studentId)
    .select('fullName firstName lastName email phone')
    .lean();
  if (!student) {
    throw new AppError('Student record not found.', 404);
  }

  const wallet = await CreditWallet.findOne({ student: studentId }).lean();
  if (!wallet) {
    throw new AppError('No credit wallet found for this student.', 404);
  }

  const codeByEmail = await buildStudentCodeMap([student]);
  const studentCode = (student.email && codeByEmail.get(String(student.email).toLowerCase())) || '';

  const { dateFrom = '', dateTo = '', transactionType = 'all' } = queryParams;

  let parsedFrom = null;
  if (dateFrom) {
    parsedFrom = new Date(dateFrom);
    if (Number.isNaN(parsedFrom.getTime())) throw new AppError('Invalid dateFrom.', 400);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom).trim())) {
      parsedFrom.setUTCHours(0, 0, 0, 0);
    }
  }
  let parsedTo = null;
  if (dateTo) {
    parsedTo = new Date(dateTo);
    if (Number.isNaN(parsedTo.getTime())) throw new AppError('Invalid dateTo.', 400);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateTo).trim())) {
      parsedTo.setUTCHours(23, 59, 59, 999);
    } else {
      parsedTo.setHours(23, 59, 59, 999);
    }
  }

  // Load ALL posted transactions for this student chronologically (deduplicated)
  const { items: allStudentTxns } = await loadUnifiedHistory({
    studentId: String(studentId),
    sortOrder: 'asc',
  });

  let openingCents = 0;
  let periodAddedCents = 0;
  let periodUtilizedCents = 0;
  let periodReversedRestoredCents = 0; // REVERSAL adding credit back (+)
  let periodReversedDeductedCents = 0; // REVERSAL removing added credit (-)
  const statementRows = [];

  for (const t of allStudentTxns) {
    const dt = new Date(t.transactionDate || t.createdAt);
    const deltaCents = toCents(t.creditAdded || 0) - toCents(t.creditUsed || 0);

    if (parsedFrom && dt < parsedFrom) {
      openingCents += deltaCents;
      continue;
    }
    if (parsedTo && dt > parsedTo) {
      continue;
    }

    if (
      transactionType &&
      transactionType !== 'all' &&
      t.transactionType !== transactionType
    ) {
      // Running balance still considers actual posted ledger movements if filtering display type,
      // OR compute summary from matching posted transactions? To ensure Closing Balance reconciles
      // strictly to Opening + Added - Utilized + Reversed for the statement, skip only if filtered out:
      continue;
    }

    if (t.transactionType === 'REVERSAL') {
      if (t.creditAdded > 0) {
        periodReversedRestoredCents += toCents(t.creditAdded);
      } else {
        periodReversedDeductedCents += toCents(t.creditUsed);
      }
    } else {
      periodAddedCents += toCents(t.creditAdded || 0);
      periodUtilizedCents += toCents(t.creditUsed || 0);
    }

    statementRows.push({
      _id: t._id,
      transactionDate: t.transactionDate || t.createdAt,
      transactionId: t.transactionId,
      transactionType: t.transactionType,
      referenceNumber: t.referenceNumber,
      creditAdded: t.creditAdded,
      creditUsed: t.creditUsed,
      runningBalance: t.newBalance,
      description: t.description || t.reason || '',
      reason: t.reason || '',
      transactionStatus: t.transactionStatus,
    });
  }

  const netReversedCents = periodReversedRestoredCents - periodReversedDeductedCents;
  const closingCents =
    openingCents + periodAddedCents - periodUtilizedCents + netReversedCents;

  return {
    student: {
      studentId: String(student._id),
      studentCode,
      studentName: student.fullName || 'Unknown Student',
      email: student.email || '',
      phone: student.phone || '',
    },
    wallet: {
      walletId: String(wallet._id),
      walletCode: wallet.walletCode,
      status: wallet.status,
      liveAvailableCredit: wallet.availableCredit,
    },
    period: {
      dateFrom: parsedFrom ? parsedFrom.toISOString() : null,
      dateTo: parsedTo ? parsedTo.toISOString() : null,
      transactionType,
    },
    summary: {
      openingBalance: fromCents(openingCents),
      creditAdded: fromCents(periodAddedCents),
      creditUtilized: fromCents(periodUtilizedCents),
      reversedCredit: fromCents(netReversedCents),
      reversedCreditRestored: fromCents(periodReversedRestoredCents),
      reversedCreditDeducted: fromCents(periodReversedDeductedCents),
      closingBalance: fromCents(closingCents),
    },
    transactions: statementRows,
  };
}

/**
 * GET /api/v1/credit-wallets/reports/summary
 */
exports.getCreditSummaryReport = catchAsync(async (req, res) => {
  const report = await computeCreditSummaryData(req.query);
  sendResponse(res, 200, 'Credit wallet summary report generated successfully', report);
});

/**
 * GET /api/v1/credit-wallets/reports/statement/:studentId
 */
exports.getStudentCreditStatement = catchAsync(async (req, res) => {
  const statement = await computeStudentStatementData(req.params.studentId, req.query);
  sendResponse(res, 200, 'Student credit statement generated successfully', statement);
});

/**
 * GET /api/v1/credit-wallets/reports/summary/export
 * Exports Credit Wallet Summary to Excel (.xls SpreadsheetML) or CSV and logs export audit.
 */
exports.exportCreditSummaryExcel = catchAsync(async (req, res) => {
  const format = String(req.query.format || 'xls').toLowerCase() === 'csv' ? 'csv' : 'xls';
  const report = await computeCreditSummaryData(req.query);

  await CreditReportAuditLog.create({
    reportType: 'CREDIT_SUMMARY_EXCEL',
    format,
    filtersUsed: req.query,
    recordCount: report.wallets.length,
    exportedBy: req.user._id,
  });

  const columns = [
    { label: 'Wallet ID', type: 'String' },
    { label: 'Student ID', type: 'String' },
    { label: 'Student Name', type: 'String' },
    { label: 'Wallet Status', type: 'String' },
    { label: 'Credit Added (AED)', type: 'Number' },
    { label: 'Credit Utilized (AED)', type: 'Number' },
    { label: 'Available Credit (AED)', type: 'Number' },
    { label: 'Last Transaction Date', type: 'String' },
  ];

  const rows = report.wallets.map((w) => [
    w.walletCode,
    w.studentCode || w.studentId,
    w.studentName,
    w.status,
    w.creditAdded,
    w.creditUtilized,
    w.availableCredit,
    w.lastTransactionDate ? new Date(w.lastTransactionDate).toISOString() : '',
  ]);

  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    const csvLines = [
      columns.map((c) => escapeCsvCell(c.label)).join(','),
      ...rows.map((r) => r.map(escapeCsvCell).join(',')),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="credit-wallet-summary-${stamp}.csv"`);
    return res.status(200).send('\uFEFF' + csvLines.join('\r\n'));
  }

  const xml = buildExcelWorkbookXml('Credit Wallet Summary', columns, rows);
  res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="credit-wallet-summary-${stamp}.xls"`);
  return res.status(200).send(xml);
});

/**
 * GET /api/v1/credit-wallets/reports/history/export
 * Exports Credit Transaction History to Excel (.xls SpreadsheetML) or CSV and logs export audit.
 */
exports.exportCreditHistoryExcel = catchAsync(async (req, res) => {
  const format = String(req.query.format || 'xls').toLowerCase() === 'csv' ? 'csv' : 'xls';
  const { items } = await loadUnifiedHistory(req.query);

  await CreditReportAuditLog.create({
    reportType: 'CREDIT_HISTORY_EXCEL',
    format,
    filtersUsed: req.query,
    recordCount: items.length,
    exportedBy: req.user._id,
  });

  const columns = [
    { label: 'Transaction ID', type: 'String' },
    { label: 'Transaction Date', type: 'String' },
    { label: 'Student ID', type: 'String' },
    { label: 'Student Name', type: 'String' },
    { label: 'Wallet ID', type: 'String' },
    { label: 'Transaction Type', type: 'String' },
    { label: 'Credit Added (AED)', type: 'Number' },
    { label: 'Credit Used (AED)', type: 'Number' },
    { label: 'Reference Number', type: 'String' },
    { label: 'Previous Balance (AED)', type: 'Number' },
    { label: 'New Balance (AED)', type: 'Number' },
    { label: 'Status', type: 'String' },
    { label: 'Description', type: 'String' },
    { label: 'Created By', type: 'String' },
  ];

  const rows = items.map((t) => [
    t.transactionId,
    t.transactionDate ? new Date(t.transactionDate).toISOString() : '',
    t.studentCode || t.studentId,
    t.studentName,
    t.walletCode,
    t.transactionType,
    t.creditAdded,
    t.creditUsed,
    t.referenceNumber,
    t.previousBalance,
    t.newBalance,
    t.transactionStatus,
    t.description || t.reason || '',
    t.createdByName,
  ]);

  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    const csvLines = [
      columns.map((c) => escapeCsvCell(c.label)).join(','),
      ...rows.map((r) => r.map(escapeCsvCell).join(',')),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="credit-history-report-${stamp}.csv"`);
    return res.status(200).send('\uFEFF' + csvLines.join('\r\n'));
  }

  const xml = buildExcelWorkbookXml('Credit History Report', columns, rows);
  res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="credit-history-report-${stamp}.xls"`);
  return res.status(200).send(xml);
});

/**
 * GET /api/v1/credit-wallets/reports/statement/:studentId/pdf
 * Generates a real downloadable PDF Student Credit Statement and records export audit log.
 */
exports.exportStudentStatementPdf = catchAsync(async (req, res) => {
  const statement = await computeStudentStatementData(req.params.studentId, req.query);
  const pdfBuffer = buildStatementPdfBuffer(statement);

  await CreditReportAuditLog.create({
    reportType: 'STUDENT_STATEMENT_PDF',
    format: 'pdf',
    student: statement.student.studentId,
    wallet: statement.wallet.walletId,
    filtersUsed: req.query,
    recordCount: statement.transactions.length,
    exportedBy: req.user._id,
  });

  const code = statement.wallet.walletCode || 'STATEMENT';
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="credit-statement-${code}-${stamp}.pdf"`
  );
  return res.status(200).send(pdfBuffer);
});

/**
 * POST /api/v1/credit-wallets/reports/export-audit
 * Records an audit entry when an authorized user downloads a statement PDF from the UI.
 */
exports.logReportExportAudit = catchAsync(async (req, res) => {
  const { reportType = 'STUDENT_STATEMENT_DOWNLOAD', format = 'pdf', studentId, walletId, filtersUsed = {}, recordCount = 0 } = req.body;
  const log = await CreditReportAuditLog.create({
    reportType,
    format,
    student: mongoose.isValidObjectId(studentId) ? studentId : null,
    wallet: mongoose.isValidObjectId(walletId) ? walletId : null,
    filtersUsed,
    recordCount: Math.max(0, Number(recordCount) || 0),
    exportedBy: req.user._id,
  });
  sendResponse(res, 201, 'Report export audit logged', { auditLog: log });
});

/**
 * GET /api/v1/credit-wallets/reports/audit-logs
 */
exports.getReportAuditLogs = catchAsync(async (req, res) => {
  const logs = await CreditReportAuditLog.find({})
    .populate('student', 'fullName email')
    .populate('wallet', 'walletCode')
    .populate('exportedBy', 'fullName firstName lastName email')
    .sort({ exportedAt: -1 })
    .limit(50)
    .lean();

  sendResponse(res, 200, 'Credit report export audit logs retrieved', { auditLogs: logs });
});
