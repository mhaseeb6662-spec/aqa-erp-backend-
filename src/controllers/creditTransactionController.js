const mongoose = require('mongoose');
const CreditWallet = require('../models/CreditWallet');
const CreditTransaction = require('../models/CreditTransaction');
const { toCents, fromCents, CREDIT_TRANSACTION_TYPES, TRANSACTION_STATUSES } = require('../models/CreditTransaction');
const CreditWalletTransaction = require('../models/CreditWalletTransaction');
const CreditReason = require('../models/CreditReason');
const Customer = require('../models/Customer');
const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Parses and strictly validates a positive monetary amount with at most 2 decimal places.
 */
function parsePositiveCreditCents(rawAmount) {
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    throw new AppError('Credit amount is required.', 400);
  }
  const num = Number(rawAmount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new AppError('Credit amount must be strictly greater than zero.', 400);
  }
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw new AppError('Credit amount cannot have more than 2 decimal places.', 400);
  }
  if (rounded <= 0) {
    throw new AppError('Credit amount must be at least 0.01.', 400);
  }
  return rounded;
}

async function generateUniqueTransactionId(session = null) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(100000 + Math.random() * 900000);
    const candidate = `CTX-${suffix}`;
    const q = CreditTransaction.exists({ transactionId: candidate });
    if (session) q.session(session);
    const exists = await q;
    if (!exists) return candidate;
  }
  return `CTX-${Date.now().toString().slice(-8)}`;
}

/**
 * Executes work inside a MongoDB ACID database transaction (`startSession` + `withTransaction`).
 * Falls back cleanly only if connected to a non-replica-set standalone MongoDB daemon.
 */
async function runWithDatabaseTransaction(workFn) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await workFn(session);
    });
    return { result, usedTransaction: true };
  } catch (err) {
    const msg = String(err?.message || '');
    const isStandaloneUnsupported =
      err?.code === 20 ||
      err?.codeName === 'IllegalOperation' ||
      msg.includes('Transaction numbers are only allowed on a replica set');

    if (!isStandaloneUnsupported) {
      throw err;
    }

    // Standalone MongoDB fallback with optimistic lock & compensatory cleanup
    const result = await workFn(null, { isStandaloneFallback: true });
    return { result, usedTransaction: false };
  } finally {
    await session.endSession();
  }
}

/**
 * GET /api/v1/credit-wallets/reasons
 * Lists configurable credit reasons (default active reasons; pass ?includeInactive=true for management).
 */
exports.getCreditReasons = catchAsync(async (req, res) => {
  const { includeInactive = 'false' } = req.query;
  const query = includeInactive === 'true' ? {} : { isActive: true };

  const reasons = await CreditReason.find(query)
    .populate('createdBy', 'firstName lastName email')
    .sort({ label: 1 })
    .lean();

  sendResponse(res, 200, 'Configurable credit reasons retrieved successfully', { reasons });
});

/**
 * POST /api/v1/credit-wallets/reasons
 * Adds a new configurable credit reason without hardcoding financial policies.
 */
exports.createCreditReason = catchAsync(async (req, res) => {
  const { label, code, description = '' } = req.body;

  const trimmedLabel = String(label || '').trim();
  if (!trimmedLabel) {
    throw new AppError('Reason label is required.', 400);
  }

  const normalizedCode = (
    code
      ? String(code).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')
      : trimmedLabel.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  ).replace(/^_+|_+$/g, '');

  if (!normalizedCode) {
    throw new AppError('Valid reason code is required.', 400);
  }

  const exists = await CreditReason.exists({ code: normalizedCode });
  if (exists) {
    throw new AppError(`Credit reason code "${normalizedCode}" already exists.`, 409);
  }

  const reason = await CreditReason.create({
    code: normalizedCode,
    label: trimmedLabel,
    description: String(description || '').trim(),
    isActive: true,
    isSystem: false,
    createdBy: req.user?._id || null,
  });

  sendResponse(res, 201, 'Credit reason created successfully', { reason });
});

/**
 * PATCH /api/v1/credit-wallets/reasons/:reasonId
 * Updates a configurable credit reason (label, description, isActive).
 */
exports.updateCreditReason = catchAsync(async (req, res) => {
  const { reasonId } = req.params;
  if (!mongoose.isValidObjectId(reasonId)) {
    throw new AppError('Invalid credit reason ID.', 400);
  }

  const reason = await CreditReason.findById(reasonId);
  if (!reason) {
    throw new AppError('Credit reason not found.', 404);
  }

  const { label, description, isActive } = req.body;
  if (label !== undefined) {
    const trimmed = String(label).trim();
    if (!trimmed) throw new AppError('Reason label cannot be empty.', 400);
    reason.label = trimmed;
  }
  if (description !== undefined) {
    reason.description = String(description || '').trim();
  }
  if (isActive !== undefined) {
    reason.isActive = Boolean(isActive);
  }

  await reason.save();
  sendResponse(res, 200, 'Credit reason updated successfully', { reason });
});

