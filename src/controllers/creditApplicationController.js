const mongoose = require('mongoose');
const CreditWallet = require('../models/CreditWallet');
const CreditTransaction = require('../models/CreditTransaction');
const { toCents, fromCents } = require('../models/CreditTransaction');
const CreditApplication = require('../models/CreditApplication');
const Customer = require('../models/Customer');
const User = require('../models/User');
const Invoice = require('../models/Invoice');
const { _helpers } = require('./creditTransactionController');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const {
  parsePositiveCreditCents,
  generateUniqueTransactionId,
  runWithDatabaseTransaction,
  buildStudentCodeMap,
  loadUnifiedHistory,
} = _helpers;

async function generateUniqueApplicationId(session = null) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(100000 + Math.random() * 900000);
    const candidate = `APP-${suffix}`;
    const q = CreditApplication.exists({ applicationId: candidate });
    if (session) q.session(session);
    const exists = await q;
    if (!exists) return candidate;
  }
  return `APP-${Date.now().toString().slice(-8)}`;
}

/**
 * Resolves all User/Customer IDs belonging to the same student (read-only lookup by email)
 * because Invoice.student/customer may hold either Customer._id or User._id.
 */
async function resolveStudentOwnerIds(customerDoc) {
  const ids = [String(customerDoc._id)];
  const email = customerDoc?.email ? String(customerDoc.email).trim().toLowerCase() : '';
  if (email) {
    const matchingUser = await User.findOne({ email }).select('_id').lean();
    if (matchingUser?._id) {
      ids.push(String(matchingUser._id));
    }
  }
  return Array.from(new Set(ids)).map((id) => new mongoose.Types.ObjectId(id));
}

function invoiceBelongsToStudent(invoiceDoc, ownerObjectIds) {
  const ownerSet = new Set(ownerObjectIds.map((id) => String(id)));
  const invStudent = invoiceDoc.student ? String(invoiceDoc.student) : '';
  const invCustomer = invoiceDoc.customer ? String(invoiceDoc.customer) : '';
  return (invStudent && ownerSet.has(invStudent)) || (invCustomer && ownerSet.has(invCustomer));
}

/**
 * GET /api/v1/credit-wallets/applications/student/:studentId/context
 * Read-only lookup of a student's credit wallet, recent wallet transactions,
 * and eligible outstanding invoices with remaining credit-eligible amounts.
 */
exports.getStudentCreditContext = catchAsync(async (req, res) => {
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

  const [wallet, codeByEmail, ownerIds] = await Promise.all([
    CreditWallet.findOne({ student: studentId }).lean(),
    buildStudentCodeMap([student]),
    resolveStudentOwnerIds(student),
  ]);

  const studentCode = (student.email && codeByEmail.get(String(student.email).toLowerCase())) || '';

  const [historyData, rawInvoices] = await Promise.all([
    wallet
      ? loadUnifiedHistory({ studentId: String(studentId), sortOrder: 'desc' })
      : Promise.resolve({ items: [] }),
    Invoice.find({
      $or: [{ student: { $in: ownerIds } }, { customer: { $in: ownerIds } }],
      status: { $nin: ['Cancelled', 'Refunded'] },
    })
      .select('invoiceNumber totalAmount amountPaid balanceDue status issuedDate dueDate notes')
      .sort({ issuedDate: -1, createdAt: -1 })
      .lean(),
  ]);

  const invoiceIds = rawInvoices.map((inv) => inv._id);
  const activeApps =
    invoiceIds.length > 0
      ? await CreditApplication.find({
          invoice: { $in: invoiceIds },
          status: 'APPLIED',
        })
          .select('invoice appliedCredit')
          .lean()
      : [];

  const appliedCentsByInvoice = new Map();
  for (const appDoc of activeApps) {
    const key = String(appDoc.invoice);
    appliedCentsByInvoice.set(
      key,
      (appliedCentsByInvoice.get(key) || 0) + toCents(appDoc.appliedCredit)
    );
  }

  const eligibleInvoices = rawInvoices
    .map((inv) => {
      const originalAmountCents = toCents(inv.totalAmount);
      const baseDueCents = toCents(inv.balanceDue ?? inv.totalAmount);
      const alreadyAppliedCents = appliedCentsByInvoice.get(String(inv._id)) || 0;
      const eligibleRemainingCents = Math.max(0, baseDueCents - alreadyAppliedCents);
      return {
        ...inv,
        originalInvoiceAmount: fromCents(originalAmountCents),
        previouslyAppliedCredit: fromCents(alreadyAppliedCents),
        eligibleRemainingAmount: fromCents(eligibleRemainingCents),
      };
    })
    .filter((inv) => inv.eligibleRemainingAmount > 0);

  sendResponse(res, 200, 'Student credit application context retrieved successfully', {
    student: {
      ...student,
      studentId: String(student._id),
      studentCode,
    },
    wallet,
    recentTransactions: (historyData.items || []).slice(0, 10),
    eligibleInvoices,
  });
});

