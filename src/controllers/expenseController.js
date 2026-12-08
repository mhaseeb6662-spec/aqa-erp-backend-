const mongoose = require('mongoose');
const Expense = require('../models/Expense');
const { EXPENSE_STATUSES, EXPENSE_PAYMENT_METHODS } = require('../models/Expense');
const ExpenseCategory = require('../models/ExpenseCategory');
const { CATEGORY_STATUSES } = require('../models/ExpenseCategory');
const ExpenseAuditLog = require('../models/ExpenseAuditLog');
const Branch = require('../models/Branch');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

function parsePositiveAmount(rawAmount) {
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    throw new AppError('Expense amount is required.', 400);
  }
  const num = Number(rawAmount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new AppError('Expense amount must be strictly greater than zero.', 400);
  }
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw new AppError('Expense amount cannot have more than 2 decimal places.', 400);
  }
  return rounded / 100;
}

async function generateUniqueExpenseId() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `EXP-${suffix}`;
    const exists = await Expense.exists({ expenseId: candidate });
    if (!exists) return candidate;
  }
  return `EXP-${Date.now().toString().slice(-6)}`;
}

function sanitizeSupportingDocument(supportingDocument) {
  if (!supportingDocument || typeof supportingDocument !== 'object') return undefined;
  const fileSize = Number(supportingDocument.fileSize || 0);
  if (fileSize > MAX_DOCUMENT_BYTES) {
    throw new AppError('Supporting document exceeds maximum allowed size of 5 MB.', 400);
  }
  const fileName = String(supportingDocument.fileName || '').trim();
  const fileUrl = String(supportingDocument.fileUrl || '').trim();
  const dataUrl = String(supportingDocument.dataUrl || '').trim();
  if (!fileName && !fileUrl && !dataUrl) return undefined;
  return {
    fileName,
    mimeType: String(supportingDocument.mimeType || '').trim(),
    fileSize: Math.max(0, fileSize),
    fileUrl,
    dataUrl,
  };
}

async function generateUniqueCategoryId() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `CAT-${suffix}`;
    const exists = await ExpenseCategory.exists({ categoryId: candidate });
    if (!exists) return candidate;
  }
  return `CAT-${Date.now().toString().slice(-6)}`;
}

async function resolveActiveExpenseCategory(categoryRef, categoryLabel) {
  if (categoryRef) {
    if (!mongoose.isValidObjectId(categoryRef)) {
      throw new AppError('Invalid expense category ID.', 400);
    }
    const catDoc = await ExpenseCategory.findById(categoryRef).lean();
    if (!catDoc) {
      throw new AppError('Expense category not found.', 404);
    }
    if (!catDoc.isActive || catDoc.status === 'Inactive') {
      throw new AppError(`Expense category "${catDoc.label}" is currently Inactive.`, 400);
    }
    return { categoryLabel: catDoc.label, categoryRef: catDoc._id };
  }

  const trimmedLabel = String(categoryLabel || '').trim();
  if (!trimmedLabel) {
    throw new AppError('Expense category is required.', 400);
  }

  const escapedLabel = trimmedLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matched = await ExpenseCategory.findOne({
    $or: [
      { normalizedLabel: trimmedLabel.toLowerCase() },
      { label: new RegExp(`^${escapedLabel}$`, 'i') },
    ],
  }).lean();

  if (!matched) {
    throw new AppError(
      `Invalid expense category "${trimmedLabel}". Please select or create a valid category first.`,
      400
    );
  }
  if (!matched.isActive || matched.status === 'Inactive') {
    throw new AppError(`Expense category "${matched.label}" is currently Inactive.`, 400);
  }
  return { categoryLabel: matched.label, categoryRef: matched._id };
}

/**
 * GET /api/v1/expenses/categories
 * Lists expense categories with search, status filter, creator details, and linked expense counts.
 */