/**
 * Read-only lookup for StudentProfile.studentCode keyed by lowercased student email.
 */
async function buildStudentCodeMap(students = []) {
  const emails = Array.from(
    new Set(
      students
        .map((s) => (s?.email ? String(s.email).trim().toLowerCase() : ''))
        .filter(Boolean)
    )
  );
  if (emails.length === 0) return new Map();

  const users = await User.find({ email: { $in: emails } }).select('_id email').lean();
  if (users.length === 0) return new Map();

  const userIdByEmail = new Map();
  const userIds = [];
  for (const u of users) {
    if (u?.email) {
      userIdByEmail.set(String(u.email).toLowerCase(), String(u._id));
      userIds.push(u._id);
    }
  }

  const profiles = await StudentProfile.find({ user: { $in: userIds } })
    .select('user studentCode')
    .lean();
  const codeByUserId = new Map();
  for (const p of profiles) {
    if (p?.user && p?.studentCode) {
      codeByUserId.set(String(p.user), p.studentCode);
    }
  }

  const codeByEmail = new Map();
  for (const [email, userId] of userIdByEmail.entries()) {
    const code = codeByUserId.get(userId);
    if (code) codeByEmail.set(email, code);
  }
  return codeByEmail;
}

function formatPersonName(userObj, fallback = 'System') {
  if (!userObj || typeof userObj !== 'object') return fallback;
  const full =
    userObj.fullName ||
    `${userObj.firstName || ''} ${userObj.lastName || ''}`.trim() ||
    userObj.email ||
    fallback;
  return full;
}

