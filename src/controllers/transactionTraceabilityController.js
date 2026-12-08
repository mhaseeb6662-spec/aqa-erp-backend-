const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const Customer = require('../models/Customer');
const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const ParentProfile = require('../models/ParentProfile');
const TransactionTraceAuditLog = require('../models/TransactionTraceAuditLog');
const { PERMISSIONS } = require('../config/rbac.constants');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ALLOWED_TRACE_TYPES = ['invoice', 'payment', 'refund', 'auto'];

function userHasAnyPermission(user, perms = []) {
  if (!user) return false;
  if (user.role?.slug === 'super-admin') return true;
  const userPerms = user.role?.permissions || [];
  return perms.some((p) => userPerms.includes(p));
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
      throw new AppError('You do not have permission to trace another student transaction.', 403);
    }
    return;
  }

  const parentProfile = await ParentProfile.findOne({ user: uid }).select('children').lean();
  const childIds = (parentProfile?.children || []).map((c) => String(c));
  const allowed = candidateIds.includes(uid) || candidateIds.some((id) => childIds.includes(id));
  if (!allowed) {
    throw new AppError('You do not have permission to trace this transaction.', 403);
  }
}

async function enrichStudentsOnDocs(docs = []) {
  const missingCustIds = new Set();
  for (const doc of docs) {
    if (!doc) continue;
    if (doc.customer && typeof doc.customer !== 'object') missingCustIds.add(String(doc.customer));
    else if (doc.customer && !doc.customer.fullName && doc.customer._id) {
      missingCustIds.add(String(doc.customer._id));
    }
    if (doc.student && typeof doc.student !== 'object') missingCustIds.add(String(doc.student));
    else if (doc.student && !doc.student.fullName && doc.student._id) {
      missingCustIds.add(String(doc.student._id));
    }
  }

  const custMap = new Map();
  if (missingCustIds.size > 0) {
    const customers = await Customer.find({ _id: { $in: Array.from(missingCustIds) } })
      .select('fullName firstName lastName email phone')
      .lean();
    for (const c of customers) custMap.set(String(c._id), c);
  }

  const emails = new Set();
  const userIds = new Set();

  for (const doc of docs) {
    if (!doc) continue;
    const cId = doc.customer?._id ? String(doc.customer._id) : doc.customer ? String(doc.customer) : '';
    if (cId && !doc.customer?.fullName && custMap.has(cId)) doc.customer = custMap.get(cId);

    const sId = doc.student?._id ? String(doc.student._id) : doc.student ? String(doc.student) : '';
    if (sId && !doc.student?.fullName && custMap.has(sId)) doc.student = custMap.get(sId);

    for (const person of [doc.student, doc.customer]) {
      if (person && typeof person === 'object') {
        if (person._id) userIds.add(String(person._id));
        if (person.email) emails.add(String(person.email).trim().toLowerCase());
      }
    }
  }

  const codeByUserOrEmail = new Map();
  if (emails.size > 0) {
    const matchedUsers = await User.find({ email: { $in: Array.from(emails) } })
      .select('_id email')
      .lean();
    for (const u of matchedUsers) {
      userIds.add(String(u._id));
      codeByUserOrEmail.set(`email:${String(u.email).toLowerCase()}`, String(u._id));
    }
  }

  const profileByUserId = new Map();
  if (userIds.size > 0) {
    const profiles = await StudentProfile.find({ user: { $in: Array.from(userIds) } })
      .select('user studentCode')
      .lean();
    for (const p of profiles) {
      if (p?.user && p?.studentCode) profileByUserId.set(String(p.user), p.studentCode);
    }
  }

  for (const doc of docs) {
    if (!doc) continue;
    const stObj =
      (doc.student && typeof doc.student === 'object' ? doc.student : null) ||
      (doc.customer && typeof doc.customer === 'object' ? doc.customer : null);
    const idStr = stObj?._id ? String(stObj._id) : '';
    const emailStr = stObj?.email ? String(stObj.email).trim().toLowerCase() : '';
    const linkedUserId = (emailStr && codeByUserOrEmail.get(`email:${emailStr}`)) || idStr;
    const studentCode = stObj?.studentCode || (linkedUserId && profileByUserId.get(linkedUserId)) || '';

    doc.studentInfo = {
      studentId: idStr,
      studentCode,
      studentName:
        stObj?.fullName ||
        `${stObj?.firstName || ''} ${stObj?.lastName || ''}`.trim() ||
        '—',
      email: stObj?.email || '',
      phone: stObj?.phone || '',
    };
  }
}

