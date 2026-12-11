const crypto = require('crypto');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const ManualInvoiceLog = require('../models/ManualInvoiceLog');
const User = require('../models/User');
const Role = require('../models/Role');
const Customer = require('../models/Customer');
const StudentProfile = require('../models/StudentProfile');
const ParentProfile = require('../models/ParentProfile');
const Program = require('../models/Program');
const Branch = require('../models/Branch');
const Notification = require('../models/Notification');
const TaxConfiguration = require('../models/TaxConfiguration');
const { _helpers: taxHelpers } = require('./taxManagementController');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const PAYMENT_TERMS_OPTIONS = ['Due on Receipt', 'Net 7 Days', 'Net 15 Days', 'Net 30 Days'];

async function getDynamicTaxSettings() {
  const activeConfigs = await TaxConfiguration.find({ status: 'Active' })
    .sort({ createdAt: -1 })
    .lean();
  const approvedRates = Array.from(
    new Set([
      0,
      ...activeConfigs
        .map((c) => Number(c.taxRate))
        .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100),
    ])
  );
  const primaryConfig = activeConfigs[0] || null;
  const defaultTaxRate = primaryConfig ? Number(primaryConfig.taxRate) || 0 : 0;
  return { activeConfigs, approvedRates, primaryConfig, defaultTaxRate };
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

/**
 * Generates a unique invoice number matching existing ERP convention (AFA-XXXX / AFA-XXXXXX).
 */
async function generateUniqueManualInvoiceNumber() {
  for (let i = 0; i < 30; i++) {
    const suffix = Math.floor(100000 + Math.random() * 900000);
    const candidate = `AFA-${suffix}`;
    const exists = await Invoice.exists({ invoiceNumber: candidate });
    if (!exists) return candidate;
  }
  return `AFA-${Date.now().toString().slice(-8)}`;
}

/**
 * Resolves an existing student from User (+ StudentProfile / ParentProfile) or Customer.
 * Strictly requires the student record to exist in the database.
 */
async function resolveExistingStudentRecord(studentId) {
  if (!studentId || !mongoose.isValidObjectId(studentId)) {
    throw new AppError('Valid student ID is required.', 400);
  }

  const userDoc = await User.findById(studentId).populate('role', 'name slug').lean();
  if (userDoc) {
    const isStudentAccount =
      Boolean(userDoc.isStudent) ||
      userDoc.role?.slug === 'student' ||
      Boolean(await StudentProfile.exists({ user: userDoc._id }));

    if (!isStudentAccount) {
      throw new AppError('Selected user is not a registered student account.', 400);
    }

    const [profile, parentProfile] = await Promise.all([
      StudentProfile.findOne({ user: userDoc._id })
        .populate('primaryBranch', 'name code city')
        .populate('enrolledPrograms', 'title code price')
        .lean(),
      ParentProfile.findOne({ children: userDoc._id })
        .populate('user', 'fullName email phone')
        .lean(),
    ]);

    const customerPayerId = parentProfile?.user?._id || userDoc._id;

    return {
      _id: userDoc._id,
      studentId: userDoc._id,
      customerPayerId,
      sourceType: 'user',
      fullName: userDoc.fullName,
      email: userDoc.email || '',
      phone: userDoc.phone || '',
      studentCode: profile?.studentCode || userDoc.studentCode || '',
      membershipStatus: profile?.membershipStatus || userDoc.status || 'active',
      branch: profile?.primaryBranch || null,
      branchName: profile?.primaryBranch?.name || userDoc.branch || 'Main Branch',
      parentInfo: parentProfile?.user
        ? {
            _id: parentProfile.user._id,
            fullName: parentProfile.user.fullName,
            email: parentProfile.user.email,
            phone: parentProfile.user.phone,
          }
        : null,
      enrolledPrograms: profile?.enrolledPrograms || [],
    };
  }

  const customerDoc = await Customer.findById(studentId)
    .populate('branch', 'name code city')
    .lean();

  if (!customerDoc) {
    throw new AppError('Selected student was not found in the system.', 404);
  }

  return {
    _id: customerDoc._id,
    studentId: customerDoc._id,
    customerPayerId: customerDoc._id,
    sourceType: 'customer',
    fullName: customerDoc.fullName,
    email: customerDoc.email || '',
    phone: customerDoc.phone || '',
    studentCode: '',
    membershipStatus: 'Active',
    branch: customerDoc.branch || null,
    branchName: customerDoc.branch?.name || customerDoc.city || 'Main Branch',
    parentInfo: customerDoc.parentFullName
      ? {
          fullName: customerDoc.parentFullName,
          email: customerDoc.parentEmail || '',
          phone: customerDoc.parentPhone || '',
        }
      : null,
    enrolledPrograms: [],
  };
}

/**
 * Validates line items, optional linked programs, dates, discount, and approved tax calculations.
 */