function escapeCsvCell(val) {
  let str = val === null || val === undefined ? '' : String(val);
  // Prevent CSV spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Loads unified credit transaction history across `credit_transactions` and
 * `credit_wallet_transactions`, computing effective REVERSED status dynamically
 * without mutating posted records, and applying search, filters, sorting, and totals.
 */
async function loadUnifiedHistory(params = {}) {
  const {
    search = '',
    studentSearch = '',
    studentId = '',
    walletId = '',
    walletCode = '',
    transactionId = '',
    transactionType = 'all',
    status = 'all',
    reason = 'all',
    dateFrom = '',
    dateTo = '',
    sortOrder = 'desc',
  } = params;

  const [newTxns, legacyTxns, reversalLinks] = await Promise.all([
    CreditTransaction.find({})
      .populate('student', 'fullName firstName lastName email phone')
      .populate('wallet', 'walletCode availableCredit totalCreditAdded totalCreditUsed status')
      .populate('createdBy', 'fullName firstName lastName email')
      .populate('reversedTransaction', 'transactionId referenceNumber creditAmount transactionDate')
      .lean(),
    CreditWalletTransaction.find({})
      .populate('student', 'fullName firstName lastName email phone')
      .populate('wallet', 'walletCode availableCredit totalCreditAdded totalCreditUsed status')
      .populate('performedBy', 'fullName firstName lastName email')
      .lean(),
    CreditTransaction.find({ transactionType: 'REVERSAL', reversedTransaction: { $ne: null } })
      .populate('createdBy', 'fullName firstName lastName email')
      .lean(),
  ]);

  const reversalByOrigId = new Map();
  for (const rev of reversalLinks) {
    if (rev.reversedTransaction) {
      reversalByOrigId.set(String(rev.reversedTransaction), {
        _id: String(rev._id),
        transactionId: rev.transactionId,
        referenceNumber: rev.referenceNumber,
        transactionDate: rev.transactionDate,
        createdAt: rev.createdAt,
        reason: rev.reason,
        createdByName: formatPersonName(rev.createdBy),
      });
    }
  }

  const allStudents = [
    ...newTxns.map((t) => t.student),
    ...legacyTxns.map((t) => t.student),
  ].filter(Boolean);
  const codeByEmail = await buildStudentCodeMap(allStudents);

  const normalized = [];

  for (const t of newTxns) {
    const stObj = t.student && typeof t.student === 'object' ? t.student : null;
    const wObj = t.wallet && typeof t.wallet === 'object' ? t.wallet : null;
    const email = stObj?.email ? String(stObj.email).trim().toLowerCase() : '';
    const studentCode = (email && codeByEmail.get(email)) || '';
    const studentName =
      stObj?.fullName ||
      `${stObj?.firstName || ''} ${stObj?.lastName || ''}`.trim() ||
      'Unknown Student';

    const reversalInfo = reversalByOrigId.get(String(t._id)) || null;
    const effectiveStatus = reversalInfo ? 'REVERSED' : t.status || 'POSTED';

    const isDebit =
      t.creditDirection === 'DEBIT' ||
      t.transactionType === 'CREDIT_USED' ||
      t.transactionType === 'REVERSAL';
    const creditAdded =
      typeof t.creditAdded === 'number' && (t.creditAdded > 0 || t.creditUsed > 0)
        ? t.creditAdded
        : isDebit
          ? 0
          : t.creditAmount;
    const creditUsed =
      typeof t.creditUsed === 'number' && (t.creditAdded > 0 || t.creditUsed > 0)
        ? t.creditUsed
        : isDebit
          ? t.creditAmount
          : 0;

    normalized.push({
      _id: String(t._id),
      transactionId: t.transactionId,
      transactionCode: t.transactionId,
      transactionDate: t.transactionDate || t.createdAt,
      createdAt: t.createdAt,
      studentId: stObj?._id ? String(stObj._id) : String(t.student || ''),
      studentCode,
      studentName,
      studentEmail: stObj?.email || '',
      studentPhone: stObj?.phone || '',
      walletId: wObj?._id ? String(wObj._id) : String(t.wallet || ''),
      walletCode: t.walletCode || wObj?.walletCode || '',
      walletStatus: wObj?.status || '',
      walletCurrentBalance: wObj?.availableCredit ?? null,
      transactionType: t.transactionType,
      creditDirection: isDebit ? 'DEBIT' : 'CREDIT',
      creditAmount: t.creditAmount,
      creditAdded,
      creditUsed,
      referenceNumber: t.referenceNumber,
      originalReferenceNumber: t.originalReferenceNumber || t.referenceNumber,
      previousBalance: t.balanceBefore,
      newBalance: t.balanceAfter,
      balanceBefore: t.balanceBefore,
      balanceAfter: t.balanceAfter,
      transactionStatus: effectiveStatus,
      reversalInfo,
      reversedTransaction: t.reversedTransaction || null,
      reason: t.reason || '',
      description: t.description || '',
      supportingDocument: t.supportingDocument || null,
      createdBy: t.createdBy || null,
      createdByName: formatPersonName(t.createdBy),
      sourceTable: 'credit_transactions',
    });
  }

  for (const t of legacyTxns) {
    const stObj = t.student && typeof t.student === 'object' ? t.student : null;
    const wObj = t.wallet && typeof t.wallet === 'object' ? t.wallet : null;
    const email = stObj?.email ? String(stObj.email).trim().toLowerCase() : '';
    const studentCode = (email && codeByEmail.get(email)) || '';
    const studentName =
      stObj?.fullName ||
      `${stObj?.firstName || ''} ${stObj?.lastName || ''}`.trim() ||
      'Unknown Student';

    const mappedType = t.type === 'ADJUSTMENT' ? 'CREDIT_ADJUSTMENT' : t.type;
    const isDebit = t.type === 'CREDIT_USED';

    normalized.push({
      _id: String(t._id),
      transactionId: t.transactionCode,
      transactionCode: t.transactionCode,
      transactionDate: t.transactionDate || t.createdAt,
      createdAt: t.createdAt,
      studentId: stObj?._id ? String(stObj._id) : String(t.student || ''),
      studentCode,
      studentName,
      studentEmail: stObj?.email || '',
      studentPhone: stObj?.phone || '',
      walletId: wObj?._id ? String(wObj._id) : String(t.wallet || ''),
      walletCode: wObj?.walletCode || '',
      walletStatus: wObj?.status || '',
      walletCurrentBalance: wObj?.availableCredit ?? null,
      transactionType: mappedType,
      creditDirection: isDebit ? 'DEBIT' : 'CREDIT',
      creditAmount: t.amount,
      creditAdded: isDebit ? 0 : t.amount,
      creditUsed: isDebit ? t.amount : 0,
      referenceNumber: t.reference || t.transactionCode,
      originalReferenceNumber: t.reference || t.transactionCode,
      previousBalance: t.balanceBefore,
      newBalance: t.balanceAfter,
      balanceBefore: t.balanceBefore,
      balanceAfter: t.balanceAfter,
      transactionStatus: 'POSTED',
      reversalInfo: null,
      reversedTransaction: null,
      reason:
        t.reference === 'INITIAL_WALLET_CREDIT' || t.reference === 'INITIAL_CREDIT'
          ? 'Opening Wallet Balance'
          : 'Wallet Ledger Entry',
      description: t.notes || '',
      supportingDocument: null,
      createdBy: t.performedBy || null,
      createdByName: formatPersonName(t.performedBy),
      sourceTable: 'credit_wallet_transactions',
    });
  }

  let parsedFrom = null;
  if (dateFrom) {
    parsedFrom = new Date(dateFrom);
    if (Number.isNaN(parsedFrom.getTime())) throw new AppError('Invalid dateFrom filter.', 400);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom).trim())) {
      parsedFrom.setUTCHours(0, 0, 0, 0);
    }
  }
  let parsedTo = null;
  if (dateTo) {
    parsedTo = new Date(dateTo);
    if (Number.isNaN(parsedTo.getTime())) throw new AppError('Invalid dateTo filter.', 400);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateTo).trim())) {
      parsedTo.setUTCHours(23, 59, 59, 999);
    } else {
      parsedTo.setHours(23, 59, 59, 999);
    }
  }

  if (status && status !== 'all' && !TRANSACTION_STATUSES.includes(status)) {
    throw new AppError(`Invalid status filter. Allowed: ${TRANSACTION_STATUSES.join(', ')}`, 400);
  }

  const trimmedGeneral = String(search || '').trim().toLowerCase();
  const trimmedStudent = String(studentSearch || '').trim().toLowerCase();
  const trimmedWalletCode = String(walletCode || '').trim().toLowerCase();
  const trimmedWalletId = String(walletId || '').trim();
  const trimmedTxnId = String(transactionId || '').trim().toLowerCase();

  const filtered = normalized.filter((item) => {
    if (studentId && item.studentId !== String(studentId)) return false;

    if (trimmedWalletId) {
      const matchesObjectId = item.walletId === trimmedWalletId;
      const matchesCode = item.walletCode.toLowerCase().includes(trimmedWalletId.toLowerCase());
      if (!matchesObjectId && !matchesCode) return false;
    }

    if (trimmedWalletCode && !item.walletCode.toLowerCase().includes(trimmedWalletCode)) {
      return false;
    }

    if (trimmedTxnId) {
      const matchesId = item.transactionId.toLowerCase().includes(trimmedTxnId);
      const matchesRef = item.referenceNumber.toLowerCase().includes(trimmedTxnId);
      if (!matchesId && !matchesRef) return false;
    }

    if (trimmedStudent) {
      const matchesStudent =
        item.studentName.toLowerCase().includes(trimmedStudent) ||
        item.studentEmail.toLowerCase().includes(trimmedStudent) ||
        item.studentPhone.toLowerCase().includes(trimmedStudent) ||
        item.studentCode.toLowerCase().includes(trimmedStudent) ||
        item.studentId.toLowerCase().includes(trimmedStudent);
      if (!matchesStudent) return false;
    }

    if (trimmedGeneral) {
      const haystack = [
        item.transactionId,
        item.referenceNumber,
        item.originalReferenceNumber,
        item.walletCode,
        item.studentName,
        item.studentEmail,
        item.studentPhone,
        item.studentCode,
        item.reason,
        item.description,
        item.createdByName,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(trimmedGeneral)) return false;
    }

    if (transactionType && transactionType !== 'all') {
      if (transactionType === 'ADJUSTMENT' || transactionType === 'CREDIT_ADJUSTMENT') {
        if (item.transactionType !== 'CREDIT_ADJUSTMENT' && item.transactionType !== 'ADJUSTMENT') {
          return false;
        }
      } else if (item.transactionType !== transactionType) {
        return false;
      }
    }

    if (status && status !== 'all' && item.transactionStatus !== status) return false;
    if (reason && reason !== 'all' && item.reason !== reason) return false;

    const dt = new Date(item.transactionDate || item.createdAt);
    if (parsedFrom && dt < parsedFrom) return false;
    if (parsedTo && dt > parsedTo) return false;

    return true;
  });

  const dir = String(sortOrder).toLowerCase() === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    const dtA = new Date(a.transactionDate || a.createdAt).getTime();
    const dtB = new Date(b.transactionDate || b.createdAt).getTime();
    if (dtA !== dtB) return (dtA - dtB) * dir;
    const crA = new Date(a.createdAt).getTime();
    const crB = new Date(b.createdAt).getTime();
    return (crA - crB) * dir;
  });

  let totalAddedCents = 0;
  let totalUsedCents = 0;
  let postedCount = 0;
  let reversedCount = 0;

  for (const item of filtered) {
    totalAddedCents += toCents(item.creditAdded || 0);
    totalUsedCents += toCents(item.creditUsed || 0);
    if (item.transactionStatus === 'REVERSED') reversedCount += 1;
    else postedCount += 1;
  }

  return {
    items: filtered,
    summary: {
      totalTransactions: filtered.length,
      totalCreditAdded: fromCents(totalAddedCents),
      totalCreditUsed: fromCents(totalUsedCents),
      postedCount,
      reversedCount,
    },
  };
}

