const crypto = require('crypto');

function escapePdfText(val) {
  return String(val === null || val === undefined ? '' : val)
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text, maxChars = 76) {
  const clean = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!clean) return [];

  const paragraphs = clean.split('\n');
  const wrapped = [];

  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let line = '';
    for (const word of words) {
      if (word.length > maxChars) {
        if (line) {
          wrapped.push(line);
          line = '';
        }
        for (let i = 0; i < word.length; i += maxChars) {
          wrapped.push(word.slice(i, i + maxChars));
        }
        continue;
      }
      const next = line ? `${line} ${word}` : word;
      if (next.length > maxChars) {
        wrapped.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) wrapped.push(line);
  }
  return wrapped;
}

function formatReadableDate(val) {
  if (!val) return 'Not Available';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return 'Not Available';
  return dt.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    timeZone: 'UTC',
  });
}

function formatIsoTimestamp(val) {
  if (!val) return 'Not Available';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return 'Not Available';
  return dt.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatMoney(amount, currency = 'AED') {
  const num = Number(amount);
  const safe = Number.isFinite(num) ? num : 0;
  return `${currency} ${safe.toFixed(2)}`;
}

/**
 * Generates a unique filesystem-safe PDF filename per refund and version
 * so unrelated refund documents or prior versions are never overwritten.
 */
function buildUniqueRefundPdfFilename(refundRef, version = 1) {
  const safeRef = String(refundRef || 'REFUND')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'REFUND';

  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    'T',
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');

  const rand = crypto.randomBytes(3).toString('hex');
  return `refund-${safeRef}-v${Number(version) || 1}-${stamp}-${rand}.pdf`;
}

/**
 * Builds a dependency-free, structured vector PDF 1.4 binary document
 * for an individual Refund record without inventing missing values.
 */
function buildRefundPdfBuffer(docData) {
  const {
    company = {},
    documentTitle = 'OFFICIAL REFUND VOUCHER',
    documentNumber = 'RFDDOC-V1',
    version = 1,
    fileName = 'refund.pdf',
    refundReference = 'N/A',
    studentName = 'Not Recorded',
    studentId = 'Not Assigned',
    originalInvoiceRef = 'Not Linked',
    originalPaymentRef = 'Not Available',
    paymentMethod = '',
    originalPaymentAmount = null,
    refundDate = null,
    refundAmount = 0,
    currency = 'AED',
    refundReason = 'Not Specified',
    refundStatus = 'Unknown',
    authorizedBy = '',
    authorizedRemarks = '',
    generatedAt = new Date(),
  } = docData || {};

  const ops = [];
  const pushText = (x, y, font, size, rgb, text) => {
    ops.push(`${rgb} rg`);
    ops.push(`BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${escapePdfText(text)}) Tj ET`);
  };

  // 1. Marine Header Banner (#0F3D5E)
  ops.push('0.059 0.239 0.369 rg');
  ops.push('36 700 540 62 re f');
  pushText(50, 738, 'F2', 15, '1 1 1', company.name || 'Aqua Fishing Academy');
  pushText(
    50,
    721,
    'F1',
    8.5,
    '0.80 0.91 0.96',
    `${company.portalName || 'Aqua Fishing Hub ERP'} | ${company.address || 'Dubai Marina, UAE'}`
  );
  pushText(50, 708, 'F1', 8, '0.80 0.91 0.96', `TRN: ${company.trn || 'Not Configured'}`);

  pushText(390, 738, 'F2', 12, '1 1 1', documentTitle);
  pushText(390, 721, 'F1', 8.5, '0.80 0.91 0.96', `Document No: ${documentNumber}`);
  pushText(390, 708, 'F1', 8, '0.80 0.91 0.96', `Version: v${version}`);

  // 2. Company Contact & Branch Strip
  ops.push('0.96 0.97 0.99 rg');
  ops.push('36 676 540 22 re f');
  ops.push('0.84 0.88 0.92 RG 0.6 w 36 676 540 22 re S');
  const contactLine = [
    company.phone ? `Tel: ${company.phone}` : '',
    company.email ? `Email: ${company.email}` : '',
    company.website ? `Web: ${company.website}` : '',
    company.branchName ? `Branch: ${company.branchName}${company.branchCode ? ` (${company.branchCode})` : ''}` : '',
  ]
    .filter(Boolean)
    .join('  |  ')
    .slice(0, 102);
  pushText(46, 684, 'F1', 7.5, '0.28 0.33 0.41', contactLine);

  // 3. Document Subtitle & Status
  pushText(36, 652, 'F2', 11.5, '0.06 0.24 0.37', `Refund Credit Note — ${refundReference}`);
  pushText(420, 652, 'F2', 10, '0.72 0.14 0.22', `STATUS: ${String(refundStatus).toUpperCase()}`);

  // 4. Two-Column Reference & Student Card
  ops.push('0.98 0.99 1.00 rg');
  ops.push('36 532 540 108 re f');
  ops.push('0.84 0.88 0.92 RG 0.8 w 36 532 540 108 re S');
  ops.push('0.88 0.91 0.95 RG 0.6 w 306 532 m 306 640 l S');

  // Left Column: Refund & Document References
  pushText(48, 622, 'F2', 8.5, '0.35 0.42 0.50', 'REFUND REFERENCE DETAILS');
  pushText(48, 603, 'F1', 8.5, '0.38 0.45 0.54', 'Refund Reference:');
  pushText(148, 603, 'F2', 9, '0.07 0.11 0.18', refundReference);

  pushText(48, 585, 'F1', 8.5, '0.38 0.45 0.54', 'Refund Date:');
  pushText(148, 585, 'F2', 8.5, '0.07 0.11 0.18', `${formatReadableDate(refundDate)}`);

  pushText(48, 567, 'F1', 8.5, '0.38 0.45 0.54', 'Refund Status:');
  pushText(148, 567, 'F2', 8.5, '0.07 0.11 0.18', refundStatus);

  pushText(48, 549, 'F1', 8.5, '0.38 0.45 0.54', 'Processed Timestamp:');
  pushText(148, 549, 'F1', 8, '0.20 0.25 0.33', formatIsoTimestamp(refundDate));

  // Right Column: Student & Linked Financials
  pushText(318, 622, 'F2', 8.5, '0.35 0.42 0.50', 'STUDENT & LINKED REFERENCES');
  pushText(318, 603, 'F1', 8.5, '0.38 0.45 0.54', 'Student Name:');
  pushText(422, 603, 'F2', 9, '0.07 0.11 0.18', String(studentName).slice(0, 28));

  pushText(318, 585, 'F1', 8.5, '0.38 0.45 0.54', 'Student ID:');
  pushText(422, 585, 'F2', 8.5, '0.07 0.11 0.18', String(studentId).slice(0, 28));

  pushText(318, 567, 'F1', 8.5, '0.38 0.45 0.54', 'Original Invoice:');
  pushText(422, 567, 'F2', 8.5, '0.07 0.11 0.18', String(originalInvoiceRef).slice(0, 28));

  pushText(318, 549, 'F1', 8.5, '0.38 0.45 0.54', 'Original Payment:');
  pushText(422, 549, 'F2', 8.5, '0.07 0.11 0.18', String(originalPaymentRef).slice(0, 28));

  // 5. Financial Highlight Summary Box
  ops.push('0.94 0.97 0.99 rg');
  ops.push('36 454 540 62 re f');
  ops.push('0.10 0.55 0.65 RG 1.0 w 36 454 540 62 re S');

  pushText(50, 496, 'F2', 8.5, '0.06 0.24 0.37', 'CONFIRMED REFUND AMOUNT');
  pushText(50, 470, 'F2', 18, '0.72 0.12 0.20', formatMoney(refundAmount, currency));

  const origAmtStr =
    originalPaymentAmount !== null && originalPaymentAmount !== undefined && Number.isFinite(Number(originalPaymentAmount))
      ? `Original Payment Amount: ${formatMoney(originalPaymentAmount, currency)}`
      : 'Original Payment Amount: Not Available';
  const methodStr = paymentMethod ? `Payment Method: ${paymentMethod}` : 'Payment Method: Not Recorded';
  pushText(318, 492, 'F1', 8.5, '0.22 0.29 0.38', origAmtStr);
  pushText(318, 473, 'F1', 8.5, '0.22 0.29 0.38', methodStr);

  // 6. Refund Reason & Authorized Remarks Section (Dynamic Y Cursor)
  let cursorY = 426;

  pushText(36, cursorY, 'F2', 9.5, '0.06 0.24 0.37', 'REFUND REASON');
  cursorY -= 16;
  const reasonLines = wrapText(refundReason || 'Not Specified', 88);
  for (const rLine of reasonLines.slice(0, 8)) {
    pushText(46, cursorY, 'F1', 9, '0.12 0.16 0.23', rLine);
    cursorY -= 14;
  }

  cursorY -= 10;
  ops.push(`0.88 0.91 0.95 RG 0.6 w 36 ${cursorY} m 576 ${cursorY} l S`);
  cursorY -= 20;

  pushText(36, cursorY, 'F2', 9.5, '0.06 0.24 0.37', 'AUTHORIZED REMARKS & APPROVAL AUDIT');
  cursorY -= 16;

  if (authorizedBy) {
    pushText(46, cursorY, 'F2', 8.5, '0.22 0.28 0.36', `Processed / Authorized By: ${authorizedBy}`);
    cursorY -= 15;
  }

  const remarksText = authorizedRemarks && authorizedRemarks.trim()
    ? authorizedRemarks.trim()
    : 'None recorded in system audit logs.';
  const remarkLines = wrapText(remarksText, 88);
  for (const mLine of remarkLines.slice(0, 10)) {
    if (cursorY < 105) break;
    pushText(46, cursorY, 'F1', 8.5, '0.20 0.25 0.33', mLine);
    cursorY -= 13;
  }

  // 7. Integrity & Traceability Footer
  ops.push('0.82 0.86 0.90 RG 0.8 w 36 82 m 576 82 l S');
  pushText(
    36,
    67,
    'F3',
    7.5,
    '0.35 0.41 0.48',
    `File: ${String(fileName).slice(0, 74)} | Generated: ${formatIsoTimestamp(generatedAt)}`
  );
  pushText(
    36,
    54,
    'F1',
    7.5,
    '0.42 0.47 0.55',
    'This official refund voucher reflects authoritative ERP financial records without modifying underlying transactions.'
  );

  const streamData = ops.join('\n');

  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(streamData, 'utf8')} >>\nstream\n${streamData}\nendstream\nendobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    '6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj\n',
    '7 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Courier >> endobj\n',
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

module.exports = {
  buildRefundPdfBuffer,
  buildUniqueRefundPdfFilename,
  formatReadableDate,
  formatIsoTimestamp,
  formatMoney,
};