async function validateAndComputeManualInvoice(body, userId) {
  const {
    studentId,
    programId = null,
    branchId = null,
    invoicedById = null,
    issuedDate,
    dueDate,
    lineItems,
    taxRate,
    discount = 0,
    notes = '',
    paymentTerms = 'Net 15 Days',
    customInvoiceNumber = '',
    expectedSubtotal,
    expectedTaxAmount,
    expectedTotalAmount,
  } = body;

  const studentInfo = await resolveExistingStudentRecord(studentId);

  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    throw new AppError('At least one valid invoice item is required.', 400);
  }

  // Dates validation
  const parsedIssuedDate = issuedDate ? new Date(issuedDate) : new Date();
  if (Number.isNaN(parsedIssuedDate.getTime())) {
    throw new AppError('Invalid invoice date.', 400);
  }

  let parsedDueDate = dueDate ? new Date(dueDate) : null;
  if (!parsedDueDate) {
    parsedDueDate = new Date(parsedIssuedDate.getTime() + 15 * 86400000);
  } else if (Number.isNaN(parsedDueDate.getTime())) {
    throw new AppError('Invalid invoice due date.', 400);
  }

  // Compare calendar day (allow dueDate >= issuedDate)
  const issuedDay = new Date(parsedIssuedDate.toISOString().slice(0, 10));
  const dueDay = new Date(parsedDueDate.toISOString().slice(0, 10));
  if (dueDay < issuedDay) {
    throw new AppError('Due date cannot be earlier than the invoice date.', 400);
  }

  // Validate top-level program if selected
  let resolvedProgram = null;
  if (programId) {
    if (!mongoose.isValidObjectId(programId)) {
      throw new AppError('Invalid program ID.', 400);
    }
    resolvedProgram = await Program.findById(programId).select('title code price status').lean();
    if (!resolvedProgram) {
      throw new AppError('Selected program was not found.', 404);
    }
  }

  // Validate branch if selected
  let resolvedBranch = studentInfo.branch?._id || null;
  if (branchId) {
    if (!mongoose.isValidObjectId(branchId)) {
      throw new AppError('Invalid branch ID.', 400);
    }
    const branchExists = await Branch.findById(branchId).select('_id name code').lean();
    if (!branchExists) {
      throw new AppError('Selected branch was not found.', 404);
    }
    resolvedBranch = branchExists._id;
  }

  const { approvedRates: APPROVED_TAX_RATES, defaultTaxRate: APPROVED_TAX_RATE } =
    await getDynamicTaxSettings();

  // Approved tax setting validation (delegates to Advanced Tax Management if taxConfigId / isTaxExempt / item.taxConfigId passed)
  const usesAdvancedTax =
    Boolean(body.taxConfigId) ||
    Boolean(body.isTaxExempt) ||
    lineItems.some((it) => Boolean(it.taxConfigId) || Boolean(it.isTaxExempt));

  let effectiveTaxRate = APPROVED_TAX_RATE;
  let advancedTaxBreakdown = null;

  if (usesAdvancedTax) {
    advancedTaxBreakdown = await taxHelpers.calculateTaxBreakdown({
      lineItems: lineItems.map((it) => ({
        ...it,
        item: it.item || it.description || 'Item',
        unitPrice:
          it.unitPrice !== undefined && it.unitPrice !== ''
            ? Number(it.unitPrice)
            : 0,
      })),
      taxConfigId: body.taxConfigId || null,
      invoiceDiscount: discount,
      invoiceDate: parsedIssuedDate,
      isTaxExempt: Boolean(body.isTaxExempt),
      exemptionReason: body.exemptionReason || '',
      fallbackTaxRate:
        taxRate !== undefined && taxRate !== null && taxRate !== ''
          ? Number(taxRate)
          : APPROVED_TAX_RATE,
    });
    effectiveTaxRate = advancedTaxBreakdown.taxRate;
  } else {
    effectiveTaxRate =
      taxRate !== undefined && taxRate !== null && taxRate !== ''
        ? Number(taxRate)
        : APPROVED_TAX_RATE;

    if (!Number.isFinite(effectiveTaxRate) || !APPROVED_TAX_RATES.includes(effectiveTaxRate)) {
      throw new AppError(
        `Invalid tax rate (${taxRate}%). Permitted active ERP tax settings allow: ${APPROVED_TAX_RATES.join('%, ')}%.`,
        400
      );
    }
  }

  // Validate invoicedBy staff if passed
  let validInvoicedBy = userId;
  if (invoicedById) {
    if (!mongoose.isValidObjectId(invoicedById)) {
      throw new AppError('Invalid invoicedBy staff user ID.', 400);
    }
    const staffExists = await User.exists({ _id: invoicedById });
    if (!staffExists) {
      throw new AppError('Selected billing staff member was not found.', 404);
    }
    validInvoicedBy = invoicedById;
  }

  // Validate all line items and referenced programs
  const referencedProgramIds = [
    ...new Set(
      lineItems
        .map((it) => it.program || it.programId)
        .filter(Boolean)
        .map(String)
    ),
  ];

  const programMap = new Map();
  if (referencedProgramIds.length > 0) {
    for (const pid of referencedProgramIds) {
      if (!mongoose.isValidObjectId(pid)) {
        throw new AppError(`Invalid line item program ID: ${pid}`, 400);
      }
    }
    const progs = await Program.find({ _id: { $in: referencedProgramIds } })
      .select('title code price')
      .lean();
    if (progs.length !== referencedProgramIds.length) {
      throw new AppError('One or more selected line item programs were not found.', 404);
    }
    for (const p of progs) {
      programMap.set(String(p._id), p);
    }
  }

  let subtotalCents = 0;
  let itemDiscountsCents = 0;
  let totalTaxCents = 0;

  const computedItems = lineItems.map((rawItem, idx) => {
    const itemProgId = rawItem.program || rawItem.programId || null;
    const matchedProg = itemProgId ? programMap.get(String(itemProgId)) : null;

    const itemTitle = String(
      rawItem.item || matchedProg?.title || rawItem.description || ''
    ).trim();
    if (!itemTitle) {
      throw new AppError(`Line item #${idx + 1} requires an item title or description.`, 400);
    }

    const qty = Number(rawItem.quantity !== undefined ? rawItem.quantity : 1);
    if (!Number.isFinite(qty) || qty < 1) {
      throw new AppError(`Line item "${itemTitle}" quantity must be at least 1.`, 400);
    }

    const unitPriceNum =
      rawItem.unitPrice !== undefined && rawItem.unitPrice !== ''
        ? Number(rawItem.unitPrice)
        : matchedProg
        ? Number(matchedProg.price)
        : NaN;

    if (!Number.isFinite(unitPriceNum) || unitPriceNum < 0) {
      throw new AppError(`Line item "${itemTitle}" has an invalid unit price.`, 400);
    }

    const unitPriceCents = toCents(unitPriceNum);
    const lineBaseCents = Math.round(qty * unitPriceCents);
    subtotalCents += lineBaseCents;

    let itemDiscCents = 0;
    let discType = 'fixed';
    let discValue = 0;
    if (rawItem.discount !== undefined && rawItem.discount !== null) {
      if (typeof rawItem.discount === 'object') {
        discType = rawItem.discount.type === 'percentage' ? 'percentage' : 'fixed';
        discValue = Number(rawItem.discount.value || 0);
        if (!Number.isFinite(discValue) || discValue < 0) {
          throw new AppError(`Line item "${itemTitle}" has invalid discount.`, 400);
        }
        itemDiscCents =
          discType === 'percentage'
            ? Math.round((lineBaseCents * Math.min(100, discValue)) / 100)
            : Math.min(lineBaseCents, toCents(discValue));
      } else {
        discValue = Number(rawItem.discount || 0);
        if (!Number.isFinite(discValue) || discValue < 0) {
          throw new AppError(`Line item "${itemTitle}" has invalid discount.`, 400);
        }
        itemDiscCents = Math.min(lineBaseCents, toCents(discValue));
      }
    }
    itemDiscountsCents += itemDiscCents;

    const itemTaxRate = advancedTaxBreakdown
      ? advancedTaxBreakdown.items[idx]?.taxRate ?? effectiveTaxRate
      : rawItem.taxRate !== undefined && rawItem.taxRate !== null && rawItem.taxRate !== ''
      ? Number(rawItem.taxRate)
      : effectiveTaxRate;

    if (!advancedTaxBreakdown && (!Number.isFinite(itemTaxRate) || !APPROVED_TAX_RATES.includes(itemTaxRate))) {
      throw new AppError(
        `Line item "${itemTitle}" tax rate must match approved ERP tax settings (${APPROVED_TAX_RATES.join('%, ')}%).`,
        400
      );
    }

    const taxableCents = Math.max(0, lineBaseCents - itemDiscCents);
    const itemTaxCents = advancedTaxBreakdown
      ? toCents(advancedTaxBreakdown.items[idx]?.taxAmount ?? 0)
      : Math.round((taxableCents * itemTaxRate) / 100);
    totalTaxCents += itemTaxCents;

    return {
      item: itemTitle,
      description: String(rawItem.description || (matchedProg ? `${matchedProg.title}${matchedProg.code ? ` (${matchedProg.code})` : ''}` : '')).trim(),
      quantity: qty,
      unitPrice: fromCents(unitPriceCents),
      amount: fromCents(taxableCents + itemTaxCents),
      lineSubtotal: fromCents(lineBaseCents),
      discount: {
        type: discType,
        value: discValue,
        amount: fromCents(itemDiscCents),
      },
      taxRate: itemTaxRate,
      taxAmount: fromCents(itemTaxCents),
      program: matchedProg ? matchedProg._id : resolvedProgram?._id || null,
    };
  });

  if (subtotalCents <= 0) {
    throw new AppError('Invoice subtotal must be strictly greater than zero.', 400);
  }

  const extraDiscountNum = Number(discount || 0);
  if (!Number.isFinite(extraDiscountNum) || extraDiscountNum < 0) {
    throw new AppError('Invoice discount cannot be negative.', 400);
  }
  const extraDiscountCents = toCents(extraDiscountNum);
  const allDiscountsCents = Math.min(subtotalCents, itemDiscountsCents + extraDiscountCents);

  // If invoice-level discount applies proportionally, recompute tax on net excluding tax if extra discount was provided
  const totalExcludingTaxCents = Math.max(0, subtotalCents - allDiscountsCents);
  if (extraDiscountCents > 0 && !advancedTaxBreakdown) {
    totalTaxCents = Math.round((totalExcludingTaxCents * effectiveTaxRate) / 100);
  }
  if (advancedTaxBreakdown) {
    totalTaxCents = toCents(advancedTaxBreakdown.taxAmount);
  }

  const totalAmountCents = Math.max(0, totalExcludingTaxCents + totalTaxCents);

  const subtotal = fromCents(subtotalCents);
  const totalDiscount = fromCents(allDiscountsCents);
  const totalExcludingTax = fromCents(totalExcludingTaxCents);
  const taxAmount = fromCents(totalTaxCents);
  const totalAmount = fromCents(totalAmountCents);

  // Validate client-supplied calculations if present (prevent tampered submissions)
  if (expectedSubtotal !== undefined && Math.abs(Number(expectedSubtotal) - subtotal) > 0.02) {
    throw new AppError(
      `Subtotal mismatch: expected ${subtotal.toFixed(2)} AED based on line items.`,
      400
    );
  }
  if (expectedTaxAmount !== undefined && Math.abs(Number(expectedTaxAmount) - taxAmount) > 0.02) {
    throw new AppError(
      `Tax amount mismatch: expected ${taxAmount.toFixed(2)} AED using approved ${effectiveTaxRate}% tax rate.`,
      400
    );
  }
  if (expectedTotalAmount !== undefined && Math.abs(Number(expectedTotalAmount) - totalAmount) > 0.02) {
    throw new AppError(
      `Final invoice total mismatch: expected ${totalAmount.toFixed(2)} AED.`,
      400
    );
  }

  // Unique invoice number validation / generation
  let finalInvoiceNumber = String(customInvoiceNumber || '').trim().toUpperCase();
  if (finalInvoiceNumber) {
    if (!finalInvoiceNumber.startsWith('AFA-')) {
      finalInvoiceNumber = `AFA-${finalInvoiceNumber.replace(/^AFA-?/i, '')}`;
    }
    if (await Invoice.exists({ invoiceNumber: finalInvoiceNumber })) {
      throw new AppError(
        `Invoice number "${finalInvoiceNumber}" already exists. Please use a unique number.`,
        409
      );
    }
  } else {
    finalInvoiceNumber = await generateUniqueManualInvoiceNumber();
  }

  // Deterministic submission fingerprint for duplicate guard
  const itemsSignature = computedItems
    .map((it) => `${it.item}|${it.description}|${it.quantity}|${it.unitPrice.toFixed(2)}|${it.program || ''}`)
    .join(';');

  const submissionHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        studentId: String(studentInfo.studentId),
        issuedDate: parsedIssuedDate.toISOString().slice(0, 10),
        dueDate: parsedDueDate.toISOString().slice(0, 10),
        taxRate: effectiveTaxRate,
        totalAmount: totalAmount.toFixed(2),
        itemsSignature,
        notes: String(notes || '').trim(),
      })
    )
    .digest('hex');

  return {
    studentInfo,
    resolvedProgram,
    resolvedBranch,
    validInvoicedBy,
    parsedIssuedDate,
    parsedDueDate,
    effectiveTaxRate,
    advancedTaxBreakdown,
    computedItems,
    subtotal,
    totalDiscount,
    totalExcludingTax,
    taxAmount,
    totalAmount,
    finalInvoiceNumber,
    paymentTerms: String(paymentTerms || 'Net 15 Days').trim() || 'Net 15 Days',
    notes: String(notes || '').trim() || 'Thank you for choosing Aqua Fishing Academy.',
    submissionHash,
  };
}

