const mongoose = require('mongoose');
const CreditWallet = require('../models/CreditWallet');
const { WALLET_STATUSES } = require('../models/CreditWallet');
const CreditWalletTransaction = require('../models/CreditWalletTransaction');
const CreditTransaction = require('../models/CreditTransaction');
const Customer = require('../models/Customer');
const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

function roundMoney(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

/**
 * Generates a unique human-readable Wallet ID (e.g. WLT-4821).
 */
async function generateUniqueWalletCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `WLT-${suffix}`;
    const exists = await CreditWallet.exists({ walletCode: candidate });
    if (!exists) return candidate;
  }
  return `WLT-${Date.now().toString().slice(-6)}`;
}

/**
 * Generates a unique Wallet Transaction Code (e.g. WTX-928371).
 */
async function generateUniqueTxnCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(100000 + Math.random() * 900000);
    const candidate = `WTX-${suffix}`;
    const exists = await CreditWalletTransaction.exists({ transactionCode: candidate });
    if (!exists) return candidate;
  }
  return `WTX-${Date.now().toString().slice(-8)}`;
}

/**
 * Read-only enrichment to look up StudentProfile.studentCode (if a student user matches by email)
 * without modifying Customer, User, or StudentProfile records.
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

  const users = await User.find({ email: { $in: emails } })
    .select('_id email')
    .lean();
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

function serializeWallet(walletDoc, codeByEmail = new Map()) {
  const obj = typeof walletDoc.toObject === 'function' ? walletDoc.toObject() : walletDoc;
  const studentObj = obj.student && typeof obj.student === 'object' ? obj.student : null;
  const studentEmail = studentObj?.email ? String(studentObj.email).trim().toLowerCase() : '';
  const studentCode = (studentEmail && codeByEmail.get(studentEmail)) || '';

  return {
    ...obj,
    studentId: studentObj?._id ? String(studentObj._id) : obj.student ? String(obj.student) : '',
    studentCode,
    studentName: studentObj?.fullName || `${studentObj?.firstName || ''} ${studentObj?.lastName || ''}`.trim() || 'Unknown Student',
    studentEmail: studentObj?.email || '',
    studentPhone: studentObj?.phone || '',
  };
}

function mergeWalletHistory(creditTransactions = [], legacyTransactions = []) {
  const normalizedNew = creditTransactions.map((t) => ({
    _id: t._id,
    transactionId: t.transactionId,
    transactionCode: t.transactionId,
    type: t.transactionType,
    transactionType: t.transactionType,
    amount: t.creditAmount,
    creditAmount: t.creditAmount,
    balanceBefore: t.balanceBefore,
    balanceAfter: t.balanceAfter,
    reference: t.referenceNumber,
    referenceNumber: t.referenceNumber,
    reason: t.reason,
    description: t.description || '',
    notes: t.description || '',
    supportingDocument: t.supportingDocument || null,
    transactionDate: t.transactionDate,
    createdAt: t.createdAt,
    performedBy: t.createdBy || null,
    sourceTable: 'credit_transactions',
  }));

  const normalizedLegacy = legacyTransactions.map((t) => ({
    _id: t._id,
    transactionId: t.transactionCode,
    transactionCode: t.transactionCode,
    type: t.type,
    transactionType: t.type,
    amount: t.amount,
    creditAmount: t.amount,
    balanceBefore: t.balanceBefore,
    balanceAfter: t.balanceAfter,
    reference: t.reference || '',
    referenceNumber: t.reference || '',
    reason: t.reference === 'INITIAL_WALLET_CREDIT' ? 'Opening Wallet Balance' : '',
    description: t.notes || '',
    notes: t.notes || '',
    supportingDocument: null,
    transactionDate: t.transactionDate,
    createdAt: t.createdAt,
    performedBy: t.performedBy || null,
    sourceTable: 'credit_wallet_transactions',
  }));

  return [...normalizedNew, ...normalizedLegacy].sort((a, b) => {
    const dtA = new Date(a.transactionDate || a.createdAt).getTime();
    const dtB = new Date(b.transactionDate || b.createdAt).getTime();
    if (dtB !== dtA) return dtB - dtA;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

/**
 * GET /api/v1/credit-wallets
 * Lists student credit wallets with search, status/balance filters, sorting, pagination, and live KPI summary.
 */