async function resolveRootNode(rawType, rawRef) {
  const exactRegex = new RegExp(`^${escapeRegex(rawRef)}$`, 'i');
  const isObjId = mongoose.isValidObjectId(rawRef);

  const findInvoice = () =>
    Invoice.findOne({
      $or: [
        ...(isObjId ? [{ _id: rawRef }] : []),
        { invoiceNumber: exactRegex },
        ...(!/^AFA-/i.test(rawRef) ? [{ invoiceNumber: new RegExp(`^AFA-${escapeRegex(rawRef)}$`, 'i') }] : []),
      ],
    })
      .populate('customer', 'fullName email phone')
      .populate('student', 'fullName email phone studentCode')
      .populate('invoicedBy', 'fullName email')
      .populate('program', 'title code')
      .populate('branch', 'name code')
      .lean();

  const findPayment = () =>
    PaymentTransaction.findOne({
      $or: [
        ...(isObjId ? [{ _id: rawRef }] : []),
        { transactionId: exactRegex },
        { approvalCode: exactRegex },
      ],
    })
      .populate('customer', 'fullName email phone')
      .populate('recordedBy', 'fullName email')
      .lean();

  const findRefund = () =>
    Refund.findOne({
      $or: [...(isObjId ? [{ _id: rawRef }] : []), { refundId: exactRegex }],
    })
      .populate('customer', 'fullName email phone')
      .populate('processedBy', 'fullName email')
      .lean();

  if (rawType === 'invoice') return { type: 'invoice', doc: await findInvoice() };
  if (rawType === 'payment') return { type: 'payment', doc: await findPayment() };
  if (rawType === 'refund') return { type: 'refund', doc: await findRefund() };

  // Auto mode: detect by prefix first, then fallback across collections
  if (/^RFD-/i.test(rawRef)) {
    const r = await findRefund();
    if (r) return { type: 'refund', doc: r };
  }
  if (/^(PAY-|TXN-)/i.test(rawRef)) {
    const p = await findPayment();
    if (p) return { type: 'payment', doc: p };
  }
  if (/^AFA-/i.test(rawRef)) {
    const i = await findInvoice();
    if (i) return { type: 'invoice', doc: i };
  }

  const inv = await findInvoice();
  if (inv) return { type: 'invoice', doc: inv };
  const pay = await findPayment();
  if (pay) return { type: 'payment', doc: pay };
  const rfd = await findRefund();
  if (rfd) return { type: 'refund', doc: rfd };

  return { type: rawType, doc: null };
}

/**
 * GET /api/v1/transaction-traceability/search
 * Read-only search across Invoices, Payments, and Refunds for picking a transaction to trace.
 */