/**
 * Generates a valid binary PDF 1.4 manual invoice document.
 */
function buildManualInvoicePdfBuffer(invoice, studentInfo) {
  const escapePdf = (txt) =>
    String(txt || '')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');

  const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '-');
  const fmtAmt = (n) => `${Number(n || 0).toFixed(2)} AED`;

  const lines = [
    'AQUA FISHING HUB ERP - TAX INVOICE (MANUAL CREATION)',
    '=======================================================================================',
    `Invoice Number : ${invoice.invoiceNumber}              Status : ${invoice.status}`,
    `Invoice Date   : ${fmtDate(invoice.issuedDate)}             Due Date : ${fmtDate(invoice.dueDate)}`,
    `Payment Terms  : ${invoice.paymentTerms || 'Net 15 Days'}`,
    '---------------------------------------------------------------------------------------',
    `Bill To Student: ${studentInfo?.fullName || invoice.student?.fullName || invoice.customer?.fullName || 'Student'}`,
    `Student Code   : ${studentInfo?.studentCode || invoice.student?.studentCode || 'N/A'}`,
    `Contact        : ${studentInfo?.email || invoice.student?.email || ''} | ${studentInfo?.phone || invoice.student?.phone || ''}`,
    `Program / Branch: ${invoice.program?.title || 'Multiple / Custom Items'} | ${invoice.branch?.name || 'Main Branch'}`,
    '=======================================================================================',
    'ITEM DESCRIPTION                     | QTY | UNIT PRICE  | TAX RATE | LINE TOTAL (AED)',
    '---------------------------------------------------------------------------------------',
  ];

  for (const it of invoice.lineItems || []) {
    const label = `${it.item}${it.description ? ` - ${it.description}` : ''}`
      .slice(0, 36)
      .padEnd(36, ' ');
    const qty = String(it.quantity || 1).padStart(3, ' ');
    const unit = Number(it.unitPrice || 0).toFixed(2).padStart(11, ' ');
    const tr = `${Number(it.taxRate ?? invoice.taxRate ?? 5)}%`.padStart(8, ' ');
    const tot = Number(it.amount || 0).toFixed(2).padStart(16, ' ');
    lines.push(`${label} | ${qty} | ${unit} | ${tr} | ${tot}`);
  }

  lines.push('---------------------------------------------------------------------------------------');
  lines.push(`Subtotal (Excl. Discount) : ${fmtAmt(invoice.subtotal)}`);
  if (Number(invoice.discount || 0) > 0) {
    lines.push(`Discount                  : - ${fmtAmt(invoice.discount)}`);
  }
  lines.push(`Taxable Amount            : ${fmtAmt(invoice.totalExcludingTax ?? invoice.subtotal)}`);
  lines.push(`Tax (${invoice.taxRate ?? 5}% Approved VAT)    : ${fmtAmt(invoice.taxAmount)}`);
  lines.push(`FINAL INVOICE TOTAL       : ${fmtAmt(invoice.totalAmount)}`);
  lines.push(`Amount Paid               : ${fmtAmt(invoice.amountPaid)}`);
  lines.push(`Balance Due               : ${fmtAmt(invoice.balanceDue)}`);
  lines.push('---------------------------------------------------------------------------------------');
  lines.push(`Notes: ${String(invoice.notes || '').slice(0, 80)}`);
  lines.push(`Generated At: ${new Date().toISOString()}`);

  const streamOps = ['BT', '/F1 8.5 Tf', '32 762 Td', '13 TL'];
  lines.forEach((line, idx) => {
    if (idx === 0) streamOps.push(`(${escapePdf(line)}) Tj`);
    else streamOps.push(`T* (${escapePdf(line)}) Tj`);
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
 * GET /api/v1/manual-invoices/config
 * Exposes approved tax setting, numbering convention, and suggested unique invoice number.
 */
exports.getManualInvoiceConfig = catchAsync(async (req, res) => {
  const [suggestedInvoiceNumber, taxSettings] = await Promise.all([
    generateUniqueManualInvoiceNumber(),
    getDynamicTaxSettings(),
  ]);
  sendResponse(res, 200, 'Manual invoice configuration retrieved successfully', {
    defaultTaxRate: taxSettings.defaultTaxRate,
    approvedTaxRates: taxSettings.approvedRates,
    activeTaxConfigs: taxSettings.activeConfigs,
    taxLabel: taxSettings.primaryConfig
      ? `${taxSettings.primaryConfig.taxName} (${taxSettings.defaultTaxRate}%)`
      : 'No Active Tax (0%)',
    currency: 'AED',
    invoicePrefix: 'AFA-',
    suggestedInvoiceNumber,
    paymentTermsOptions: PAYMENT_TERMS_OPTIONS,
  });
});

/**
 * GET /api/v1/manual-invoices/students
 * Search existing students across User (+ StudentProfile) and Customer records.
 */
exports.searchStudents = catchAsync(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));

  const studentRole = await Role.findOne({ slug: 'student' }).select('_id').lean();

  const userOrConditions = [{ isStudent: true }];
  if (studentRole) userOrConditions.push({ role: studentRole._id });

  const userQuery = { $and: [{ $or: userOrConditions }] };
  const customerQuery = {};

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');

    // Also match studentCode in StudentProfile
    const matchedProfiles = await StudentProfile.find({ studentCode: regex })
      .select('user')
      .lean();
    const profileUserIds = matchedProfiles.map((p) => p.user);

    const searchOr = [{ fullName: regex }, { email: regex }, { phone: regex }, { studentCode: regex }];
    if (profileUserIds.length > 0) searchOr.push({ _id: { $in: profileUserIds } });

    userQuery.$and.push({ $or: searchOr });
    customerQuery.$or = [{ fullName: regex }, { email: regex }, { phone: regex }];
  }

  const [users, customers] = await Promise.all([
    User.find(userQuery).select('fullName email phone studentCode branch status isStudent').limit(limit).lean(),
    Customer.find(customerQuery).populate('branch', 'name code').select('fullName email phone branch city parentFullName').limit(limit).lean(),
  ]);

  const userIds = users.map((u) => u._id);
  const profiles =
    userIds.length > 0
      ? await StudentProfile.find({ user: { $in: userIds } })
          .populate('primaryBranch', 'name code city')
          .populate('enrolledPrograms', 'title code price')
          .lean()
      : [];

  const profileMap = new Map(profiles.map((p) => [String(p.user), p]));

  const results = [];
  const seenEmails = new Set();

  for (const u of users) {
    const p = profileMap.get(String(u._id));
    if (u.email) seenEmails.add(u.email.toLowerCase());
    results.push({
      _id: u._id,
      sourceType: 'user',
      fullName: u.fullName,
      email: u.email || '',
      phone: u.phone || '',
      studentCode: p?.studentCode || u.studentCode || '',
      membershipStatus: p?.membershipStatus || u.status || 'active',
      branch: p?.primaryBranch || null,
      branchName: p?.primaryBranch?.name || u.branch || 'Main Branch',
      enrolledPrograms: p?.enrolledPrograms || [],
    });
  }

  for (const c of customers) {
    if (c.email && seenEmails.has(c.email.toLowerCase())) continue;
    results.push({
      _id: c._id,
      sourceType: 'customer',
      fullName: c.fullName,
      email: c.email || '',
      phone: c.phone || '',
      studentCode: '',
      membershipStatus: 'Active',
      branch: c.branch || null,
      branchName: c.branch?.name || c.city || 'Main Branch',
      enrolledPrograms: [],
    });
  }

  sendResponse(res, 200, 'Students retrieved successfully', {
    students: results.slice(0, limit),
  });
});