/**
 * GET /api/v1/credit-wallets/applications
 * Lists CreditApplication records linking student credit deductions to invoices.
 */
exports.listCreditApplications = catchAsync(async (req, res) => {
  const { studentId, invoiceId, status = 'all', search = '', page = 1, limit = 20 } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;

  const query = {};
  if (studentId) {
    if (!mongoose.isValidObjectId(studentId)) throw new AppError('Invalid studentId filter.', 400);
    query.student = studentId;
  }
  if (invoiceId) {
    if (!mongoose.isValidObjectId(invoiceId)) throw new AppError('Invalid invoiceId filter.', 400);
    query.invoice = invoiceId;
  }
  if (status && status !== 'all') {
    query.status = status;
  }
  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [
      { applicationId: regex },
      { walletCode: regex },
      { invoiceNumber: regex },
      { notes: regex },
    ];
  }

  const [applications, total] = await Promise.all([
    CreditApplication.find(query)
      .populate('student', 'fullName firstName lastName email phone')
      .populate('wallet', 'walletCode availableCredit status')
      .populate('invoice', 'invoiceNumber totalAmount balanceDue status')
      .populate('creditTransaction', 'transactionId referenceNumber')
      .populate('appliedBy', 'fullName firstName lastName email')
      .populate('reversedBy', 'fullName firstName lastName email')
      .sort({ transactionDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    CreditApplication.countDocuments(query),
  ]);

  sendResponse(
    res,
    200,
    'Credit applications retrieved successfully',
    { applications },
    {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    }
  );
});

/**
 * POST /api/v1/credit-wallets/applications/apply
 * Atomically applies available student wallet credit against an eligible invoice inside a DB transaction.
 * Does NOT modify Invoice.totalAmount, PaymentTransaction, or create fake payments.
 */
exports.applyCreditToInvoice = catchAsync(async (req, res) => {
  const { studentId, invoiceId, appliedCredit, notes = '', idempotencyKey } = req.body;

  if (!studentId || !mongoose.isValidObjectId(studentId)) {
    throw new AppError('A valid studentId is required.', 400);
  }
  if (!invoiceId || !mongoose.isValidObjectId(invoiceId)) {
    throw new AppError('A valid invoiceId is required.', 400);
  }

  const appliedCents = parsePositiveCreditCents(appliedCredit);
  const cleanAppliedCredit = fromCents(appliedCents);

  const cleanIdempotencyKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;
  if (cleanIdempotencyKey) {
    const existingApp = await CreditApplication.findOne({
      idempotencyKey: cleanIdempotencyKey,
    }).lean();
    if (existingApp) {
      throw new AppError(
        `Duplicate credit application prevented (${existingApp.applicationId}).`,
        409
      );
    }
  }

  const student = await Customer.findById(studentId)
    .select('fullName firstName lastName email phone')
    .lean();
  if (!student) {
    throw new AppError('Student record not found.', 404);
  }
  const ownerObjectIds = await resolveStudentOwnerIds(student);

  let outcome;
  try {
    const txRun = await runWithDatabaseTransaction(async (session, opts = {}) => {
      const walletQuery = CreditWallet.findOne({ student: studentId });
      if (session) walletQuery.session(session);
      const wallet = await walletQuery;

      if (!wallet) {
        throw new AppError('Student does not have a credit wallet.', 404);
      }
      if (wallet.status !== 'Active') {
        throw new AppError(
          `Cannot apply credit because wallet ${wallet.walletCode} is ${wallet.status}.`,
          400
        );
      }

      const invoiceQuery = Invoice.findById(invoiceId).lean();
      if (session) invoiceQuery.session(session);
      const invoice = await invoiceQuery;
      if (!invoice) {
        throw new AppError('Selected invoice was not found.', 404);
      }
      if (['Cancelled', 'Refunded'].includes(invoice.status)) {
        throw new AppError(`Cannot apply credit to a ${invoice.status} invoice.`, 400);
      }
      if (!invoiceBelongsToStudent(invoice, ownerObjectIds)) {
        throw new AppError(
          'Only eligible students can apply credit from their own wallet to their own invoices.',
          403
        );
      }

      const prevBalanceCents = toCents(wallet.availableCredit);
      if (appliedCents > prevBalanceCents) {
        throw new AppError(
          `Insufficient wallet balance (${fromCents(prevBalanceCents).toFixed(2)} AED available) for requested ${cleanAppliedCredit.toFixed(2)} AED.`,
          400
        );
      }

      const activeInvoiceAppsQuery = CreditApplication.find({
        invoice: invoice._id,
        status: 'APPLIED',
      }).select('appliedCredit');
      if (session) activeInvoiceAppsQuery.session(session);
      const activeInvoiceApps = await activeInvoiceAppsQuery.lean();

      const alreadyAppliedCents = activeInvoiceApps.reduce(
        (sum, row) => sum + toCents(row.appliedCredit),
        0
      );
      const originalInvoiceCents = toCents(invoice.totalAmount);
      const baseBalanceDueCents = toCents(invoice.balanceDue ?? invoice.totalAmount);
      const eligibleInvoiceBeforeCents = Math.max(0, baseBalanceDueCents - alreadyAppliedCents);

      if (eligibleInvoiceBeforeCents <= 0) {
        throw new AppError('This invoice has no remaining eligible balance for credit application.', 400);
      }
      if (appliedCents > eligibleInvoiceBeforeCents) {
        throw new AppError(
          `Applied credit (${cleanAppliedCredit.toFixed(2)} AED) exceeds remaining eligible invoice amount (${fromCents(eligibleInvoiceBeforeCents).toFixed(2)} AED).`,
          400
        );
      }

      const newBalanceCents = prevBalanceCents - appliedCents;
      const newTotalUsedCents = toCents(wallet.totalCreditUsed) + appliedCents;
      const remainingInvoiceCents = eligibleInvoiceBeforeCents - appliedCents;

      const prevBalance = fromCents(prevBalanceCents);
      const newBalance = fromCents(newBalanceCents);
      const newTotalUsed = fromCents(newTotalUsedCents);
      const originalInvoiceAmount = fromCents(originalInvoiceCents);
      const eligibleInvoiceAmountBefore = fromCents(eligibleInvoiceBeforeCents);
      const remainingInvoiceAmount = fromCents(remainingInvoiceCents);

      const now = new Date();
      const [appId, txnId] = await Promise.all([
        generateUniqueApplicationId(session),
        generateUniqueTransactionId(session),
      ]);

      const txnPayload = {
        transactionId: txnId,
        wallet: wallet._id,
        walletCode: wallet.walletCode,
        student: wallet.student,
        transactionType: 'CREDIT_USED',
        creditDirection: 'DEBIT',
        creditAmount: cleanAppliedCredit,
        creditAdded: 0,
        creditUsed: cleanAppliedCredit,
        balanceBefore: prevBalance,
        balanceAfter: newBalance,
        transactionDate: now,
        referenceNumber: appId,
        originalReferenceNumber: appId,
        reason: `Credit Applied to Invoice ${invoice.invoiceNumber}`,
        description:
          String(notes || '').trim() ||
          `Applied ${cleanAppliedCredit.toFixed(2)} AED wallet credit against invoice ${invoice.invoiceNumber}.`,
        status: 'POSTED',
        createdBy: req.user._id,
      };

      const appPayload = {
        applicationId: appId,
        student: wallet.student,
        wallet: wallet._id,
        walletCode: wallet.walletCode,
        invoice: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        originalInvoiceAmount,
        eligibleInvoiceAmountBefore,
        appliedCredit: cleanAppliedCredit,
        remainingInvoiceAmount,
        previousWalletBalance: prevBalance,
        newWalletBalance: newBalance,
        status: 'APPLIED',
        ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
        notes: String(notes || '').trim(),
        appliedBy: req.user._id,
        transactionDate: now,
      };

      if (opts.isStandaloneFallback) {
        // Conditional atomic update ensures concurrent requests cannot overspend availableCredit
        const updatedWallet = await CreditWallet.findOneAndUpdate(
          {
            _id: wallet._id,
            availableCredit: { $gte: cleanAppliedCredit, $eq: wallet.availableCredit },
            status: 'Active',
          },
          {
            $set: {
              availableCredit: newBalance,
              totalCreditUsed: newTotalUsed,
              lastTransactionDate: now,
              updatedBy: req.user._id,
            },
          },
          { new: true }
        );

        if (!updatedWallet) {
          throw new AppError(
            'Concurrent wallet deduction conflict or insufficient balance. Please retry.',
            409
          );
        }

        let createdTxn;
        try {
          createdTxn = await CreditTransaction.create(txnPayload);
          const createdApp = await CreditApplication.create({
            ...appPayload,
            creditTransaction: createdTxn._id,
          });
          return { wallet: updatedWallet, transaction: createdTxn, application: createdApp };
        } catch (err) {
          await CreditWallet.updateOne(
            { _id: wallet._id },
            {
              $set: {
                availableCredit: wallet.availableCredit,
                totalCreditUsed: wallet.totalCreditUsed,
                lastTransactionDate: wallet.lastTransactionDate,
                updatedBy: wallet.updatedBy,
              },
            }
          );
          throw err;
        }
      }

      // Replica-set ACID transaction path with conditional atomic wallet guard
      const walletUpdateRes = await CreditWallet.updateOne(
        {
          _id: wallet._id,
          availableCredit: { $gte: cleanAppliedCredit, $eq: wallet.availableCredit },
          status: 'Active',
        },
        {
          $set: {
            availableCredit: newBalance,
            totalCreditUsed: newTotalUsed,
            lastTransactionDate: now,
            updatedBy: req.user._id,
          },
        },
        { session }
      );

      if (walletUpdateRes.modifiedCount !== 1) {
        throw new AppError(
          'Concurrent wallet deduction conflict or insufficient balance. Transaction rolled back.',
          409
        );
      }

      const [createdTxn] = await CreditTransaction.create([txnPayload], { session });
      const [createdApp] = await CreditApplication.create(
        [{ ...appPayload, creditTransaction: createdTxn._id }],
        { session }
      );
      const updatedWallet = await CreditWallet.findById(wallet._id).session(session);
      return { wallet: updatedWallet, transaction: createdTxn, application: createdApp };
    });

    outcome = txRun.result;
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError('Duplicate credit application submission prevented.', 409);
    }
    throw err;
  }

  const populatedApp = await CreditApplication.findById(outcome.application._id)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('wallet', 'walletCode availableCredit totalCreditUsed status')
    .populate('invoice', 'invoiceNumber totalAmount balanceDue status')
    .populate('creditTransaction', 'transactionId referenceNumber')
    .populate('appliedBy', 'fullName firstName lastName email')
    .lean();

  sendResponse(res, 201, 'Credit applied to invoice and wallet balance updated successfully', {
    application: populatedApp,
    wallet: outcome.wallet,
    transaction: outcome.transaction,
  });
});