exports.searchTraceableTransactions = catchAsync(async (req, res) => {
  const { type = 'all', search = '', limit = 20 } = req.query;
  const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
  const trimmed = String(search || '').trim();
  const regex = trimmed ? new RegExp(escapeRegex(trimmed), 'i') : null;

  const roleSlug = req.user?.role?.slug;
  const uid = req.user?._id || req.user?.id;

  const canViewInv = userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_INVOICES_VIEW]);
  const canViewPay = userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_PAYMENTS_VIEW]);
  const canViewRfd = userHasAnyPermission(req.user, [
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
  ]);

  if (!canViewInv && !canViewPay && !canViewRfd) {
    throw new AppError('You do not have permission to access financial transaction traceability.', 403);
  }

  let ownerFilter = null;
  if (roleSlug === 'student') {
    ownerFilter = { $or: [{ customer: uid }, { student: uid }] };
  } else if (roleSlug === 'parent') {
    const pp = await ParentProfile.findOne({ user: uid }).select('children').lean();
    const children = pp?.children || [];
    ownerFilter = { $or: [{ customer: uid }, { student: { $in: children } }] };
  }

  const results = [];

  if ((type === 'all' || type === 'invoice') && canViewInv) {
    const q = { ...(ownerFilter || {}) };
    if (regex) q.invoiceNumber = regex;
    const invs = await Invoice.find(q)
      .select('invoiceNumber totalAmount balanceDue status issuedDate customer student')
      .populate('customer', 'fullName')
      .populate('student', 'fullName')
      .sort({ issuedDate: -1, createdAt: -1 })
      .limit(limitNum)
      .lean();
    for (const i of invs) {
      results.push({
        type: 'invoice',
        _id: String(i._id),
        reference: i.invoiceNumber,
        amount: i.totalAmount,
        status: i.status,
        date: i.issuedDate || i.createdAt,
        partyName: i.student?.fullName || i.customer?.fullName || '—',
      });
    }
  }

  if ((type === 'all' || type === 'payment') && canViewPay) {
    const q = {};
    if (roleSlug === 'student') q.customer = uid;
    else if (roleSlug === 'parent') q.customer = uid;
    if (regex) q.$or = [{ transactionId: regex }, { approvalCode: regex }];
    const pays = await PaymentTransaction.find(q)
      .select('transactionId amount status paidAt paymentMethod customer invoice')
      .populate('customer', 'fullName')
      .populate('invoice', 'invoiceNumber')
      .sort({ paidAt: -1, createdAt: -1 })
      .limit(limitNum)
      .lean();
    for (const p of pays) {
      results.push({
        type: 'payment',
        _id: String(p._id),
        reference: p.transactionId,
        amount: p.amount,
        status: p.status,
        date: p.paidAt || p.createdAt,
        partyName: p.customer?.fullName || '—',
        linkedRef: p.invoice?.invoiceNumber || '',
      });
    }
  }

  if ((type === 'all' || type === 'refund') && canViewRfd) {
    const q = {};
    if (roleSlug === 'student' || roleSlug === 'parent') q.customer = uid;
    if (regex) q.refundId = regex;
    const rfds = await Refund.find(q)
      .select('refundId amount status processedAt createdAt customer invoice payment')
      .populate('customer', 'fullName')
      .populate('invoice', 'invoiceNumber')
      .populate('payment', 'transactionId')
      .sort({ createdAt: -1 })
      .limit(limitNum)
      .lean();
    for (const r of rfds) {
      results.push({
        type: 'refund',
        _id: String(r._id),
        reference: r.refundId,
        amount: r.amount,
        status: r.status,
        date: r.processedAt || r.createdAt,
        partyName: r.customer?.fullName || '—',
        linkedRef: r.invoice?.invoiceNumber || r.payment?.transactionId || '',
      });
    }
  }

  results.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  sendResponse(res, 200, 'Traceable financial transactions retrieved', {
    transactions: results.slice(0, limitNum * 2),
  });
});

/**
 * GET /api/v1/transaction-traceability/trace/:type/:ref
 * Builds a complete, strictly foreign-key-driven, read-only traceability graph:
 * Invoice -> Payments -> Refunds, explicitly flagging missing or inconsistent references
 * without mutating any financial records or recalculating amounts.
 */