/**
 * GET /api/v1/manual-invoices/students/:studentId
 * Retrieves full existing student details by ID.
 */
exports.getStudentDetails = catchAsync(async (req, res) => {
  const student = await resolveExistingStudentRecord(req.params.studentId);
  sendResponse(res, 200, 'Student details retrieved successfully', { student });
});

/**
 * GET /api/v1/manual-invoices/programs
 * Returns active academy programs for line-item selection.
 */
exports.getAvailablePrograms = catchAsync(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const query = { status: 'active' };
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [{ title: regex }, { code: regex }, { category: regex }];
  }

  const programs = await Program.find(query)
    .populate('branches', 'name code city')
    .sort({ title: 1 })
    .lean();

  sendResponse(res, 200, 'Programs retrieved successfully', { programs });
});

/**
 * POST /api/v1/manual-invoices/preview
 * Validates student, items, dates, and computes authoritative backend preview totals.
 */
exports.previewManualInvoice = catchAsync(async (req, res) => {
  const calc = await validateAndComputeManualInvoice(req.body, req.user._id);

  sendResponse(res, 200, 'Manual invoice preview calculated successfully', {
    preview: {
      invoiceNumber: calc.finalInvoiceNumber,
      issuedDate: calc.parsedIssuedDate,
      dueDate: calc.parsedDueDate,
      paymentTerms: calc.paymentTerms,
      student: {
        _id: calc.studentInfo._id,
        fullName: calc.studentInfo.fullName,
        email: calc.studentInfo.email,
        phone: calc.studentInfo.phone,
        studentCode: calc.studentInfo.studentCode,
        branchName: calc.studentInfo.branchName,
        parentInfo: calc.studentInfo.parentInfo,
      },
      program: calc.resolvedProgram,
      branch: calc.resolvedBranch,
      lineItems: calc.computedItems,
      subtotal: calc.subtotal,
      discount: calc.totalDiscount,
      totalExcludingTax: calc.totalExcludingTax,
      taxRate: calc.effectiveTaxRate,
      taxAmount: calc.taxAmount,
      totalAmount: calc.totalAmount,
      notes: calc.notes,
      currency: 'AED',
    },
  });
});