/**
 * POST /api/v1/credit-wallets/applications/:id/reverse
 * Reverses an eligible credit application, restoring student wallet credit via an immutable
 * REVERSAL transaction inside an ACID transaction. Prevents repeated reversals.
 */
exports.reverseCreditApplication = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { reason = 'Credit Application Cancelled / Reversed', description = '' } = req.body;

  const lookup = mongoose.isValidObjectId(id)
    ? { _id: id }
    : { applicationId: String(id).trim().toUpperCase() };

  const existingApp = await CreditApplication.findOne(lookup).lean();
  if (!existingApp) {
    throw new AppError('Credit application record not found.', 404);
  }
  if (existingApp.status === 'REVERSED') {
    throw new AppError(
      `Credit application ${existingApp.applicationId} has already been reversed.`,
      409
    );
  }

  const reversalReason = String(reason || '').trim();
  if (!reversalReason) {
    throw new AppError('Reversal reason is required.', 400);
  }

  let outcome;
  try {
    const txRun = await runWithDatabaseTransaction(async (session, opts = {}) => {
      const now = new Date();
      const claimQuery = CreditApplication.findOneAndUpdate(
        { _id: existingApp._id, status: 'APPLIED' },
        {
          $set: {
            status: 'REVERSED',
            reversedAt: now,
            reversedBy: req.user._id,
            reversalReason,
          },
        },
        { new: true }
      );
      if (session) claimQuery.session(session);
      const claimedApp = await claimQuery;

      if (!claimedApp) {
        throw new AppError(
          `Credit application ${existingApp.applicationId} has already been reversed.`,
          409
        );
      }

      const origTxnQuery = CreditTransaction.findById(existingApp.creditTransaction).lean();
      if (session) origTxnQuery.session(session);
      const origTxn = await origTxnQuery;
      if (!origTxn) {
        throw new AppError('Original credit utilization transaction not found.', 404);
      }

      const dupReversalQuery = CreditTransaction.exists({
        reversedTransaction: origTxn._id,
        transactionType: 'REVERSAL',
      });
      if (session) dupReversalQuery.session(session);
      if (await dupReversalQuery) {
        throw new AppError('Original utilization transaction has already been reversed.', 409);
      }

      const walletQuery = CreditWallet.findById(existingApp.wallet);
      if (session) walletQuery.session(session);
      const wallet = await walletQuery;
      if (!wallet) {
        throw new AppError('Associated student credit wallet not found.', 404);
      }
      if (wallet.status !== 'Active') {
        throw new AppError(
          `Cannot restore credit while wallet ${wallet.walletCode} is ${wallet.status}.`,
          400
        );
      }

      const restoreCents = toCents(existingApp.appliedCredit);
      const prevBalCents = toCents(wallet.availableCredit);
      const newBalCents = prevBalCents + restoreCents;
      const newTotalUsedCents = Math.max(0, toCents(wallet.totalCreditUsed) - restoreCents);

      const prevBalance = fromCents(prevBalCents);
      const newBalance = fromCents(newBalCents);
      const newTotalUsed = fromCents(newTotalUsedCents);

      const revTxnId = await generateUniqueTransactionId(session);
      const revRef = `REV-${existingApp.applicationId}`;

      const revTxnPayload = {
        transactionId: revTxnId,
        wallet: wallet._id,
        walletCode: wallet.walletCode,
        student: wallet.student,
        transactionType: 'REVERSAL',
        creditDirection: 'CREDIT',
        creditAmount: fromCents(restoreCents),
        creditAdded: fromCents(restoreCents),
        creditUsed: 0,
        balanceBefore: prevBalance,
        balanceAfter: newBalance,
        transactionDate: now,
        referenceNumber: revRef,
        originalReferenceNumber: origTxn.referenceNumber,
        reversedTransaction: origTxn._id,
        reason: reversalReason,
        description:
          String(description || '').trim() ||
          `Restored ${fromCents(restoreCents).toFixed(2)} AED credit from reversed application ${existingApp.applicationId} (Invoice ${existingApp.invoiceNumber}).`,
        status: 'POSTED',
        createdBy: req.user._id,
      };

      if (opts.isStandaloneFallback) {
        const updatedWallet = await CreditWallet.findOneAndUpdate(
          { _id: wallet._id, availableCredit: wallet.availableCredit, status: 'Active' },
          {
            $set: {
              availableCredit: newBalance,
              totalCreditUsed: newTotalUsed,
              lastTransactionDate: now,
              updatedBy: req.user._id,
            },
          },
          { new: true }
        );
        if (!updatedWallet) {
          await CreditApplication.updateOne(
            { _id: existingApp._id },
            { $set: { status: 'APPLIED', reversedAt: null, reversedBy: null, reversalReason: '' } }
          );
          throw new AppError('Concurrent wallet change detected. Reversal cancelled.', 409);
        }
        const createdRevTxn = await CreditTransaction.create(revTxnPayload);
        await CreditApplication.updateOne(
          { _id: existingApp._id },
          { $set: { reversalTransaction: createdRevTxn._id } }
        );
        return { wallet: updatedWallet, reversalTransaction: createdRevTxn, application: claimedApp };
      }

      const [createdRevTxn] = await CreditTransaction.create([revTxnPayload], { session });

      const walletUpd = await CreditWallet.updateOne(
        { _id: wallet._id, availableCredit: wallet.availableCredit, status: 'Active' },
        {
          $set: {
            availableCredit: newBalance,
            totalCreditUsed: newTotalUsed,
            lastTransactionDate: now,
            updatedBy: req.user._id,
          },
        },
        { session }
      );
      if (walletUpd.modifiedCount !== 1) {
        throw new AppError('Concurrent wallet change detected. Reversal rolled back.', 409);
      }

      await CreditApplication.updateOne(
        { _id: existingApp._id },
        { $set: { reversalTransaction: createdRevTxn._id } },
        { session }
      );

      const updatedWallet = await CreditWallet.findById(wallet._id).session(session);
      const updatedApp = await CreditApplication.findById(existingApp._id).session(session);
      return { wallet: updatedWallet, reversalTransaction: createdRevTxn, application: updatedApp };
    });

    outcome = txRun.result;
  } catch (err) {
    if (err && err.code === 11000) {
      throw new AppError('Duplicate reversal detected.', 409);
    }
    throw err;
  }

  sendResponse(res, 201, 'Credit application reversed and wallet credit restored successfully', outcome);
});