exports.getExpenseCategories = catchAsync(async (req, res) => {
  const { includeInactive = 'false', status = 'all', search = '' } = req.query;
  const query = {};

  if (status && status !== 'all') {
    if (!CATEGORY_STATUSES.includes(status)) {
      throw new AppError(`Invalid category status filter. Allowed: ${CATEGORY_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
    query.isActive = status === 'Active';
  } else if (includeInactive !== 'true') {
    query.isActive = true;
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [{ categoryId: regex }, { label: regex }, { code: regex }, { description: regex }];
  }

  const [categories, countAgg] = await Promise.all([
    ExpenseCategory.find(query)
      .populate('createdBy', 'fullName firstName lastName email')
      .populate('updatedBy', 'fullName firstName lastName email')
      .sort({ label: 1 })
      .lean(),
    Expense.aggregate([
      {
        $group: {
          _id: '$categoryRef',
          label: { $first: '$category' },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const countByRef = new Map();
  for (const row of countAgg) {
    if (row?._id) countByRef.set(String(row._id), row.count);
  }

  const enriched = categories.map((c) => ({
    ...c,
    status: c.status || (c.isActive ? 'Active' : 'Inactive'),
    expenseCount: countByRef.get(String(c._id)) || 0,
  }));

  sendResponse(res, 200, 'Expense categories retrieved successfully', { categories: enriched });
});

/**
 * POST /api/v1/expenses/categories
 * Creates a new expense category with duplicate name and code prevention.
 */
exports.createExpenseCategory = catchAsync(async (req, res) => {
  const { label, code, description = '', status = 'Active' } = req.body;
  const trimmedLabel = String(label || '').trim();
  if (!trimmedLabel) throw new AppError('Category name is required.', 400);

  if (!CATEGORY_STATUSES.includes(status)) {
    throw new AppError(`Invalid category status. Allowed: ${CATEGORY_STATUSES.join(', ')}`, 400);
  }

  const normalizedLabel = trimmedLabel.toLowerCase();
  const escapedLabel = trimmedLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (
    await ExpenseCategory.exists({
      $or: [{ normalizedLabel }, { label: new RegExp(`^${escapedLabel}$`, 'i') }],
    })
  ) {
    throw new AppError(`Category "${trimmedLabel}" already exists.`, 409);
  }

  const normalizedCode = (
    code
      ? String(code).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')
      : trimmedLabel.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  ).replace(/^_+|_+$/g, '');

  if (!normalizedCode) throw new AppError('Valid category code is required.', 400);
  if (await ExpenseCategory.exists({ code: normalizedCode })) {
    throw new AppError(`Category code "${normalizedCode}" already exists.`, 409);
  }

  const categoryId = await generateUniqueCategoryId();
  let category;
  try {
    category = await ExpenseCategory.create({
      categoryId,
      code: normalizedCode,
      label: trimmedLabel,
      normalizedLabel,
      description: String(description || '').trim(),
      status,
      isActive: status === 'Active',
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError(`Duplicate expense category "${trimmedLabel}".`, 409);
    }
    throw err;
  }

  const populated = await ExpenseCategory.findById(category._id)
    .populate('createdBy', 'fullName firstName lastName email')
    .populate('updatedBy', 'fullName firstName lastName email')
    .lean();

  sendResponse(res, 201, 'Expense category created successfully', { category: populated });
});

/**
 * PUT / PATCH /api/v1/expenses/categories/:categoryId
 * Edits category name, description, or Active/Inactive status while preventing duplicate names.
 */
exports.updateExpenseCategory = catchAsync(async (req, res) => {
  const { categoryId } = req.params;
  const lookup = mongoose.isValidObjectId(categoryId)
    ? { _id: categoryId }
    : { categoryId: String(categoryId).trim().toUpperCase() };

  const category = await ExpenseCategory.findOne(lookup);
  if (!category) {
    throw new AppError('Expense category not found.', 404);
  }

  const { label, description, status, isActive } = req.body;

  if (label !== undefined) {
    const trimmed = String(label || '').trim();
    if (!trimmed) throw new AppError('Category name cannot be empty.', 400);
    const normalizedLabel = trimmed.toLowerCase();
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const dup = await ExpenseCategory.exists({
      $or: [{ normalizedLabel }, { label: new RegExp(`^${escaped}$`, 'i') }],
      _id: { $ne: category._id },
    });
    if (dup) {
      throw new AppError(`Category "${trimmed}" already exists.`, 409);
    }
    category.label = trimmed;
    category.normalizedLabel = normalizedLabel;
  }

  if (description !== undefined) {
    category.description = String(description || '').trim();
  }

  if (status !== undefined) {
    if (!CATEGORY_STATUSES.includes(status)) {
      throw new AppError(`Invalid category status. Allowed: ${CATEGORY_STATUSES.join(', ')}`, 400);
    }
    category.status = status;
    category.isActive = status === 'Active';
  } else if (isActive !== undefined) {
    category.isActive = Boolean(isActive);
    category.status = category.isActive ? 'Active' : 'Inactive';
  }

  category.updatedBy = req.user._id;
  await category.save();

  const populated = await ExpenseCategory.findById(category._id)
    .populate('createdBy', 'fullName firstName lastName email')
    .populate('updatedBy', 'fullName firstName lastName email')
    .lean();

  sendResponse(res, 200, 'Expense category updated successfully', { category: populated });
});

/**
 * GET /api/v1/expenses/history
 * Complete traceable Expense History with search by Expense ID/Reference, filters by Category,
 * Date Range, Branch, Status, and Amount Range, plus complete immutable audit timeline.
 */
exports.getExpenseHistory = catchAsync(async (req, res) => {
  const {
    search = '',
    expenseId = '',
    expenseReference = '',
    category = 'all',
    categoryRef = '',
    branchId = '',
    status = 'all',
    dateFrom = '',
    dateTo = '',
    minAmount,
    maxAmount,
    page = 1,
    limit = 15,
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 15));
  const skip = (pageNum - 1) * limitNum;

  const query = {};

  if (expenseId && String(expenseId).trim()) {
    const escaped = String(expenseId).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.expenseId = new RegExp(escaped, 'i');
  }
  if (expenseReference && String(expenseReference).trim()) {
    const escaped = String(expenseReference).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.expenseReference = new RegExp(escaped, 'i');
  }
  if (categoryRef) {
    if (!mongoose.isValidObjectId(categoryRef)) throw new AppError('Invalid categoryRef filter.', 400);
    query.categoryRef = categoryRef;
  } else if (category && category !== 'all') {
    query.category = category;
  }
  if (branchId) {
    if (!mongoose.isValidObjectId(branchId)) throw new AppError('Invalid branchId filter.', 400);
    query.branch = branchId;
  }
  if (status && status !== 'all') {
    if (!EXPENSE_STATUSES.includes(status)) {
      throw new AppError(`Invalid status filter. Allowed: ${EXPENSE_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
  }
  if (dateFrom || dateTo) {
    query.expenseDate = {};
    if (dateFrom) {
      const df = new Date(dateFrom);
      if (Number.isNaN(df.getTime())) throw new AppError('Invalid dateFrom filter.', 400);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom).trim())) df.setUTCHours(0, 0, 0, 0);
      query.expenseDate.$gte = df;
    }
    if (dateTo) {
      const dt = new Date(dateTo);
      if (Number.isNaN(dt.getTime())) throw new AppError('Invalid dateTo filter.', 400);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateTo).trim())) dt.setUTCHours(23, 59, 59, 999);
      else dt.setHours(23, 59, 59, 999);
      query.expenseDate.$lte = dt;
    }
  }
  if (minAmount !== undefined && minAmount !== '') {
    const min = Number(minAmount);
    if (!Number.isFinite(min)) throw new AppError('Invalid minAmount filter.', 400);
    query.amount = { ...(query.amount || {}), $gte: min };
  }
  if (maxAmount !== undefined && maxAmount !== '') {
    const max = Number(maxAmount);
    if (!Number.isFinite(max)) throw new AppError('Invalid maxAmount filter.', 400);
    query.amount = { ...(query.amount || {}), $lte: max };
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [
      { expenseId: regex },
      { expenseReference: regex },
      { title: regex },
      { category: regex },
      { description: regex },
    ];
  }

  const [expenses, total] = await Promise.all([
    Expense.find(query)
      .populate('branch', 'name code city')
      .populate('categoryRef', 'categoryId label status')
      .populate('recordedBy', 'fullName firstName lastName email')
      .populate('updatedBy', 'fullName firstName lastName email')
      .populate('voidedBy', 'fullName firstName lastName email')
      .sort({ updatedAt: -1, expenseDate: -1, _id: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    Expense.countDocuments(query),
  ]);

  const expenseObjectIds = expenses.map((e) => e._id);
  const matchingLogs =
    expenseObjectIds.length > 0
      ? await ExpenseAuditLog.find({ expense: { $in: expenseObjectIds } })
          .populate('performedBy', 'fullName firstName lastName email')
          .sort({ performedAt: -1, createdAt: -1 })
          .lean()
      : [];

  const logsByExpenseId = new Map();
  for (const log of matchingLogs) {
    const key = String(log.expense);
    const list = logsByExpenseId.get(key) || [];
    list.push(log);
    logsByExpenseId.set(key, list);
  }

  const historyRows = expenses.map((e) => {
    const trail = logsByExpenseId.get(String(e._id)) || [];
    return {
      ...e,
      lastUpdatedDate: e.updatedAt || e.createdAt,
      changeCount: trail.length,
      auditTrail: trail,
    };
  });

  // Also return recent immutable audit log timeline across all expenses (including any DELETED snapshots)
  const auditTimelineQuery = {};
  if (expenseId && String(expenseId).trim()) {
    const escaped = String(expenseId).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    auditTimelineQuery.expenseId = new RegExp(escaped, 'i');
  }
  const recentAuditTimeline = await ExpenseAuditLog.find(auditTimelineQuery)
    .populate('performedBy', 'fullName firstName lastName email')
    .sort({ performedAt: -1, createdAt: -1 })
    .limit(50)
    .lean();

  sendResponse(
    res,
    200,
    'Expense history retrieved successfully',
    { expenses: historyRows, auditTimeline: recentAuditTimeline },
    {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    }
  );
});