/**
 * POST /api/v1/manual-invoices
 * Validates inputs, blocks duplicate submissions, calculates totals on backend,
 * saves into the existing Invoice collection & logs in ManualInvoiceLog.
 */
exports.createManualInvoice = catchAsync(async (req, res) => {
  const idempotencyKey = String(req.body.idempotencyKey || req.headers['idempotency-key'] || '').trim();

  if (idempotencyKey) {
    const existingByKey = await ManualInvoiceLog.findOne({ idempotencyKey }).lean();
    if (existingByKey) {
      throw new AppError(
        `Duplicate invoice submission blocked. Invoice ${existingByKey.invoiceNumber} was already created for this request.`,
        409
      );
    }
  }

  const calc = await validateAndComputeManualInvoice(req.body, req.user._id);

  // Prevent accidental double-click / duplicate submission with identical payload within 5 minutes
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
  const recentDup = await ManualInvoiceLog.findOne({
    submissionHash: calc.submissionHash,
    createdBy: req.user._id,
    createdAt: { $gte: fiveMinutesAgo },
  }).lean();

  if (recentDup) {
    throw new AppError(
      `Duplicate invoice submission detected. Matching invoice ${recentDup.invoiceNumber} was just created.`,
      409
    );
  }

  let createdInvoice;
  try {
    createdInvoice = await Invoice.create({
      invoiceNumber: calc.finalInvoiceNumber,
      customer: calc.studentInfo.customerPayerId,
      student: calc.studentInfo.studentId,
      invoicedBy: calc.validInvoicedBy,
      program: calc.resolvedProgram?._id || calc.computedItems[0]?.program || null,
      branch: calc.resolvedBranch,
      lineItems: calc.computedItems.map((it) => ({
        item: it.item,
        description: it.description,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        amount: it.amount,
        discount: it.discount,
        taxRate: it.taxRate,
        taxAmount: it.taxAmount,
        program: it.program,
      })),
      subtotal: calc.subtotal,
      totalExcludingTax: calc.totalExcludingTax,
      taxRate: calc.effectiveTaxRate,
      taxAmount: calc.taxAmount,
      discount: calc.totalDiscount,
      totalAmount: calc.totalAmount,
      amountPaid: 0,
      amountRefunded: 0,
      balanceDue: calc.totalAmount,
      status: 'Sent',
      issuedDate: calc.parsedIssuedDate,
      dueDate: calc.parsedDueDate,
      paymentTerms: calc.paymentTerms,
      notes: calc.notes,
      createdBy: req.user._id,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError(
        `Invoice number "${calc.finalInvoiceNumber}" already exists.`,
        409
      );
    }
    throw err;
  }

  const log = await ManualInvoiceLog.create({
    invoice: createdInvoice._id,
    invoiceNumber: createdInvoice.invoiceNumber,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    submissionHash: calc.submissionHash,
    student: calc.studentInfo.studentId,
    customer: calc.studentInfo.customerPayerId,
    program: createdInvoice.program,
    branch: createdInvoice.branch,
    subtotal: createdInvoice.subtotal,
    taxRate: createdInvoice.taxRate,
    taxAmount: createdInvoice.taxAmount,
    discount: createdInvoice.discount,
    totalAmount: createdInvoice.totalAmount,
    notes: createdInvoice.notes,
    createdBy: req.user._id,
  });

  // Preserve immutable InvoiceTaxRecord snapshot for tax traceability & historical isolation
  await taxHelpers.recordInvoiceTaxSnapshot({
    invoice: createdInvoice,
    taxCalc: calc.advancedTaxBreakdown || {
      taxConfiguration: null,
      subtotal: createdInvoice.subtotal,
      discount: createdInvoice.discount,
      taxableAmount: createdInvoice.totalExcludingTax,
      taxRate: createdInvoice.taxRate,
      taxAmount: createdInvoice.taxAmount,
      totalAmount: createdInvoice.totalAmount,
      isExempt: false,
      exemptionReason: '',
      items: createdInvoice.lineItems.map((it) => ({
        item: it.item,
        taxConfiguration: null,
        taxCode: '',
        taxName: '',
        taxType: '',
        taxableAmount: Number((it.quantity * it.unitPrice).toFixed(2)),
        taxRate: it.taxRate,
        taxAmount: it.taxAmount,
        isTaxExempt: false,
      })),
    },
    userId: req.user._id,
  });

  if (calc.studentInfo.sourceType === 'user') {
    await Notification.create({
      recipient: calc.studentInfo.customerPayerId,
      title: 'New Invoice Generated',
      message: `Manual invoice ${createdInvoice.invoiceNumber} for AED ${createdInvoice.totalAmount.toFixed(2)} has been issued.`,
      type: 'payment_reminder',
      link: '/finance/invoices',
    }).catch(() => {});
  }

  const erpWorkflowService = require('../services/erpWorkflowService');
  const createdInvoiceDoc = await Invoice.findById(createdInvoice._id);

  let creditOutcome = null;
  if (createdInvoiceDoc && Number(req.body?.applyCreditAmount) > 0) {
    creditOutcome = await erpWorkflowService.applyWalletCreditToInvoice({
      studentOrCustomerId: calc.studentInfo.studentId || calc.studentInfo.customerPayerId,
      invoice: createdInvoiceDoc,
      requestedAmount: req.body.applyCreditAmount,
      actorId: req.user._id,
      notes: req.body.creditNotes || 'Credit applied during manual invoice creation',
    });
  }

  await erpWorkflowService
    .autoAssignMembershipFromInvoice({
      invoice: createdInvoiceDoc || createdInvoice,
      explicitMembershipPackageId: req.body?.membershipPackageId || null,
      explicitMembershipId: req.body?.membershipId || null,
      actorId: req.user._id,
    })
    .catch(() => {});

  if (req.body?.calendarEventId) {
    await erpWorkflowService
      .attachInvoiceToCalendarRegistration({
        calendarEventId: req.body.calendarEventId,
        registrationId: req.body.registrationId,
        invoice: createdInvoiceDoc || createdInvoice,
      })
      .catch(() => {});
  }

  let linkOutcome = null;
  if (
    createdInvoiceDoc &&
    Number(createdInvoiceDoc.balanceDue) > 0 &&
    (req.body?.generatePaymentLink || req.body?.selectedPaymentMethod || req.body?.paymentMethodConfigId)
  ) {
    try {
      linkOutcome = await erpWorkflowService.createInvoicePaymentMethodAndLink({
        invoice: createdInvoiceDoc,
        selectedPaymentMethod: req.body?.selectedPaymentMethod || '',
        paymentMethodConfigId: req.body?.paymentMethodConfigId || null,
        leadId: req.body?.leadId || null,
        actorId: req.user._id,
        baseClientUrl: req.headers?.origin || '',
        generateLink: req.body?.generatePaymentLink !== false,
      });
    } catch (linkErr) {
      console.warn('[createManualInvoice] Payment link warning:', linkErr.message);
    }
  }

  const populated = await Invoice.findById(createdInvoice._id)
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .populate('invoicedBy', 'fullName email')
    .populate('program', 'title code price')
    .populate('branch', 'name code city')
    .lean();

  // Enrich customer/student fallback if Customer record was used
  if ((!populated.student || !populated.student.fullName) && calc.studentInfo.sourceType === 'customer') {
    populated.student = {
      _id: calc.studentInfo._id,
      fullName: calc.studentInfo.fullName,
      email: calc.studentInfo.email,
      phone: calc.studentInfo.phone,
      studentCode: calc.studentInfo.studentCode,
    };
    if (!populated.customer || !populated.customer.fullName) {
      populated.customer = populated.student;
    }
  }

  if (linkOutcome?.paymentLink) {
    populated.paymentLink = linkOutcome.paymentLink;
    populated.paymentUrl = linkOutcome.paymentUrl;
  }
  if (creditOutcome) {
    populated.creditApplication = creditOutcome.application;
    populated.walletBalanceAfter = creditOutcome.wallet?.availableCredit;
  }

  sendResponse(res, 201, 'Manual invoice created successfully', {
    invoice: populated,
    manualLogId: log._id,
    paymentLink: linkOutcome?.paymentLink || null,
    creditApplication: creditOutcome?.application || null,
  });
});

/**
 * GET /api/v1/manual-invoices/:id/pdf
 * Generates a valid binary PDF document for any invoice created in the ERP.
 */
exports.downloadManualInvoicePdf = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }

  const invoice = await Invoice.findById(id)
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .populate('program', 'title code')
    .populate('branch', 'name code')
    .lean();

  if (!invoice) {
    throw new AppError('Invoice not found.', 404);
  }

  const roleSlug = req.user.role?.slug;
  if (roleSlug === 'student') {
    const uid = String(req.user._id);
    if (String(invoice.customer?._id || invoice.customer) !== uid && String(invoice.student?._id || invoice.student) !== uid) {
      throw new AppError('Not authorized to access this invoice PDF.', 403);
    }
  }

  let studentInfo = invoice.student?.fullName ? invoice.student : invoice.customer;
  if (!studentInfo || !studentInfo.fullName) {
    const cust = await Customer.findById(invoice.student || invoice.customer)
      .select('fullName email phone')
      .lean();
    if (cust) studentInfo = cust;
  }

  const pdfBuffer = buildManualInvoicePdfBuffer(invoice, studentInfo);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="invoice-${invoice.invoiceNumber}.pdf"`
  );
  res.status(200).send(pdfBuffer);
});