/**
 * GET /api/v1/credit-wallets/transactions
 * Lists complete traceable credit transaction history across wallets with filters and pagination.
 */
exports.getCreditTransactions = catchAsync(async (req, res) => {
  const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;

  const { items, summary } = await loadUnifiedHistory(req.query);
  const paginated = items.slice(skip, skip + limitNum);

  sendResponse(
    res,
    200,
    'Credit transaction history retrieved successfully',
    { transactions: paginated, summary },
    {
      total: items.length,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(items.length / limitNum)),
    }
  );
});

/**
 * GET /api/v1/credit-wallets/transactions/export
 * Exports filtered Credit Transaction History to RFC-4180 CSV for authorized users.
 */
exports.exportCreditTransactionsCsv = catchAsync(async (req, res) => {
  const { items } = await loadUnifiedHistory(req.query);

  const headers = [
    'Transaction ID',
    'Transaction Date',
    'Student ID',
    'Student Name',
    'Wallet ID',
    'Transaction Type',
    'Credit Added (AED)',
    'Credit Used (AED)',
    'Transaction Reference',
    'Previous Balance (AED)',
    'New Balance (AED)',
    'Transaction Status',
    'Reason',
    'Description',
    'Created By',
    'Created At',
  ];

  const lines = [headers.map(escapeCsvCell).join(',')];

  for (const t of items) {
    const row = [
      t.transactionId,
      t.transactionDate ? new Date(t.transactionDate).toISOString() : '',
      t.studentCode || t.studentId,
      t.studentName,
      t.walletCode,
      t.transactionType,
      Number(t.creditAdded || 0).toFixed(2),
      Number(t.creditUsed || 0).toFixed(2),
      t.referenceNumber,
      Number(t.previousBalance || 0).toFixed(2),
      Number(t.newBalance || 0).toFixed(2),
      t.transactionStatus,
      t.reason,
      t.description,
      t.createdByName,
      t.createdAt ? new Date(t.createdAt).toISOString() : '',
    ];
    lines.push(row.map(escapeCsvCell).join(','));
  }

  const csvBody = '\uFEFF' + lines.join('\r\n');
  const stamp = new Date().toISOString().slice(0, 10);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="credit-transaction-history-${stamp}.csv"`);
  res.status(200).send(csvBody);
});

/**
 * GET /api/v1/credit-wallets/transactions/:id
 * Retrieves full individual transaction details and traceable running wallet audit trail.
 */
exports.getCreditTransactionById = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { items } = await loadUnifiedHistory({ sortOrder: 'asc' });

  const target = items.find(
    (item) =>
      item._id === String(id) ||
      item.transactionId.toUpperCase() === String(id).trim().toUpperCase()
  );

  if (!target) {
    throw new AppError('Credit transaction record not found.', 404);
  }

  const walletDoc = await CreditWallet.findById(target.walletId)
    .select('walletCode availableCredit totalCreditAdded totalCreditUsed status createdAt lastTransactionDate')
    .lean();

  // Chronological audit trail for this student's wallet so every movement is traceable to current balance
  const walletTrail = items.filter((item) => item.walletId === target.walletId);

  sendResponse(res, 200, 'Credit transaction details retrieved successfully', {
    transaction: target,
    wallet: walletDoc,
    auditTrail: walletTrail,
  });
});

/**
 * POST /api/v1/credit-wallets/transactions/:id/reverse
 * Permitted reversal entry: NEVER overwrites or deletes the original posted transaction.
 * Creates a new immutable REVERSAL entry and updates wallet balance atomically.
 */
exports.reverseCreditTransaction = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { reason = 'Permitted Transaction Reversal', description = '', referenceNumber } = req.body;

  const lookupQuery = mongoose.isValidObjectId(id)
    ? { _id: id }
    : { transactionId: String(id).trim().toUpperCase() };

  const origTxn = await CreditTransaction.findOne(lookupQuery).lean();
  if (!origTxn) {
    throw new AppError('Original credit transaction not found in credit_transactions ledger.', 404);
  }

  if (origTxn.transactionType === 'REVERSAL') {
    throw new AppError('A reversal entry cannot itself be reversed.', 400);
  }

  const alreadyReversed = await CreditTransaction.findOne({
    reversedTransaction: origTxn._id,
    transactionType: 'REVERSAL',
  }).lean();
  if (alreadyReversed) {
    throw new AppError(
      `Transaction ${origTxn.transactionId} has already been reversed by ${alreadyReversed.transactionId}.`,
      409
    );
  }

  const normalizedRef = String(
    referenceNumber || `REV-${origTxn.referenceNumber}`
  )
    .trim()
    .toUpperCase();

  const refConflict = await CreditTransaction.exists({ referenceNumber: normalizedRef });
  if (refConflict) {
    throw new AppError(`Reference number "${normalizedRef}" is already in use.`, 409);
  }

  const reversedReason = String(reason || '').trim();
  if (!reversedReason) {
    throw new AppError('Reversal reason is required.', 400);
  }

  let outcome;
  try {
    const txRun = await runWithDatabaseTransaction(async (session, opts = {}) => {
      const walletQuery = CreditWallet.findById(origTxn.wallet);
      if (session) walletQuery.session(session);
      const wallet = await walletQuery;

      if (!wallet) {
        throw new AppError('Associated student credit wallet not found.', 404);
      }
      if (wallet.status !== 'Active') {
        throw new AppError(`Cannot post reversal while wallet ${wallet.walletCode} is ${wallet.status}.`, 400);
      }

      const amountCents = toCents(origTxn.creditAmount);
      const balanceBeforeCents = toCents(wallet.availableCredit);
      const isReversingCreditAddition =
        origTxn.creditDirection !== 'DEBIT' && origTxn.transactionType !== 'CREDIT_USED';

      let balanceAfterCents;
      let totalAddedAfterCents = toCents(wallet.totalCreditAdded);
      let totalUsedAfterCents = toCents(wallet.totalCreditUsed);

      if (isReversingCreditAddition) {
        if (balanceBeforeCents < amountCents) {
          throw new AppError(
            `Insufficient wallet balance (${fromCents(balanceBeforeCents)} AED) to reverse ${fromCents(amountCents)} AED.`,
            400
          );
        }
        balanceAfterCents = balanceBeforeCents - amountCents;
        totalAddedAfterCents = Math.max(0, totalAddedAfterCents - amountCents);
      } else {
        balanceAfterCents = balanceBeforeCents + amountCents;
        totalUsedAfterCents = Math.max(0, totalUsedAfterCents - amountCents);
      }

      const balanceBefore = fromCents(balanceBeforeCents);
      const balanceAfter = fromCents(balanceAfterCents);
      const newTxnId = await generateUniqueTransactionId(session);
      const now = new Date();

      const revPayload = {
        transactionId: newTxnId,
        wallet: wallet._id,
        walletCode: wallet.walletCode,
        student: origTxn.student,
        transactionType: 'REVERSAL',
        creditDirection: isReversingCreditAddition ? 'DEBIT' : 'CREDIT',
        creditAmount: fromCents(amountCents),
        creditAdded: isReversingCreditAddition ? 0 : fromCents(amountCents),
        creditUsed: isReversingCreditAddition ? fromCents(amountCents) : 0,
        balanceBefore,
        balanceAfter,
        transactionDate: now,
        referenceNumber: normalizedRef,
        originalReferenceNumber: origTxn.referenceNumber,
        reversedTransaction: origTxn._id,
        reason: reversedReason,
        description:
          String(description || '').trim() ||
          `Reversal of transaction ${origTxn.transactionId} (Ref: ${origTxn.referenceNumber})`,
        status: 'POSTED',
        createdBy: req.user._id,
      };

      const walletSet = {
        availableCredit: balanceAfter,
        totalCreditAdded: fromCents(totalAddedAfterCents),
        totalCreditUsed: fromCents(totalUsedAfterCents),
        lastTransactionDate: now,
        updatedBy: req.user._id,
      };

      if (opts.isStandaloneFallback) {
        const updatedWallet = await CreditWallet.findOneAndUpdate(
          {
            _id: wallet._id,
            availableCredit: wallet.availableCredit,
            status: 'Active',
          },
          { $set: walletSet },
          { new: true }
        );
        if (!updatedWallet) {
          throw new AppError('Concurrent wallet balance change detected. Please retry.', 409);
        }
        try {
          const createdRev = await CreditTransaction.create(revPayload);
          return { wallet: updatedWallet, reversal: createdRev };
        } catch (err) {
          await CreditWallet.updateOne(
            { _id: wallet._id },
            {
              $set: {
                availableCredit: wallet.availableCredit,
                totalCreditAdded: wallet.totalCreditAdded,
                totalCreditUsed: wallet.totalCreditUsed,
                lastTransactionDate: wallet.lastTransactionDate,
                updatedBy: wallet.updatedBy,
              },
            }
          );
          throw err;
        }
      }

      const [createdRev] = await CreditTransaction.create([revPayload], { session });
      const upd = await CreditWallet.updateOne(
        {
          _id: wallet._id,
          availableCredit: wallet.availableCredit,
          status: 'Active',
        },
        { $set: walletSet },
        { session }
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('Concurrent wallet balance change detected. Reversal rolled back.', 409);
      }
      const updatedWallet = await CreditWallet.findById(wallet._id).session(session);
      return { wallet: updatedWallet, reversal: createdRev };
    });

    outcome = txRun.result;
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError('Duplicate reversal or reference number detected.', 409);
    }
    throw err;
  }

  const populatedReversal = await CreditTransaction.findById(outcome.reversal._id)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('wallet', 'walletCode availableCredit status')
    .populate('createdBy', 'fullName firstName lastName email')
    .populate('reversedTransaction', 'transactionId referenceNumber creditAmount')
    .lean();

  sendResponse(res, 201, 'Reversal transaction recorded successfully', {
    wallet: outcome.wallet,
    reversalTransaction: populatedReversal,
  });
});

/**
 * POST /api/v1/credit-wallets/transactions/add-credit
 * Also reachable via POST /api/v1/credit-wallets/:id/add-credit
 * Atomically adds credit to an existing student's wallet using decimal-safe arithmetic
 * and a MongoDB transaction, storing an immutable entry in `credit_transactions`.
 */
exports.addCreditToWallet = catchAsync(async (req, res) => {
  const walletParamId = req.params.id;
  const {
    studentId: bodyStudentId,
    walletId: bodyWalletId,
    creditAmount,
    creditDate,
    referenceNumber,
    reason,
    reasonId,
    description = '',
    supportingDocument = null,
    idempotencyKey,
  } = req.body;

  const targetWalletLookup = walletParamId || bodyWalletId;
  const targetStudentId = bodyStudentId;

  if (!targetStudentId && !targetWalletLookup) {
    throw new AppError('Student selection or Wallet ID is required.', 400);
  }
  if (targetStudentId && !mongoose.isValidObjectId(targetStudentId)) {
    throw new AppError('Invalid student ID format.', 400);
  }
  if (targetWalletLookup && !mongoose.isValidObjectId(targetWalletLookup)) {
    throw new AppError('Invalid wallet ID format.', 400);
  }

  // 1. Validate decimal-safe positive credit amount
  const amountCents = parsePositiveCreditCents(creditAmount);
  const cleanCreditAmount = fromCents(amountCents);

  // 2. Validate Credit Reference Number
  const normalizedRef = String(referenceNumber || '').trim().toUpperCase();
  if (!normalizedRef) {
    throw new AppError('Credit reference number is required.', 400);
  }

  // 3. Validate Credit Date
  let parsedCreditDate = new Date();
  if (creditDate !== undefined && creditDate !== null && creditDate !== '') {
    parsedCreditDate = new Date(creditDate);
    if (Number.isNaN(parsedCreditDate.getTime())) {
      throw new AppError('Invalid credit date.', 400);
    }
  }

  // 4. Resolve and validate Configurable Credit Reason
  let resolvedReasonLabel = String(reason || '').trim();
  let resolvedReasonRef = null;

  if (reasonId) {
    if (!mongoose.isValidObjectId(reasonId)) {
      throw new AppError('Invalid credit reason ID.', 400);
    }
    const reasonDoc = await CreditReason.findById(reasonId).lean();
    if (!reasonDoc) {
      throw new AppError('Selected credit reason was not found.', 404);
    }
    if (!reasonDoc.isActive) {
      throw new AppError(`Credit reason "${reasonDoc.label}" is currently inactive.`, 400);
    }
    resolvedReasonLabel = reasonDoc.label;
    resolvedReasonRef = reasonDoc._id;
  } else if (resolvedReasonLabel) {
    const matchedReason = await CreditReason.findOne({
      $or: [
        { label: resolvedReasonLabel },
        { code: resolvedReasonLabel.toUpperCase() },
      ],
    }).lean();
    if (matchedReason) {
      if (!matchedReason.isActive) {
        throw new AppError(`Credit reason "${matchedReason.label}" is currently inactive.`, 400);
      }
      resolvedReasonLabel = matchedReason.label;
      resolvedReasonRef = matchedReason._id;
    }
  }

  if (!resolvedReasonLabel) {
    throw new AppError('Credit reason is required.', 400);
  }

  // 5. Validate optional Supporting Document
  let cleanDoc = undefined;
  if (supportingDocument && typeof supportingDocument === 'object') {
    const fileSize = Number(supportingDocument.fileSize || 0);
    if (fileSize > MAX_DOCUMENT_BYTES) {
      throw new AppError('Supporting document exceeds maximum allowed size of 5 MB.', 400);
    }
    const fileName = String(supportingDocument.fileName || '').trim();
    const fileUrl = String(supportingDocument.fileUrl || '').trim();
    const dataUrl = String(supportingDocument.dataUrl || '').trim();
    if (fileName || fileUrl || dataUrl) {
      cleanDoc = {
        fileName,
        mimeType: String(supportingDocument.mimeType || '').trim(),
        fileSize: Math.max(0, fileSize),
        fileUrl,
        dataUrl,
      };
    }
  }

  // 6. Check idempotencyKey & referenceNumber pre-flight before opening DB transaction
  const cleanIdempotencyKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;
  if (cleanIdempotencyKey) {
    const existingByIdem = await CreditTransaction.findOne({ idempotencyKey: cleanIdempotencyKey }).lean();
    if (existingByIdem) {
      throw new AppError(
        `Duplicate transaction submission detected (Transaction ${existingByIdem.transactionId}).`,
        409
      );
    }
  }

  const existingByRef = await CreditTransaction.findOne({ referenceNumber: normalizedRef }).lean();
  if (existingByRef) {
    throw new AppError(
      `Credit reference number "${normalizedRef}" is already used by transaction ${existingByRef.transactionId}.`,
      409
    );
  }

  // 7. Execute inside ACID Database Transaction
  let outcome;
  try {
    const txRun = await runWithDatabaseTransaction(async (session, opts = {}) => {
      const walletFilter = targetWalletLookup
        ? { _id: targetWalletLookup }
        : { student: targetStudentId };

      const walletQuery = CreditWallet.findOne(walletFilter);
      if (session) walletQuery.session(session);
      const wallet = await walletQuery;

      if (!wallet) {
        throw new AppError(
          'No credit wallet found for this student. Please create a student credit wallet first.',
          404
        );
      }

      if (targetStudentId && String(wallet.student) !== String(targetStudentId)) {
        throw new AppError('Selected student does not match the specified credit wallet.', 400);
      }

      if (wallet.status !== 'Active') {
        throw new AppError(
          `Cannot add credit because wallet ${wallet.walletCode} is currently ${wallet.status}.`,
          400
        );
      }

      // Read-only verification that Student exists
      const customerQuery = Customer.findById(wallet.student).select('fullName email phone').lean();
      if (session) customerQuery.session(session);
      const studentDoc = await customerQuery;
      if (!studentDoc) {
        throw new AppError('Associated student record not found.', 404);
      }

      const balanceBeforeCents = toCents(wallet.availableCredit);
      const totalAddedBeforeCents = toCents(wallet.totalCreditAdded);
      const balanceAfterCents = balanceBeforeCents + amountCents;
      const totalAddedAfterCents = totalAddedBeforeCents + amountCents;

      const balanceBefore = fromCents(balanceBeforeCents);
      const balanceAfter = fromCents(balanceAfterCents);
      const totalAddedAfter = fromCents(totalAddedAfterCents);

      const newTxnId = await generateUniqueTransactionId(session);

      const txnPayload = {
        transactionId: newTxnId,
        wallet: wallet._id,
        walletCode: wallet.walletCode,
        student: wallet.student,
        transactionType: 'CREDIT_ADDED',
        creditDirection: 'CREDIT',
        creditAmount: cleanCreditAmount,
        creditAdded: cleanCreditAmount,
        creditUsed: 0,
        balanceBefore,
        balanceAfter,
        transactionDate: parsedCreditDate,
        referenceNumber: normalizedRef,
        originalReferenceNumber: normalizedRef,
        status: 'POSTED',
        ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
        reason: resolvedReasonLabel,
        reasonRef: resolvedReasonRef,
        description: String(description || '').trim(),
        ...(cleanDoc ? { supportingDocument: cleanDoc } : {}),
        createdBy: req.user._id,
      };

      const nextLastTxnDate =
        wallet.lastTransactionDate && wallet.lastTransactionDate > parsedCreditDate
          ? wallet.lastTransactionDate
          : parsedCreditDate;

      if (opts.isStandaloneFallback) {
        // Standalone non-replica-set fallback: update wallet with optimistic concurrency check first,
        // then create CreditTransaction (compensating wallet rollback if transaction write fails).
        const updatedWallet = await CreditWallet.findOneAndUpdate(
          {
            _id: wallet._id,
            availableCredit: wallet.availableCredit,
            totalCreditAdded: wallet.totalCreditAdded,
            status: 'Active',
          },
          {
            $set: {
              availableCredit: balanceAfter,
              totalCreditAdded: totalAddedAfter,
              lastTransactionDate: nextLastTxnDate,
              updatedBy: req.user._id,
            },
          },
          { new: true }
        );

        if (!updatedWallet) {
          throw new AppError('Concurrent wallet balance update detected. Please retry.', 409);
        }

        let createdTxn;
        try {
          createdTxn = await CreditTransaction.create(txnPayload);
        } catch (txnErr) {
          await CreditWallet.updateOne(
            { _id: wallet._id },
            {
              $set: {
                availableCredit: wallet.availableCredit,
                totalCreditAdded: wallet.totalCreditAdded,
                lastTransactionDate: wallet.lastTransactionDate,
                updatedBy: wallet.updatedBy,
              },
            }
          );
          throw txnErr;
        }
        return { wallet: updatedWallet, transaction: createdTxn };
      }

      // Replica-set ACID transaction path
      const [createdTxn] = await CreditTransaction.create([txnPayload], { session });

      const walletUpdateRes = await CreditWallet.updateOne(
        {
          _id: wallet._id,
          availableCredit: wallet.availableCredit,
          totalCreditAdded: wallet.totalCreditAdded,
          status: 'Active',
        },
        {
          $set: {
            availableCredit: balanceAfter,
            totalCreditAdded: totalAddedAfter,
            lastTransactionDate: nextLastTxnDate,
            updatedBy: req.user._id,
          },
        },
        { session }
      );

      if (walletUpdateRes.modifiedCount !== 1) {
        throw new AppError('Wallet balance changed concurrently. Transaction rolled back.', 409);
      }

      const updatedWallet = await CreditWallet.findById(wallet._id).session(session);
      return { wallet: updatedWallet, transaction: createdTxn };
    });

    outcome = txRun.result;
  } catch (err) {
    if (err && err.code === 11000) {
      const dupField = err.keyPattern ? Object.keys(err.keyPattern)[0] : 'referenceNumber';
      if (dupField === 'idempotencyKey') {
        throw new AppError('Duplicate transaction submission detected.', 409);
      }
      throw new AppError(
        `Credit reference number "${normalizedRef}" has already been used. Reference numbers must be unique.`,
        409
      );
    }
    throw err;
  }

  const [populatedWallet, populatedTxn] = await Promise.all([
    CreditWallet.findById(outcome.wallet._id)
      .populate('student', 'fullName firstName lastName email phone')
      .populate('createdBy', 'firstName lastName email')
      .populate('updatedBy', 'firstName lastName email')
      .lean(),
    CreditTransaction.findById(outcome.transaction._id)
      .populate('student', 'fullName firstName lastName email phone')
      .populate('wallet', 'walletCode availableCredit status')
      .populate('createdBy', 'firstName lastName email')
      .lean(),
  ]);

  sendResponse(res, 201, 'Credit added to student wallet successfully', {
    wallet: populatedWallet,
    transaction: populatedTxn,
  });
});

exports._helpers = {
  parsePositiveCreditCents,
  generateUniqueTransactionId,
  runWithDatabaseTransaction,
  buildStudentCodeMap,
  formatPersonName,
  escapeCsvCell,
  loadUnifiedHistory,
};