exports.getCreditWallets = catchAsync(async (req, res) => {
  const {
    search = '',
    status = 'all',
    balanceFilter = 'all',
    sortBy = 'createdAt',
    sortOrder = 'desc',
    page = 1,
    limit = 15,
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 15));
  const skip = (pageNum - 1) * limitNum;

  const query = {};

  if (status && status !== 'all') {
    if (!WALLET_STATUSES.includes(status)) {
      throw new AppError(`Invalid wallet status filter. Allowed: ${WALLET_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
  }

  if (balanceFilter === 'with_credit') {
    query.availableCredit = { $gt: 0 };
  } else if (balanceFilter === 'zero_balance') {
    query.availableCredit = 0;
  }

  const trimmedSearch = String(search || '').trim();
  if (trimmedSearch) {
    const escaped = trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');

    const matchingStudents = await Customer.find({
      $or: [
        { fullName: regex },
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { phone: regex },
      ],
    })
      .select('_id')
      .lean();

    const matchedStudentIds = matchingStudents.map((s) => s._id);
    const orConditions = [{ walletCode: regex }];

    if (matchedStudentIds.length > 0) {
      orConditions.push({ student: { $in: matchedStudentIds } });
    }
    if (mongoose.isValidObjectId(trimmedSearch)) {
      const objId = new mongoose.Types.ObjectId(trimmedSearch);
      orConditions.push({ _id: objId }, { student: objId });
    }

    query.$or = orConditions;
  }

  const allowedSortFields = new Set([
    'createdAt',
    'availableCredit',
    'totalCreditAdded',
    'totalCreditUsed',
    'lastTransactionDate',
    'walletCode',
    'status',
  ]);
  const safeSortField = allowedSortFields.has(sortBy) ? sortBy : 'createdAt';
  const safeSortDir = String(sortOrder).toLowerCase() === 'asc' ? 1 : -1;

  const [wallets, total, summaryAgg] = await Promise.all([
    CreditWallet.find(query)
      .populate('student', 'fullName firstName lastName email phone')
      .populate('createdBy', 'firstName lastName email')
      .populate('updatedBy', 'firstName lastName email')
      .sort({ [safeSortField]: safeSortDir, _id: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    CreditWallet.countDocuments(query),
    CreditWallet.aggregate([
      {
        $group: {
          _id: null,
          totalWallets: { $sum: 1 },
          activeWallets: { $sum: { $cond: [{ $eq: ['$status', 'Active'] }, 1, 0] } },
          frozenWallets: { $sum: { $cond: [{ $eq: ['$status', 'Frozen'] }, 1, 0] } },
          suspendedWallets: { $sum: { $cond: [{ $eq: ['$status', 'Suspended'] }, 1, 0] } },
          closedWallets: { $sum: { $cond: [{ $eq: ['$status', 'Closed'] }, 1, 0] } },
          walletsWithBalance: { $sum: { $cond: [{ $gt: ['$availableCredit', 0] }, 1, 0] } },
          totalAvailableCredit: { $sum: '$availableCredit' },
          totalCreditAdded: { $sum: '$totalCreditAdded' },
          totalCreditUsed: { $sum: '$totalCreditUsed' },
        },
      },
    ]),
  ]);

  const codeByEmail = await buildStudentCodeMap(wallets.map((w) => w.student));
  const serializedWallets = wallets.map((w) => serializeWallet(w, codeByEmail));

  const rawSummary = summaryAgg[0] || {};
  const summary = {
    totalWallets: rawSummary.totalWallets || 0,
    activeWallets: rawSummary.activeWallets || 0,
    frozenWallets: rawSummary.frozenWallets || 0,
    suspendedWallets: rawSummary.suspendedWallets || 0,
    closedWallets: rawSummary.closedWallets || 0,
    walletsWithBalance: rawSummary.walletsWithBalance || 0,
    totalAvailableCredit: roundMoney(rawSummary.totalAvailableCredit || 0),
    totalCreditAdded: roundMoney(rawSummary.totalCreditAdded || 0),
    totalCreditUsed: roundMoney(rawSummary.totalCreditUsed || 0),
  };

  sendResponse(
    res,
    200,
    'Credit wallets retrieved successfully',
    { wallets: serializedWallets, summary },
    {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    }
  );
});

/**
 * GET /api/v1/credit-wallets/eligible-students
 * Read-only lookup of existing Customer students who do NOT yet have a CreditWallet.
 */
exports.getEligibleStudents = catchAsync(async (req, res) => {
  const { search = '', limit = 50 } = req.query;
  const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

  const existingStudentIds = await CreditWallet.distinct('student');
  const query = {
    _id: { $nin: existingStudentIds },
  };

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [
      { fullName: regex },
      { firstName: regex },
      { lastName: regex },
      { email: regex },
      { phone: regex },
    ];
  }

  const students = await Customer.find(query)
    .select('fullName firstName lastName email phone')
    .sort({ fullName: 1 })
    .limit(limitNum)
    .lean();

  const codeByEmail = await buildStudentCodeMap(students);
  const enriched = students.map((s) => ({
    ...s,
    studentCode: (s.email && codeByEmail.get(String(s.email).toLowerCase())) || '',
  }));

  sendResponse(res, 200, 'Eligible students retrieved successfully', { students: enriched });
});

/**
 * GET /api/v1/credit-wallets/student/:studentId
 * Retrieves an individual student's credit wallet and transaction history by student ID.
 */
exports.getWalletByStudentId = catchAsync(async (req, res) => {
  const { studentId } = req.params;
  if (!mongoose.isValidObjectId(studentId)) {
    throw new AppError('Invalid student ID format.', 400);
  }

  const student = await Customer.findById(studentId)
    .select('fullName firstName lastName email phone')
    .lean();
  if (!student) {
    throw new AppError('Student record not found.', 404);
  }

  const wallet = await CreditWallet.findOne({ student: studentId })
    .populate('student', 'fullName firstName lastName email phone')
    .populate('createdBy', 'firstName lastName email')
    .populate('updatedBy', 'firstName lastName email')
    .lean();

  if (!wallet) {
    throw new AppError('No credit wallet found for this student.', 404);
  }

  const [creditTransactions, legacyTransactions, codeByEmail] = await Promise.all([
    CreditTransaction.find({ wallet: wallet._id })
      .populate('createdBy', 'firstName lastName email')
      .sort({ transactionDate: -1, createdAt: -1 })
      .limit(100)
      .lean(),
    CreditWalletTransaction.find({ wallet: wallet._id })
      .populate('performedBy', 'firstName lastName email')
      .sort({ transactionDate: -1, createdAt: -1 })
      .limit(100)
      .lean(),
    buildStudentCodeMap([wallet.student]),
  ]);

  const transactions = mergeWalletHistory(creditTransactions, legacyTransactions);

  sendResponse(res, 200, 'Student credit wallet retrieved successfully', {
    wallet: serializeWallet(wallet, codeByEmail),
    transactions,
  });
});

/**
 * GET /api/v1/credit-wallets/:id
 * Retrieves a single credit wallet (by Mongo _id or walletCode) and its transaction ledger.
 */
exports.getCreditWalletById = catchAsync(async (req, res) => {
  const { id } = req.params;

  let walletQuery;
  if (mongoose.isValidObjectId(id)) {
    walletQuery = { _id: id };
  } else {
    walletQuery = { walletCode: String(id).trim().toUpperCase() };
  }

  const wallet = await CreditWallet.findOne(walletQuery)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('createdBy', 'firstName lastName email')
    .populate('updatedBy', 'firstName lastName email')
    .lean();

  if (!wallet) {
    throw new AppError('Credit wallet not found.', 404);
  }

  const [creditTransactions, legacyTransactions, codeByEmail] = await Promise.all([
    CreditTransaction.find({ wallet: wallet._id })
      .populate('createdBy', 'firstName lastName email')
      .sort({ transactionDate: -1, createdAt: -1 })
      .limit(100)
      .lean(),
    CreditWalletTransaction.find({ wallet: wallet._id })
      .populate('performedBy', 'firstName lastName email')
      .sort({ transactionDate: -1, createdAt: -1 })
      .limit(100)
      .lean(),
    buildStudentCodeMap([wallet.student]),
  ]);

  const transactions = mergeWalletHistory(creditTransactions, legacyTransactions);

  sendResponse(res, 200, 'Credit wallet details retrieved successfully', {
    wallet: serializeWallet(wallet, codeByEmail),
    transactions,
  });
});

/**
 * POST /api/v1/credit-wallets
 * Creates a unique credit wallet for an existing student (one wallet per student enforced).
 */
exports.createCreditWallet = catchAsync(async (req, res) => {
  const targetStudentId = req.body.studentId || req.body.student;
  const { walletCode, initialCredit = 0, status = 'Active', notes = '', reference = '' } = req.body;

  if (!targetStudentId || !mongoose.isValidObjectId(targetStudentId)) {
    throw new AppError('A valid studentId is required.', 400);
  }

  const student = await Customer.findById(targetStudentId)
    .select('fullName firstName lastName email phone')
    .lean();
  if (!student) {
    throw new AppError('Selected student record does not exist.', 404);
  }

  // Enforce strict one-wallet-per-student invariant
  const existingForStudent = await CreditWallet.findOne({ student: targetStudentId }).lean();
  if (existingForStudent) {
    throw new AppError(
      `Student already has a credit wallet (${existingForStudent.walletCode}). Duplicate wallets are not permitted.`,
      409
    );
  }

  if (!WALLET_STATUSES.includes(status)) {
    throw new AppError(`Invalid wallet status. Allowed: ${WALLET_STATUSES.join(', ')}`, 400);
  }

  const numericInitial = Number(initialCredit);
  if (Number.isNaN(numericInitial) || numericInitial < 0) {
    throw new AppError('Initial credit must be a valid non-negative number.', 400);
  }
  const roundedInitial = roundMoney(numericInitial);

  let finalWalletCode = '';
  if (walletCode && String(walletCode).trim()) {
    finalWalletCode = String(walletCode).trim().toUpperCase();
    const codeExists = await CreditWallet.exists({ walletCode: finalWalletCode });
    if (codeExists) {
      throw new AppError(`Wallet ID "${finalWalletCode}" is already in use.`, 409);
    }
  } else {
    finalWalletCode = await generateUniqueWalletCode();
  }

  const now = new Date();
  let createdWallet;
  try {
    createdWallet = await CreditWallet.create({
      walletCode: finalWalletCode,
      student: targetStudentId,
      availableCredit: roundedInitial,
      totalCreditAdded: roundedInitial,
      totalCreditUsed: 0,
      lastTransactionDate: roundedInitial > 0 ? now : null,
      status,
      notes: String(notes || '').trim(),
      createdBy: req.user?._id || null,
      updatedBy: req.user?._id || null,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError('Duplicate wallet detected for this student or wallet ID.', 409);
    }
    throw err;
  }

  let initialTransaction = null;
  if (roundedInitial > 0) {
    const txnCode = await generateUniqueTxnCode();
    initialTransaction = await CreditWalletTransaction.create({
      transactionCode: txnCode,
      wallet: createdWallet._id,
      student: targetStudentId,
      type: 'CREDIT_ADDED',
      amount: roundedInitial,
      balanceBefore: 0,
      balanceAfter: roundedInitial,
      reference: String(reference || 'INITIAL_WALLET_CREDIT').trim(),
      notes: String(notes || 'Initial credit balance recorded on wallet creation.').trim(),
      transactionDate: now,
      performedBy: req.user?._id || null,
    });
  }

  const [populatedWallet, codeByEmail] = await Promise.all([
    CreditWallet.findById(createdWallet._id)
      .populate('student', 'fullName firstName lastName email phone')
      .populate('createdBy', 'firstName lastName email')
      .populate('updatedBy', 'firstName lastName email')
      .lean(),
    buildStudentCodeMap([student]),
  ]);

  sendResponse(res, 201, 'Student credit wallet created successfully', {
    wallet: serializeWallet(populatedWallet, codeByEmail),
    initialTransaction,
  });
});

/**
 * PATCH /api/v1/credit-wallets/:id/status
 * Updates wallet operational status (Active, Frozen, Suspended, Closed) and optional notes.
 */
exports.updateWalletStatus = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { status, notes } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid wallet ID.', 400);
  }

  if (!status || !WALLET_STATUSES.includes(status)) {
    throw new AppError(`Invalid status. Allowed: ${WALLET_STATUSES.join(', ')}`, 400);
  }

  const wallet = await CreditWallet.findById(id);
  if (!wallet) {
    throw new AppError('Credit wallet not found.', 404);
  }

  wallet.status = status;
  if (notes !== undefined) {
    wallet.notes = String(notes || '').trim();
  }
  wallet.updatedBy = req.user?._id || wallet.updatedBy;

  await wallet.save();

  const populated = await CreditWallet.findById(wallet._id)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('createdBy', 'firstName lastName email')
    .populate('updatedBy', 'firstName lastName email')
    .lean();

  const codeByEmail = await buildStudentCodeMap([populated?.student]);

  sendResponse(res, 200, 'Wallet status updated successfully', {
    wallet: serializeWallet(populated, codeByEmail),
  });
});
