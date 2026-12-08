const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const Receipt = require('../models/Receipt');
const Customer = require('../models/Customer');
const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const ParentProfile = require('../models/ParentProfile');
const { PERMISSIONS } = require('../config/rbac.constants');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ALLOWED_TYPES = ['invoice', 'payment', 'refund', 'auto'];

function userHasAnyPermission(user, requiredPermissions = []) {
  if (!user) return false;
  if (user.role?.slug === 'super-admin') return true;
  const userPerms = user.role?.permissions || [];
  return requiredPermissions.some((p) => userPerms.includes(p));
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function enrichCustomerFallback(records = []) {
  const missingIds = new Set();
  for (const rec of records) {
    if (!rec) continue;
    if (rec.customer && typeof rec.customer !== 'object') missingIds.add(String(rec.customer));
    else if (rec.customer && !rec.customer.fullName && rec.customer._id) {
      missingIds.add(String(rec.customer._id));
    }
    if (rec.student && typeof rec.student !== 'object') missingIds.add(String(rec.student));
    else if (rec.student && !rec.student.fullName && rec.student._id) {
      missingIds.add(String(rec.student._id));
    }
    if (rec.invoice?.student && typeof rec.invoice.student !== 'object') {
      missingIds.add(String(rec.invoice.student));
    }
    if (rec.invoice?.customer && typeof rec.invoice.customer !== 'object') {
      missingIds.add(String(rec.invoice.customer));
    }
  }
  if (missingIds.size > 0) {
    const customers = await Customer.find({ _id: { $in: Array.from(missingIds) } })
      .select('fullName firstName lastName email phone')
      .lean();
    const custMap = new Map(customers.map((c) => [String(c._id), c]));

    for (const rec of records) {
      if (!rec) continue;
      const cId = rec.customer?._id ? String(rec.customer._id) : rec.customer ? String(rec.customer) : '';
      if (cId && !rec.customer?.fullName && custMap.has(cId)) {
        rec.customer = custMap.get(cId);
      }
      const sId = rec.student?._id ? String(rec.student._id) : rec.student ? String(rec.student) : '';
      if (sId && !rec.student?.fullName && custMap.has(sId)) {
        rec.student = custMap.get(sId);
      }
      if (rec.invoice) {
        const icId = rec.invoice.customer?._id
          ? String(rec.invoice.customer._id)
          : rec.invoice.customer
            ? String(rec.invoice.customer)
            : '';
        if (icId && !rec.invoice.customer?.fullName && custMap.has(icId)) {
          rec.invoice.customer = custMap.get(icId);
        }
        const isId = rec.invoice.student?._id
          ? String(rec.invoice.student._id)
          : rec.invoice.student
            ? String(rec.invoice.student)
            : '';
        if (isId && !rec.invoice.student?.fullName && custMap.has(isId)) {
          rec.invoice.student = custMap.get(isId);
        }
      }
    }
  }

  for (const rec of records) {
    if (!rec) continue;
    const studentObj =
      (rec.student && typeof rec.student === 'object' ? rec.student : null) ||
      (rec.invoice?.student && typeof rec.invoice.student === 'object' ? rec.invoice.student : null) ||
      (rec.customer && typeof rec.customer === 'object' ? rec.customer : null) ||
      (rec.invoice?.customer && typeof rec.invoice.customer === 'object' ? rec.invoice.customer : null);

    let studentCode = studentObj?.studentCode || '';
    const candidateId = studentObj?._id ? String(studentObj._id) : '';
    const candidateEmail = studentObj?.email ? String(studentObj.email).trim().toLowerCase() : '';

    if (!studentCode && (candidateId || candidateEmail)) {
      let profile = null;
      if (candidateId && mongoose.isValidObjectId(candidateId)) {
        profile = await StudentProfile.findOne({ user: candidateId }).select('studentCode').lean();
      }
      if (!profile && candidateEmail) {
        const matchedUser = await User.findOne({ email: candidateEmail }).select('_id').lean();
        if (matchedUser?._id) {
          profile = await StudentProfile.findOne({ user: matchedUser._id })
            .select('studentCode')
            .lean();
        }
      }
      if (profile?.studentCode) studentCode = profile.studentCode;
    }

    rec.resolvedStudent = {
      studentId: candidateId,
      studentCode,
      studentName:
        studentObj?.fullName ||
        `${studentObj?.firstName || ''} ${studentObj?.lastName || ''}`.trim() ||
        '—',
      email: studentObj?.email || '',
      phone: studentObj?.phone || '',
    };
  }
}

async function verifyStudentOrParentOwnership(reqUser, doc) {
  const roleSlug = reqUser?.role?.slug;
  if (roleSlug !== 'student' && roleSlug !== 'parent') return;

  const uid = String(reqUser._id || reqUser.id);
  const candidateIds = [
    doc.customer?._id || doc.customer,
    doc.student?._id || doc.student,
    doc.invoice?.customer?._id || doc.invoice?.customer,
    doc.invoice?.student?._id || doc.invoice?.student,
  ]
    .filter(Boolean)
    .map((id) => String(id));

  if (roleSlug === 'student') {
    if (!candidateIds.includes(uid)) {
      throw new AppError('You do not have permission to view another student transaction.', 403);
    }
    return;
  }

  const parentProfile = await ParentProfile.findOne({ user: uid }).select('children').lean();
  const childIds = (parentProfile?.children || []).map((c) => String(c));
  const allowed = candidateIds.includes(uid) || candidateIds.some((id) => childIds.includes(id));
  if (!allowed) {
    throw new AppError('You do not have permission to view this transaction.', 403);
  }
}

async function authorizeRecordAccess(reqUser, resolvedType, doc) {
  if (resolvedType === 'invoice') {
    if (!userHasAnyPermission(reqUser, [PERMISSIONS.FINANCE_INVOICES_VIEW])) {
      throw new AppError('You do not have permission to view this invoice transaction.', 403);
    }
    await verifyStudentOrParentOwnership(reqUser, doc);
    return;
  }

  if (resolvedType === 'payment') {
    if (!userHasAnyPermission(reqUser, [PERMISSIONS.FINANCE_PAYMENTS_VIEW])) {
      throw new AppError('You do not have permission to view payment transactions.', 403);
    }
    await verifyStudentOrParentOwnership(reqUser, doc);
    return;
  }

  if (resolvedType === 'refund') {
    if (
      !userHasAnyPermission(reqUser, [
        PERMISSIONS.FINANCE_REFUNDS_MANAGE,
        PERMISSIONS.FINANCE_PAYMENTS_VIEW,
      ])
    ) {
      throw new AppError('You do not have permission to view refund transactions.', 403);
    }
    await verifyStudentOrParentOwnership(reqUser, doc);
  }
}

async function findInvoiceByRef(cleanRef) {
  const queries = [];
  if (mongoose.isValidObjectId(cleanRef)) {
    queries.push({ _id: cleanRef });
  }
  const exactRegex = new RegExp(`^${escapeRegex(cleanRef)}$`, 'i');
  queries.push({ invoiceNumber: exactRegex });
  if (!/^AFA-/i.test(cleanRef)) {
    queries.push({ invoiceNumber: new RegExp(`^AFA-${escapeRegex(cleanRef)}$`, 'i') });
  }

  return Invoice.findOne({ $or: queries })
    .populate('customer', 'fullName email phone')
    .populate('student', 'fullName email phone studentCode')
    .populate('invoicedBy', 'fullName email role')
    .populate('program', 'title code price category duration')
    .populate('branch', 'name code city')
    .lean();
}

async function findPaymentByRef(cleanRef) {
  const queries = [];
  if (mongoose.isValidObjectId(cleanRef)) {
    queries.push({ _id: cleanRef });
  }
  const exactRegex = new RegExp(`^${escapeRegex(cleanRef)}$`, 'i');
  queries.push(
    { transactionId: exactRegex },
    { approvalCode: exactRegex },
    { gatewayReference: exactRegex }
  );

  return PaymentTransaction.findOne({ $or: queries })
    .populate({
      path: 'invoice',
      select: 'invoiceNumber totalAmount amountPaid balanceDue status issuedDate dueDate student customer',
      populate: [
        { path: 'student', select: 'fullName email phone studentCode' },
        { path: 'customer', select: 'fullName email phone' },
      ],
    })
    .populate('customer', 'fullName email phone')
    .populate('recordedBy', 'fullName email')
    .populate('paymentLink', 'linkId referenceCode title')
    .lean();
}

async function findRefundByRef(cleanRef) {
  const queries = [];
  if (mongoose.isValidObjectId(cleanRef)) {
    queries.push({ _id: cleanRef });
  }
  const exactRegex = new RegExp(`^${escapeRegex(cleanRef)}$`, 'i');
  queries.push({ refundId: exactRegex });

  return Refund.findOne({ $or: queries })
    .populate('payment', 'transactionId amount paymentMethod status paidAt approvalCode')
    .populate({
      path: 'invoice',
      select: 'invoiceNumber totalAmount amountPaid amountRefunded balanceDue status student customer',
      populate: [
        { path: 'student', select: 'fullName email phone studentCode' },
        { path: 'customer', select: 'fullName email phone' },
      ],
    })
    .populate('customer', 'fullName email phone')
    .populate('processedBy', 'fullName email')
    .lean();
}

/**
 * GET /api/v1/transaction-references/resolve?type=invoice|payment|refund|auto&ref=...
 * Also supports GET /api/v1/transaction-references/:type/:ref
 * Read-only lookup resolving existing Invoice, PaymentTransaction, or Refund references
 * with RBAC permission verification and linked related financial records.
 */
exports.resolveTransactionReference = catchAsync(async (req, res) => {
  const rawType = String(req.params.type || req.query.type || 'auto')
    .trim()
    .toLowerCase();
  const rawRef = String(req.params.ref || req.query.ref || '').trim();

  if (!ALLOWED_TYPES.includes(rawType)) {
    throw new AppError(
      `Invalid transaction type "${rawType}". Supported types: invoice, payment, refund, auto.`,
      400
    );
  }

  if (!rawRef || ['null', 'undefined', 'n/a', 'direct', 'manual refund'].includes(rawRef.toLowerCase())) {
    throw new AppError('Please provide a valid transaction reference or ID.', 400);
  }

  let resolvedType = rawType;
  let record = null;

  if (rawType === 'invoice') {
    record = await findInvoiceByRef(rawRef);
  } else if (rawType === 'payment') {
    record = await findPaymentByRef(rawRef);
  } else if (rawType === 'refund') {
    record = await findRefundByRef(rawRef);
  } else {
    // Auto-detect order by reference prefix or fallback across collections
    if (/^RFD-/i.test(rawRef)) {
      record = await findRefundByRef(rawRef);
      if (record) resolvedType = 'refund';
    }
    if (!record && /^(PAY-|TXN-)/i.test(rawRef)) {
      record = await findPaymentByRef(rawRef);
      if (record) resolvedType = 'payment';
    }
    if (!record && /^AFA-/i.test(rawRef)) {
      record = await findInvoiceByRef(rawRef);
      if (record) resolvedType = 'invoice';
    }
    if (!record) {
      const inv = await findInvoiceByRef(rawRef);
      if (inv) {
        record = inv;
        resolvedType = 'invoice';
      } else {
        const pay = await findPaymentByRef(rawRef);
        if (pay) {
          record = pay;
          resolvedType = 'payment';
        } else {
          const rfd = await findRefundByRef(rawRef);
          if (rfd) {
            record = rfd;
            resolvedType = 'refund';
          }
        }
      }
    }
  }

  if (!record) {
    const label = rawType === 'auto' ? 'Transaction' : rawType.charAt(0).toUpperCase() + rawType.slice(1);
    throw new AppError(`${label} reference "${rawRef}" was not found.`, 404);
  }

  // Enforce RBAC for the resolved record type BEFORE hydrating/returning linked records
  await authorizeRecordAccess(req.user, resolvedType, record);

  const related = {
    invoice: null,
    payments: [],
    refunds: [],
    receipts: [],
  };

  if (resolvedType === 'invoice') {
    const [payments, refunds, receipts] = await Promise.all([
      userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_PAYMENTS_VIEW])
        ? PaymentTransaction.find({ invoice: record._id })
            .select('transactionId amount paymentMethod status paidAt approvalCode currency')
            .sort({ paidAt: -1 })
            .lean()
        : Promise.resolve([]),
      userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_REFUNDS_MANAGE, PERMISSIONS.FINANCE_PAYMENTS_VIEW])
        ? Refund.find({ invoice: record._id })
            .select('refundId amount reason status processedAt createdAt payment')
            .populate('payment', 'transactionId')
            .sort({ createdAt: -1 })
            .lean()
        : Promise.resolve([]),
      userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_RECEIPTS_VIEW])
        ? Receipt.find({ invoice: record._id })
            .select('receiptNumber amountPaid paymentMethod paidAt issuedAt')
            .sort({ createdAt: -1 })
            .lean()
        : Promise.resolve([]),
    ]);
    related.payments = payments;
    related.refunds = refunds;
    related.receipts = receipts;
    await enrichCustomerFallback([record]);
  } else if (resolvedType === 'payment') {
    const [refunds, receipts] = await Promise.all([
      userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_REFUNDS_MANAGE, PERMISSIONS.FINANCE_PAYMENTS_VIEW])
        ? Refund.find({ payment: record._id })
            .select('refundId amount reason status processedAt createdAt')
            .sort({ createdAt: -1 })
            .lean()
        : Promise.resolve([]),
      userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_RECEIPTS_VIEW])
        ? Receipt.find({ payment: record._id })
            .select('receiptNumber amountPaid paymentMethod paidAt issuedAt')
            .sort({ createdAt: -1 })
            .lean()
        : Promise.resolve([]),
    ]);
    related.invoice = record.invoice || null;
    related.refunds = refunds;
    related.receipts = receipts;
    await enrichCustomerFallback([record]);
  } else if (resolvedType === 'refund') {
    related.invoice = record.invoice || null;
    if (record.payment) {
      related.payments = [record.payment];
    }
    await enrichCustomerFallback([record]);
  }

  sendResponse(res, 200, 'Transaction reference resolved successfully', {
    transactionType: resolvedType,
    reference:
      resolvedType === 'invoice'
        ? record.invoiceNumber
        : resolvedType === 'payment'
          ? record.transactionId
          : record.refundId,
    record,
    related,
  });
});