/**
 * GET /api/v1/expenses
 * Lists expenses with search, filters, sorting, pagination, and live KPI summary.
 */
exports.getExpenses = catchAsync(async (req, res) => {
  const {
    search = '',
    status = 'all',
    category = 'all',
    branchId = '',
    paymentMethod = 'all',
    dateFrom = '',
    dateTo = '',
    minAmount,
    maxAmount,
    sortBy = 'expenseDate',
    sortOrder = 'desc',
    page = 1,
    limit = 15,
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 15));
  const skip = (pageNum - 1) * limitNum;

  const query = {};

  if (status && status !== 'all') {
    if (!EXPENSE_STATUSES.includes(status)) {
      throw new AppError(`Invalid expense status filter. Allowed: ${EXPENSE_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
  }

  if (category && category !== 'all') {
    query.category = category;
  }

  if (branchId) {
    if (!mongoose.isValidObjectId(branchId)) throw new AppError('Invalid branchId filter.', 400);
    query.branch = branchId;
  }

  if (paymentMethod && paymentMethod !== 'all') {
    query.paymentMethod = paymentMethod;
  }

  if (dateFrom || dateTo) {
    query.expenseDate = {};
    if (dateFrom) {
      const df = new Date(dateFrom);
      if (Number.isNaN(df.getTime())) throw new AppError('Invalid dateFrom filter.', 400);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom).trim())) df.setUTCHours(0, 0, 0, 0);
      query.expenseDate.$gte = df;
    }
    if (dateTo) {
      const dt = new Date(dateTo);
      if (Number.isNaN(dt.getTime())) throw new AppError('Invalid dateTo filter.', 400);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateTo).trim())) dt.setUTCHours(23, 59, 59, 999);
      else dt.setHours(23, 59, 59, 999);
      query.expenseDate.$lte = dt;
    }
  }

  if (minAmount !== undefined && minAmount !== '') {
    const min = Number(minAmount);
    if (!Number.isFinite(min)) throw new AppError('Invalid minAmount filter.', 400);
    query.amount = { ...(query.amount || {}), $gte: min };
  }
  if (maxAmount !== undefined && maxAmount !== '') {
    const max = Number(maxAmount);
    if (!Number.isFinite(max)) throw new AppError('Invalid maxAmount filter.', 400);
    query.amount = { ...(query.amount || {}), $lte: max };
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [
      { expenseId: regex },
      { expenseReference: regex },
      { title: regex },
      { category: regex },
      { description: regex },
    ];
  }

  const allowedSort = new Set(['expenseDate', 'amount', 'createdAt', 'expenseId', 'title', 'status']);
  const safeSortField = allowedSort.has(sortBy) ? sortBy : 'expenseDate';
  const safeSortDir = String(sortOrder).toLowerCase() === 'asc' ? 1 : -1;

  const [expenses, total, summaryAgg] = await Promise.all([
    Expense.find(query)
      .populate('branch', 'name code city')
      .populate('recordedBy', 'fullName firstName lastName email')
      .populate('updatedBy', 'fullName firstName lastName email')
      .populate('voidedBy', 'fullName firstName lastName email')
      .sort({ [safeSortField]: safeSortDir, _id: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    Expense.countDocuments(query),
    Expense.aggregate([
      {
        $group: {
          _id: null,
          totalExpenses: { $sum: 1 },
          recordedCount: { $sum: { $cond: [{ $eq: ['$status', 'Recorded'] }, 1, 0] } },
          paidCount: { $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, 1, 0] } },
          voidCount: { $sum: { $cond: [{ $eq: ['$status', 'Void'] }, 1, 0] } },
          activeTotalAmount: {
            $sum: { $cond: [{ $ne: ['$status', 'Void'] }, '$amount', 0] },
          },
          paidTotalAmount: {
            $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, '$amount', 0] },
          },
        },
      },
    ]),
  ]);

  const rawSum = summaryAgg[0] || {};
  const summary = {
    totalExpenses: rawSum.totalExpenses || 0,
    recordedCount: rawSum.recordedCount || 0,
    paidCount: rawSum.paidCount || 0,
    voidCount: rawSum.voidCount || 0,
    activeTotalAmount: Math.round((rawSum.activeTotalAmount || 0) * 100) / 100,
    paidTotalAmount: Math.round((rawSum.paidTotalAmount || 0) * 100) / 100,
  };

  sendResponse(
    res,
    200,
    'Expenses retrieved successfully',
    { expenses, summary },
    {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    }
  );
});

/**
 * GET /api/v1/expenses/:id
 * Returns full expense details and its immutable audit history.
 */
exports.getExpenseById = catchAsync(async (req, res) => {
  const { id } = req.params;
  const query = mongoose.isValidObjectId(id)
    ? { _id: id }
    : { expenseId: String(id).trim().toUpperCase() };

  const expense = await Expense.findOne(query)
    .populate('branch', 'name code city')
    .populate('categoryRef', 'code label')
    .populate('recordedBy', 'fullName firstName lastName email')
    .populate('updatedBy', 'fullName firstName lastName email')
    .populate('voidedBy', 'fullName firstName lastName email')
    .lean();

  if (!expense) {
    throw new AppError('Expense record not found.', 404);
  }

  const auditLogs = await ExpenseAuditLog.find({ expense: expense._id })
    .populate('performedBy', 'fullName firstName lastName email')
    .sort({ performedAt: -1, createdAt: -1 })
    .lean();

  sendResponse(res, 200, 'Expense details retrieved successfully', { expense, auditLogs });
});

/**
 * POST /api/v1/expenses
 * Records a new independent business expense and writes a CREATED audit log.
 */
exports.createExpense = catchAsync(async (req, res) => {
  const {
    title,
    expenseReference,
    category,
    categoryRef,
    expenseDate,
    amount,
    paymentMethod = '',
    branchId,
    description = '',
    supportingDocument = null,
    status = 'Recorded',
  } = req.body;

  const trimmedTitle = String(title || '').trim();
  if (!trimmedTitle) {
    throw new AppError('Expense title is required.', 400);
  }

  const validAmount = parsePositiveAmount(amount);

  if (status && !['Recorded', 'Paid'].includes(status)) {
    throw new AppError('New expense status must be Recorded or Paid.', 400);
  }

  if (paymentMethod && !EXPENSE_PAYMENT_METHODS.includes(paymentMethod)) {
    throw new AppError(`Invalid payment method "${paymentMethod}".`, 400);
  }

  const { categoryLabel: resolvedCategoryLabel, categoryRef: resolvedCategoryRef } =
    await resolveActiveExpenseCategory(categoryRef, category);

  let parsedDate = new Date();
  if (expenseDate !== undefined && expenseDate !== null && expenseDate !== '') {
    parsedDate = new Date(expenseDate);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new AppError('Invalid expense date.', 400);
    }
  }

  let validBranchId = null;
  if (branchId) {
    if (!mongoose.isValidObjectId(branchId)) {
      throw new AppError('Invalid branch ID.', 400);
    }
    const branchExists = await Branch.exists({ _id: branchId });
    if (!branchExists) throw new AppError('Selected branch was not found.', 404);
    validBranchId = branchId;
  }

  const normalizedRef = expenseReference ? String(expenseReference).trim().toUpperCase() : undefined;
  if (normalizedRef) {
    const dup = await Expense.exists({ expenseReference: normalizedRef });
    if (dup) {
      throw new AppError(`Expense reference "${normalizedRef}" is already in use.`, 409);
    }
  }

  const cleanDoc = sanitizeSupportingDocument(supportingDocument);
  const expenseId = await generateUniqueExpenseId();

  let created;
  try {
    created = await Expense.create({
      expenseId,
      ...(normalizedRef ? { expenseReference: normalizedRef } : {}),
      title: trimmedTitle,
      category: resolvedCategoryLabel,
      categoryRef: resolvedCategoryRef,
      expenseDate: parsedDate,
      amount: validAmount,
      paymentMethod,
      branch: validBranchId,
      description: String(description || '').trim(),
      ...(cleanDoc ? { supportingDocument: cleanDoc } : {}),
      status: status || 'Recorded',
      recordedBy: req.user._id,
      updatedBy: req.user._id,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError(`Duplicate expense reference "${normalizedRef || expenseId}".`, 409);
    }
    throw err;
  }

  await ExpenseAuditLog.create({
    expense: created._id,
    expenseId: created.expenseId,
    action: 'CREATED',
    changes: {
      title: created.title,
      category: created.category,
      amount: created.amount,
      status: created.status,
      expenseReference: created.expenseReference || '',
    },
    performedBy: req.user._id,
  });

  const populated = await Expense.findById(created._id)
    .populate('branch', 'name code city')
    .populate('recordedBy', 'fullName firstName lastName email')
    .lean();

  sendResponse(res, 201, 'Expense recorded successfully', { expense: populated });
});

/**
 * PUT / PATCH /api/v1/expenses/:id
 * Edits an active expense record and logs changes to ExpenseAuditLog.
 */
exports.updateExpense = catchAsync(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(id);
  if (!expense) {
    throw new AppError('Expense record not found.', 404);
  }
  if (expense.status === 'Void' || expense.isVoided) {
    throw new AppError('Voided expenses cannot be edited.', 400);
  }

  const beforeSnapshot = {
    title: expense.title,
    expenseReference: expense.expenseReference || '',
    category: expense.category,
    expenseDate: expense.expenseDate,
    amount: expense.amount,
    paymentMethod: expense.paymentMethod,
    branch: expense.branch ? String(expense.branch) : null,
    description: expense.description,
    status: expense.status,
  };

  const {
    title,
    expenseReference,
    category,
    categoryRef,
    expenseDate,
    amount,
    paymentMethod,
    branchId,
    description,
    supportingDocument,
    status,
  } = req.body;

  if (title !== undefined) {
    const t = String(title).trim();
    if (!t) throw new AppError('Expense title cannot be empty.', 400);
    expense.title = t;
  }

  if (amount !== undefined) {
    expense.amount = parsePositiveAmount(amount);
  }

  if (expenseDate !== undefined) {
    const dt = new Date(expenseDate);
    if (Number.isNaN(dt.getTime())) throw new AppError('Invalid expense date.', 400);
    expense.expenseDate = dt;
  }

  if (paymentMethod !== undefined) {
    if (!EXPENSE_PAYMENT_METHODS.includes(paymentMethod)) {
      throw new AppError(`Invalid payment method "${paymentMethod}".`, 400);
    }
    expense.paymentMethod = paymentMethod;
  }

  if (status !== undefined) {
    if (!['Recorded', 'Paid'].includes(status)) {
      throw new AppError('Updated expense status must be Recorded or Paid (use /void to void).', 400);
    }
    expense.status = status;
  }

  if (categoryRef || category !== undefined) {
    const resolved = await resolveActiveExpenseCategory(categoryRef, category);
    expense.category = resolved.categoryLabel;
    expense.categoryRef = resolved.categoryRef;
  }

  if (branchId !== undefined) {
    if (!branchId) {
      expense.branch = null;
    } else {
      if (!mongoose.isValidObjectId(branchId)) throw new AppError('Invalid branch ID.', 400);
      if (!(await Branch.exists({ _id: branchId }))) {
        throw new AppError('Selected branch not found.', 404);
      }
      expense.branch = branchId;
    }
  }

  if (expenseReference !== undefined) {
    const normalized = String(expenseReference || '').trim().toUpperCase();
    if (normalized) {
      const dup = await Expense.exists({ expenseReference: normalized, _id: { $ne: expense._id } });
      if (dup) {
        throw new AppError(`Expense reference "${normalized}" is already used by another expense.`, 409);
      }
      expense.expenseReference = normalized;
    } else {
      expense.expenseReference = undefined;
    }
  }

  if (description !== undefined) {
    expense.description = String(description || '').trim();
  }

  if (supportingDocument !== undefined) {
    if (supportingDocument === null) {
      expense.supportingDocument = { fileName: '', mimeType: '', fileSize: 0, fileUrl: '', dataUrl: '' };
    } else {
      const cleanDoc = sanitizeSupportingDocument(supportingDocument);
      if (cleanDoc) expense.supportingDocument = cleanDoc;
    }
  }

  expense.updatedBy = req.user._id;
  await expense.save();

  const auditEntries = [];

  if (beforeSnapshot.category !== expense.category) {
    auditEntries.push({
      expense: expense._id,
      expenseId: expense.expenseId,
      action: 'CATEGORY_CHANGED',
      reason: `Category changed from "${beforeSnapshot.category}" to "${expense.category}"`,
      changes: {
        fromCategory: beforeSnapshot.category,
        toCategory: expense.category,
      },
      performedBy: req.user._id,
    });
  }

  if (beforeSnapshot.amount !== expense.amount) {
    auditEntries.push({
      expense: expense._id,
      expenseId: expense.expenseId,
      action: 'AMOUNT_CHANGED',
      reason: `Amount changed from ${beforeSnapshot.amount} AED to ${expense.amount} AED`,
      changes: {
        fromAmount: beforeSnapshot.amount,
        toAmount: expense.amount,
      },
      performedBy: req.user._id,
    });
  }

  auditEntries.push({
    expense: expense._id,
    expenseId: expense.expenseId,
    action: 'UPDATED',
    changes: {
      before: beforeSnapshot,
      after: {
        title: expense.title,
        expenseReference: expense.expenseReference || '',
        category: expense.category,
        expenseDate: expense.expenseDate,
        amount: expense.amount,
        paymentMethod: expense.paymentMethod,
        branch: expense.branch ? String(expense.branch) : null,
        description: expense.description,
        status: expense.status,
      },
    },
    performedBy: req.user._id,
  });

  await ExpenseAuditLog.insertMany(auditEntries);

  const populated = await Expense.findById(expense._id)
    .populate('branch', 'name code city')
    .populate('recordedBy', 'fullName firstName lastName email')
    .populate('updatedBy', 'fullName firstName lastName email')
    .lean();

  sendResponse(res, 200, 'Expense updated successfully', { expense: populated });
});

/**
 * POST /api/v1/expenses/:id/void
 * Marks an expense as Void while preserving full audit history.
 */
exports.voidExpense = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { reason = 'Authorized expense void' } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(id);
  if (!expense) {
    throw new AppError('Expense record not found.', 404);
  }
  if (expense.status === 'Void' || expense.isVoided) {
    throw new AppError(`Expense ${expense.expenseId} is already voided.`, 409);
  }

  const voidReason = String(reason || '').trim();
  if (!voidReason) {
    throw new AppError('Void reason is required.', 400);
  }

  const prevStatus = expense.status;
  expense.status = 'Void';
  expense.isVoided = true;
  expense.voidReason = voidReason;
  expense.voidedAt = new Date();
  expense.voidedBy = req.user._id;
  expense.updatedBy = req.user._id;
  await expense.save();

  await ExpenseAuditLog.create({
    expense: expense._id,
    expenseId: expense.expenseId,
    action: 'VOIDED',
    reason: voidReason,
    changes: { previousStatus: prevStatus, newStatus: 'Void', amount: expense.amount },
    performedBy: req.user._id,
  });

  const populated = await Expense.findById(expense._id)
    .populate('branch', 'name code city')
    .populate('recordedBy', 'fullName firstName lastName email')
    .populate('voidedBy', 'fullName firstName lastName email')
    .lean();

  sendResponse(res, 200, 'Expense voided successfully', { expense: populated });
});

/**
 * DELETE /api/v1/expenses/:id
 * Deletes an expense permanently when authorized (or voids if not permanent),
 * preserving an immutable ExpenseAuditLog snapshot.
 */
exports.deleteExpense = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { reason = 'Authorized expense deletion' } = req.body || {};

  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(id).lean();
  if (!expense) {
    throw new AppError('Expense record not found.', 404);
  }

  await ExpenseAuditLog.create({
    expense: expense._id,
    expenseId: expense.expenseId,
    action: 'DELETED',
    reason: String(reason || 'Authorized expense deletion').trim(),
    changes: {
      deletedSnapshot: {
        expenseId: expense.expenseId,
        expenseReference: expense.expenseReference || '',
        title: expense.title,
        category: expense.category,
        amount: expense.amount,
        status: expense.status,
      },
    },
    performedBy: req.user._id,
  });

  await Expense.deleteOne({ _id: expense._id });

  sendResponse(res, 200, 'Expense deleted and audit snapshot recorded', {
    deletedExpenseId: expense.expenseId,
  });
});