exports.traceTransactionRelationships = catchAsync(async (req, res) => {
  const rawType = String(req.params.type || 'auto').trim().toLowerCase();
  const rawRef = String(req.params.ref || '').trim();

  if (!ALLOWED_TRACE_TYPES.includes(rawType)) {
    throw new AppError(`Invalid trace type "${rawType}".`, 400);
  }
  if (!rawRef) {
    throw new AppError('Transaction reference or ID is required.', 400);
  }

  const { type: resolvedType, doc: rootDoc } = await resolveRootNode(rawType, rawRef);
  if (!rootDoc) {
    throw new AppError(`Transaction "${rawRef}" was not found.`, 404);
  }

  // Enforce permission & IDOR on the root record
  if (resolvedType === 'invoice' && !userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_INVOICES_VIEW])) {
    throw new AppError('You do not have permission to trace invoices.', 403);
  }
  if (resolvedType === 'payment' && !userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_PAYMENTS_VIEW])) {
    throw new AppError('You do not have permission to trace payments.', 403);
  }
  if (
    resolvedType === 'refund' &&
    !userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_REFUNDS_MANAGE, PERMISSIONS.FINANCE_PAYMENTS_VIEW])
  ) {
    throw new AppError('You do not have permission to trace refunds.', 403);
  }
  await verifyStudentOrParentOwnership(req.user, rootDoc);

  const canViewInv = userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_INVOICES_VIEW]);
  const canViewPay = userHasAnyPermission(req.user, [PERMISSIONS.FINANCE_PAYMENTS_VIEW]);
  const canViewRfd = userHasAnyPermission(req.user, [
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
  ]);

  const issues = [];
  let invoiceDoc = null;
  let paymentDocs = [];
  let refundDocs = [];

  if (resolvedType === 'invoice') {
    invoiceDoc = rootDoc;
  } else if (resolvedType === 'payment') {
    paymentDocs = [rootDoc];
    if (!rootDoc.invoice) {
      issues.push({
        code: 'MISSING_INVOICE_LINK',
        severity: 'warning',
        message: `Payment ${rootDoc.transactionId} is not linked to any Invoice reference.`,
        entityType: 'payment',
        entityId: String(rootDoc._id),
        entityReference: rootDoc.transactionId,
      });
    } else if (canViewInv) {
      invoiceDoc = await Invoice.findById(rootDoc.invoice)
        .populate('customer', 'fullName email phone')
        .populate('student', 'fullName email phone studentCode')
        .populate('invoicedBy', 'fullName email')
        .populate('program', 'title code')
        .populate('branch', 'name code')
        .lean();
      if (!invoiceDoc) {
        issues.push({
          code: 'ORPHANED_INVOICE_REFERENCE',
          severity: 'error',
          message: `Payment ${rootDoc.transactionId} references Invoice ID ${rootDoc.invoice}, which does not exist in the database.`,
          entityType: 'payment',
          entityId: String(rootDoc._id),
          entityReference: rootDoc.transactionId,
        });
      }
    }
  } else if (resolvedType === 'refund') {
    refundDocs = [rootDoc];
    let paymentLinkedInvoiceId = null;

    if (!rootDoc.payment) {
      issues.push({
        code: 'MISSING_PAYMENT_LINK',
        severity: 'warning',
        message: `Refund ${rootDoc.refundId} does not reference an original PaymentTransaction.`,
        entityType: 'refund',
        entityId: String(rootDoc._id),
        entityReference: rootDoc.refundId,
      });
    } else if (canViewPay) {
      const linkedPayment = await PaymentTransaction.findById(rootDoc.payment)
        .populate('customer', 'fullName email phone')
        .populate('recordedBy', 'fullName email')
        .lean();
      if (!linkedPayment) {
        issues.push({
          code: 'ORPHANED_PAYMENT_REFERENCE',
          severity: 'error',
          message: `Refund ${rootDoc.refundId} references Payment ID ${rootDoc.payment}, which does not exist in the database.`,
          entityType: 'refund',
          entityId: String(rootDoc._id),
          entityReference: rootDoc.refundId,
        });
      } else {
        paymentDocs = [linkedPayment];
        paymentLinkedInvoiceId = linkedPayment.invoice ? String(linkedPayment.invoice) : null;
      }
    }

    if (!rootDoc.invoice) {
      issues.push({
        code: 'MISSING_INVOICE_LINK_ON_REFUND',
        severity: 'warning',
        message: paymentLinkedInvoiceId
          ? `Refund ${rootDoc.refundId} has no direct Invoice foreign key (its linked payment points to Invoice ID ${paymentLinkedInvoiceId}).`
          : `Refund ${rootDoc.refundId} is not linked to any Invoice reference.`,
        entityType: 'refund',
        entityId: String(rootDoc._id),
        entityReference: rootDoc.refundId,
      });
    } else {
      if (paymentLinkedInvoiceId && String(rootDoc.invoice) !== paymentLinkedInvoiceId) {
        issues.push({
          code: 'INCONSISTENT_INVOICE_REFERENCE',
          severity: 'error',
          message: `Refund ${rootDoc.refundId} references Invoice ${rootDoc.invoice}, which differs from its linked Payment's Invoice ${paymentLinkedInvoiceId}.`,
          entityType: 'refund',
          entityId: String(rootDoc._id),
          entityReference: rootDoc.refundId,
        });
      }
      if (canViewInv) {
        invoiceDoc = await Invoice.findById(rootDoc.invoice)
          .populate('customer', 'fullName email phone')
          .populate('student', 'fullName email phone studentCode')
          .populate('invoicedBy', 'fullName email')
          .populate('program', 'title code')
          .populate('branch', 'name code')
          .lean();
        if (!invoiceDoc) {
          issues.push({
            code: 'ORPHANED_INVOICE_REFERENCE',
            severity: 'error',
            message: `Refund ${rootDoc.refundId} references Invoice ID ${rootDoc.invoice}, which does not exist in the database.`,
            entityType: 'refund',
            entityId: String(rootDoc._id),
            entityReference: rootDoc.refundId,
          });
        }
      }
    }
  }

  // If we have a resolved Invoice, load ALL payments & refunds linked by actual DB foreign keys
  if (invoiceDoc) {
    if (canViewPay) {
      paymentDocs = await PaymentTransaction.find({ invoice: invoiceDoc._id })
        .populate('customer', 'fullName email phone')
        .populate('recordedBy', 'fullName email')
        .sort({ paidAt: 1, createdAt: 1 })
        .lean();
    }

    const paymentIds = paymentDocs.map((p) => p._id);
    if (canViewRfd) {
      const rfdQuery =
        paymentIds.length > 0
          ? { $or: [{ invoice: invoiceDoc._id }, { payment: { $in: paymentIds } }] }
          : { invoice: invoiceDoc._id };
      const allInvoiceRefunds = await Refund.find(rfdQuery)
        .populate('customer', 'fullName email phone')
        .populate('processedBy', 'fullName email')
        .sort({ processedAt: 1, createdAt: 1 })
        .lean();

      // Merge cleanly without losing rootDoc if root was a refund with mismatched invoice FK
      const seenRefunds = new Map();
      for (const r of [...refundDocs, ...allInvoiceRefunds]) {
        seenRefunds.set(String(r._id), r);
      }
      refundDocs = Array.from(seenRefunds.values());
    }
  } else if (resolvedType === 'payment' && paymentDocs.length === 1 && canViewRfd) {
    refundDocs = await Refund.find({ payment: paymentDocs[0]._id })
      .populate('customer', 'fullName email phone')
      .populate('processedBy', 'fullName email')
      .sort({ processedAt: 1, createdAt: 1 })
      .lean();
  }

  // Verify foreign key consistency across every loaded payment and refund (read-only diagnostics)
  const paymentById = new Map(paymentDocs.map((p) => [String(p._id), p]));

  if (invoiceDoc) {
    if (Number(invoiceDoc.amountPaid || 0) > 0 && canViewPay && paymentDocs.length === 0) {
      issues.push({
        code: 'PAID_AMOUNT_WITHOUT_PAYMENT_RECORDS',
        severity: 'warning',
        message: `Invoice ${invoiceDoc.invoiceNumber} records amountPaid=${invoiceDoc.amountPaid} AED, but 0 linked PaymentTransaction records were found.`,
        entityType: 'invoice',
        entityId: String(invoiceDoc._id),
        entityReference: invoiceDoc.invoiceNumber,
      });
    }
    if (Number(invoiceDoc.amountRefunded || 0) > 0 && canViewRfd && refundDocs.length === 0) {
      issues.push({
        code: 'REFUNDED_AMOUNT_WITHOUT_REFUND_RECORDS',
        severity: 'warning',
        message: `Invoice ${invoiceDoc.invoiceNumber} records amountRefunded=${invoiceDoc.amountRefunded} AED, but 0 linked Refund records were found.`,
        entityType: 'invoice',
        entityId: String(invoiceDoc._id),
        entityReference: invoiceDoc.invoiceNumber,
      });
    }
  }

  for (const r of refundDocs) {
    const rId = String(r._id);
    if (!r.payment) {
      if (!issues.some((x) => x.entityId === rId && x.code === 'MISSING_PAYMENT_LINK')) {
        issues.push({
          code: 'MISSING_PAYMENT_LINK',
          severity: 'warning',
          message: `Refund ${r.refundId} has no linked original PaymentTransaction reference.`,
          entityType: 'refund',
          entityId: rId,
          entityReference: r.refundId,
        });
      }
    } else if (canViewPay && !paymentById.has(String(r.payment))) {
      const checkPay = await PaymentTransaction.findById(r.payment).select('transactionId invoice').lean();
      if (!checkPay) {
        if (!issues.some((x) => x.entityId === rId && x.code === 'ORPHANED_PAYMENT_REFERENCE')) {
          issues.push({
            code: 'ORPHANED_PAYMENT_REFERENCE',
            severity: 'error',
            message: `Refund ${r.refundId} references missing PaymentTransaction ID ${r.payment}.`,
            entityType: 'refund',
            entityId: rId,
            entityReference: r.refundId,
          });
        }
      } else if (invoiceDoc && String(checkPay.invoice || '') !== String(invoiceDoc._id)) {
        issues.push({
          code: 'CROSS_INVOICE_PAYMENT_LINK',
          severity: 'error',
          message: `Refund ${r.refundId} points to Payment ${checkPay.transactionId}, whose invoice FK does not match Invoice ${invoiceDoc.invoiceNumber}.`,
          entityType: 'refund',
          entityId: rId,
          entityReference: r.refundId,
        });
      }
    }

    if (invoiceDoc && !r.invoice) {
      if (!issues.some((x) => x.entityId === rId && x.code === 'MISSING_INVOICE_LINK_ON_REFUND')) {
        issues.push({
          code: 'REFUND_MISSING_DIRECT_INVOICE_FK',
          severity: 'warning',
          message: `Refund ${r.refundId} was linked via Payment only and is missing a direct Invoice reference.`,
          entityType: 'refund',
          entityId: rId,
          entityReference: r.refundId,
        });
      }
    } else if (invoiceDoc && r.invoice && String(r.invoice) !== String(invoiceDoc._id)) {
      if (!issues.some((x) => x.entityId === rId && x.code === 'INCONSISTENT_INVOICE_REFERENCE')) {
        issues.push({
          code: 'INCONSISTENT_INVOICE_REFERENCE',
          severity: 'error',
          message: `Refund ${r.refundId} has Invoice reference ${r.invoice}, inconsistent with traced Invoice ${invoiceDoc.invoiceNumber}.`,
          entityType: 'refund',
          entityId: rId,
          entityReference: r.refundId,
        });
      }
    }
  }

  await enrichStudentsOnDocs([invoiceDoc, ...paymentDocs, ...refundDocs].filter(Boolean));

  // Build normalized A/B/C trace nodes + Invoice -> Payments -> Refunds relationship graph
  const formattedInvoice = invoiceDoc
    ? {
        _id: String(invoiceDoc._id),
        invoiceReference: invoiceDoc.invoiceNumber,
        invoiceNumber: invoiceDoc.invoiceNumber,
        student: invoiceDoc.studentInfo,
        invoiceDate: invoiceDoc.issuedDate || invoiceDoc.createdAt,
        dueDate: invoiceDoc.dueDate || null,
        invoiceAmount: invoiceDoc.totalAmount,
        amountPaid: invoiceDoc.amountPaid,
        amountRefunded: invoiceDoc.amountRefunded,
        balanceDue: invoiceDoc.balanceDue,
        status: invoiceDoc.status,
        program: invoiceDoc.program || null,
        branch: invoiceDoc.branch || null,
      }
    : null;

  const formattedRefunds = refundDocs.map((r) => {
    const linkedPay = r.payment ? paymentById.get(String(r.payment)) : null;
    return {
      _id: String(r._id),
      refundReference: r.refundId,
      refundId: r.refundId,
      originalInvoiceId: r.invoice ? String(r.invoice) : null,
      originalInvoiceReference:
        r.invoice && invoiceDoc && String(r.invoice) === String(invoiceDoc._id)
          ? invoiceDoc.invoiceNumber
          : r.invoice
            ? String(r.invoice)
            : null,
      originalPaymentId: r.payment ? String(r.payment) : null,
      originalPaymentReference: linkedPay ? linkedPay.transactionId : null,
      student: r.studentInfo,
      refundDate: r.processedAt || r.createdAt,
      refundAmount: r.amount,
      refundReason: r.reason,
      refundStatus: r.status,
      processedBy: r.processedBy || null,
    };
  });

  const refundsByPaymentId = new Map();
  const unlinkedRefunds = [];
  for (const fr of formattedRefunds) {
    if (fr.originalPaymentId && paymentById.has(fr.originalPaymentId)) {
      const list = refundsByPaymentId.get(fr.originalPaymentId) || [];
      list.push(fr);
      refundsByPaymentId.set(fr.originalPaymentId, list);
    } else {
      unlinkedRefunds.push(fr);
    }
  }

  const formattedPayments = paymentDocs.map((p) => ({
    _id: String(p._id),
    paymentReference: p.transactionId,
    transactionId: p.transactionId,
    relatedInvoiceId: p.invoice ? String(p.invoice) : null,
    relatedInvoiceReference:
      p.invoice && invoiceDoc && String(p.invoice) === String(invoiceDoc._id)
        ? invoiceDoc.invoiceNumber
        : p.invoice
          ? String(p.invoice)
          : null,
    student: p.studentInfo,
    paymentDate: p.paidAt || p.createdAt,
    paymentAmount: p.amount,
    currency: p.currency || 'AED',
    paymentMethod: p.paymentMethod,
    provider: p.provider || 'Manual',
    approvalCode: p.approvalCode || '',
    paymentStatus: p.status,
    refunds: refundsByPaymentId.get(String(p._id)) || [],
  }));

  const rootReference =
    resolvedType === 'invoice'
      ? rootDoc.invoiceNumber
      : resolvedType === 'payment'
        ? rootDoc.transactionId
        : rootDoc.refundId;

  // Record read-only access audit log non-blockingly
  try {
    await TransactionTraceAuditLog.create({
      rootType: resolvedType,
      rootId: rootDoc._id,
      reference: rootReference,
      accessedBy: req.user._id || req.user.id,
      roleSlug: req.user.role?.slug || '',
      integrityIssueCount: issues.length,
    });
  } catch {
    // Non-blocking audit log
  }

  sendResponse(res, 200, 'Transaction traceability graph retrieved successfully', {
    rootType: resolvedType,
    rootId: String(rootDoc._id),
    rootReference,
    invoice: formattedInvoice,
    payments: formattedPayments,
    refunds: formattedRefunds,
    graph: {
      invoice: formattedInvoice,
      payments: formattedPayments,
      unlinkedRefunds,
    },
    integrity: {
      status: issues.length === 0 ? 'CONSISTENT' : 'WARNINGS_DETECTED',
      issueCount: issues.length,
      issues,
    },
    summary: {
      paymentCount: formattedPayments.length,
      refundCount: formattedRefunds.length,
      totalPaymentsRecorded: formattedPayments.reduce((s, p) => s + Number(p.paymentAmount || 0), 0),
      totalRefundsRecorded: formattedRefunds.reduce((s, r) => s + Number(r.refundAmount || 0), 0),
    },
  });
});

/**
 * GET /api/v1/transaction-traceability/audit-logs
 */
exports.getTraceAuditLogs = catchAsync(async (req, res) => {
  const logs = await TransactionTraceAuditLog.find({})
    .populate('accessedBy', 'fullName firstName lastName email')
    .sort({ accessedAt: -1 })
    .limit(50)
    .lean();

  sendResponse(res, 200, 'Transaction traceability audit logs retrieved', { auditLogs: logs });
});
