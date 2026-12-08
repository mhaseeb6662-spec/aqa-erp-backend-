const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Refund = require('../models/Refund');
const RefundAuditLog = require('../models/RefundAuditLog');
const RefundDocument = require('../models/RefundDocument');
const RefundDocumentAuditLog = require('../models/RefundDocumentAuditLog');
const Customer = require('../models/Customer');
const StudentProfile = require('../models/StudentProfile');
const ParentProfile = require('../models/ParentProfile');
const { PERMISSIONS } = require('../config/rbac.constants');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');
const {
  buildRefundPdfBuffer,
  buildUniqueRefundPdfFilename,
} = require('../utils/refundPdfBuilder');

const DEFAULT_COMPANY_PROFILE = {
  name: process.env.COMPANY_NAME || 'Aqua Fishing Academy',
  portalName: process.env.ERP_NAME || 'Aqua Fishing Hub ERP',
  address: process.env.COMPANY_ADDRESS || 'Dubai Marina / United Arab Emirates',
  phone: process.env.COMPANY_PHONE || '+971 56 990 5688',
  email: process.env.COMPANY_EMAIL || 'info@aquafishingacademy.com',
  website: process.env.COMPANY_WEBSITE || 'www.aquafishingacademy.com',
  trn: process.env.COMPANY_TRN || '100482910400003',
};

function resolveStorageDir() {
  const targetDir = path.resolve(
    process.env.REFUND_PDF_STORAGE_DIR || path.join(__dirname, '../../storage/refund-pdfs')
  );
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  return targetDir;
}

function sanitizeSafePdfFilename(filename) {
  const base = path.basename(String(filename || ''));
  if (!/^[a-zA-Z0-9._-]+\.pdf$/.test(base)) {
    throw new AppError('Invalid or unsafe PDF filename reference.', 400);
  }
  return base;
}

function resolveContainedFilePath(storageDir, relativeOrBaseName) {
  const safeBase = sanitizeSafePdfFilename(relativeOrBaseName);
  const absPath = path.resolve(storageDir, safeBase);
  const normalizedBase = path.resolve(storageDir) + path.sep;
  if (!absPath.startsWith(normalizedBase)) {
    throw new AppError('Security violation: invalid document storage path.', 403);
  }
  return absPath;
}

function userHasPermission(user, perm) {
  if (!user) return false;
  if (user.role?.slug === 'super-admin') return true;
  const perms = user.role?.permissions || [];
  return perms.includes(perm);
}

function extractRequestMeta(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const ipAddress = Array.isArray(forwarded)
    ? forwarded[0]
    : String(forwarded || req.ip || '').split(',')[0].trim();
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 240);
  return { ipAddress, userAgent };
}

async function logAuditEvent(req, payload) {
  try {
    const { ipAddress, userAgent } = extractRequestMeta(req);
    await RefundDocumentAuditLog.create({
      ...payload,
      performedBy: req.user?._id || req.user?.id || null,
      performedByName: req.user?.fullName || req.user?.email || 'System User',
      performedByRole: req.user?.role?.slug || '',
      ipAddress,
      userAgent,
    });
  } catch {
    // Audit logging should remain non-blocking for read operations unless explicitly required
  }
}

async function findRefundWithRelations(refundIdOrObjectId) {
  const cleanParam = String(refundIdOrObjectId || '').trim();
  if (!cleanParam) {
    throw new AppError('Refund identifier is required.', 400);
  }

  const query = mongoose.isValidObjectId(cleanParam)
    ? { _id: cleanParam }
    : { refundId: cleanParam };

  const refund = await Refund.findOne(query)
    .populate('customer', 'fullName email phone studentCode')
    .populate('processedBy', 'fullName email')
    .populate(
      'payment',
      'transactionId amount paymentMethod currency provider gatewayReference cardLast4 paidAt status'
    )
    .populate({
      path: 'invoice',
      select: 'invoiceNumber totalAmount subtotal issuedDate branch program student customer',
      populate: [
        { path: 'student', select: 'fullName email phone studentCode' },
        { path: 'customer', select: 'fullName email phone studentCode' },
        { path: 'branch', select: 'name code address city phone email' },
        { path: 'program', select: 'title code' },
      ],
    })
    .lean();

  if (!refund) {
    throw new AppError('Refund record not found.', 404);
  }
  return refund;
}

async function verifyRefundAccess(req, refund, options = { requireStaff: false }) {
  const roleSlug = req.user?.role?.slug || '';
  const hasRefundManage = userHasPermission(req.user, PERMISSIONS.FINANCE_REFUNDS_MANAGE);
  const hasPaymentsView = userHasPermission(req.user, PERMISSIONS.FINANCE_PAYMENTS_VIEW);
  const hasReceiptsView = userHasPermission(req.user, PERMISSIONS.FINANCE_RECEIPTS_VIEW);

  const isPrivilegedStaff =
    ['super-admin', 'admin', 'finance-officer'].includes(roleSlug) || hasRefundManage;

  if (options.requireStaff && !isPrivilegedStaff) {
    await logAuditEvent(req, {
      action: 'UNAUTHORIZED_ACCESS_DENIED',
      refund: refund._id,
      refundId: refund.refundId,
      notes: 'Non-privileged user attempted staff-only refund document regeneration.',
    });
    throw new AppError('Only authorized finance staff can regenerate refund PDF documents.', 403);
  }

  if (roleSlug === 'student' || roleSlug === 'parent') {
    const uid = String(req.user._id || req.user.id);
    const candidateIds = [
      refund.customer?._id || refund.customer,
      refund.invoice?.customer?._id || refund.invoice?.customer,
      refund.invoice?.student?._id || refund.invoice?.student,
    ]
      .filter(Boolean)
      .map((id) => String(id));

    if (roleSlug === 'student') {
      if (!candidateIds.includes(uid)) {
        await logAuditEvent(req, {
          action: 'UNAUTHORIZED_ACCESS_DENIED',
          refund: refund._id,
          refundId: refund.refundId,
          notes: 'Student attempted to access another student refund PDF.',
        });
        throw new AppError('You do not have permission to access this refund PDF.', 403);
      }
      return;
    }

    const parentProfile = await ParentProfile.findOne({ user: uid }).select('children').lean();
    const childIds = (parentProfile?.children || []).map((c) => String(c));
    const allowed =
      candidateIds.includes(uid) || candidateIds.some((id) => childIds.includes(id));
    if (!allowed) {
      await logAuditEvent(req, {
        action: 'UNAUTHORIZED_ACCESS_DENIED',
        refund: refund._id,
        refundId: refund.refundId,
        notes: 'Parent attempted to access an unrelated student refund PDF.',
      });
      throw new AppError('You do not have permission to access this refund PDF.', 403);
    }
    return;
  }

  if (!isPrivilegedStaff && !hasPaymentsView && !hasReceiptsView) {
    await logAuditEvent(req, {
      action: 'UNAUTHORIZED_ACCESS_DENIED',
      refund: refund._id,
      refundId: refund.refundId,
      notes: 'User lacks required finance permissions for refund documents.',
    });
    throw new AppError('You do not have permission to access refund PDF documents.', 403);
  }
}

async function resolveStudentDetails(refund) {
  const candidateRefs = [refund.invoice?.student, refund.customer, refund.invoice?.customer].filter(
    Boolean
  );

  let studentObj = candidateRefs.find(
    (ref) => typeof ref === 'object' && (ref.fullName || ref.email || ref.studentCode)
  );

  if (!studentObj) {
    const rawId = candidateRefs.find((ref) => typeof ref !== 'object' || ref._id);
    const lookupId = typeof rawId === 'object' ? rawId._id : rawId;
    if (lookupId && mongoose.isValidObjectId(lookupId)) {
      const cust = await Customer.findById(lookupId)
        .select('fullName firstName lastName email phone')
        .lean();
      if (cust) studentObj = cust;
    }
  }

  const studentName =
    studentObj?.fullName ||
    [studentObj?.firstName, studentObj?.lastName].filter(Boolean).join(' ').trim() ||
    'Not Recorded';

  let studentCode = studentObj?.studentCode || '';
  if (!studentCode && studentObj?._id && mongoose.isValidObjectId(studentObj._id)) {
    const profile = await StudentProfile.findOne({ user: studentObj._id })
      .select('studentCode')
      .lean();
    if (profile?.studentCode) studentCode = profile.studentCode;
  }

  const studentIdDisplay = studentCode
    ? studentCode
    : studentObj?._id
      ? String(studentObj._id)
      : 'Not Assigned';

  return {
    studentName,
    studentIdDisplay,
    studentCode: studentCode || '',
    studentObjectId: studentObj?._id || null,
    studentEmail: studentObj?.email || '',
    studentPhone: studentObj?.phone || '',
  };
}

function resolveCompanyProfile(invoiceBranch) {
  return {
    name: DEFAULT_COMPANY_PROFILE.name,
    portalName: DEFAULT_COMPANY_PROFILE.portalName,
    address: invoiceBranch?.address
      ? `${invoiceBranch.address}${invoiceBranch.city ? `, ${invoiceBranch.city}` : ''}`
      : DEFAULT_COMPANY_PROFILE.address,
    phone: invoiceBranch?.phone || DEFAULT_COMPANY_PROFILE.phone,
    email: invoiceBranch?.email || DEFAULT_COMPANY_PROFILE.email,
    website: DEFAULT_COMPANY_PROFILE.website,
    trn: DEFAULT_COMPANY_PROFILE.trn,
    branchName: invoiceBranch?.name || '',
    branchCode: invoiceBranch?.code || '',
  };
}

async function resolveRefundPayload(refund) {
  const [studentInfo, auditLogs] = await Promise.all([
    resolveStudentDetails(refund),
    RefundAuditLog.find({ refund: refund._id })
      .populate('user', 'fullName email')
      .sort({ createdAt: 1 })
      .lean(),
  ]);

  const company = resolveCompanyProfile(refund.invoice?.branch);
  const authorizedBy = refund.processedBy?.fullName || '';

  const remarkParts = [];
  for (const log of auditLogs) {
    if (log.notes && !remarkParts.includes(log.notes)) {
      remarkParts.push(log.notes);
    }
  }
  const authorizedRemarks = remarkParts.join(' | ');

  const refundReference = refund.refundId || String(refund._id);
  const originalInvoiceRef = refund.invoice?.invoiceNumber || 'Not Linked';
  const originalPaymentRef = refund.payment?.transactionId || 'Not Available';
  const currency = refund.payment?.currency || 'AED';

  return {
    company,
    documentTitle: 'OFFICIAL REFUND VOUCHER',
    refundObjectId: refund._id,
    refundReference,
    studentName: studentInfo.studentName,
    studentId: studentInfo.studentIdDisplay,
    studentCode: studentInfo.studentCode,
    studentObjectId: studentInfo.studentObjectId,
    studentEmail: studentInfo.studentEmail,
    studentPhone: studentInfo.studentPhone,
    originalInvoiceRef,
    invoiceObjectId: refund.invoice?._id || null,
    originalPaymentRef,
    paymentObjectId: refund.payment?._id || null,
    paymentMethod: refund.payment?.paymentMethod || '',
    originalPaymentAmount:
      refund.payment?.amount !== undefined && refund.payment?.amount !== null
        ? Number(refund.payment.amount)
        : null,
    programTitle: refund.invoice?.program?.title || '',
    refundDate: refund.processedAt || refund.createdAt,
    refundAmount: Number(refund.amount || 0),
    currency,
    refundReason: refund.reason || 'Not Specified',
    refundStatus: refund.status || 'Unknown',
    authorizedBy,
    authorizedRemarks,
  };
}

async function createAndStoreRefundPdfDocument(req, refund, options = { forceNewVersion: false }) {
  const existingDocs = await RefundDocument.find({ refund: refund._id })
    .sort({ version: -1 })
    .lean();

  if (!options.forceNewVersion && existingDocs.length > 0) {
    const latest = existingDocs.find((d) => d.isLatest) || existingDocs[0];
    return { docRecord: latest, reused: true };
  }

  const nextVersion = existingDocs.length > 0 ? Number(existingDocs[0].version) + 1 : 1;
  const payload = await resolveRefundPayload(refund);

  const safeRefToken = String(payload.refundReference)
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toUpperCase()
    .slice(0, 24) || 'REFUND';
  const documentNumber = `RFDDOC-${safeRefToken}-V${nextVersion}`;
  const fileName = buildUniqueRefundPdfFilename(payload.refundReference, nextVersion);
  const generatedAt = new Date();

  const pdfBuffer = buildRefundPdfBuffer({
    ...payload,
    documentNumber,
    version: nextVersion,
    fileName,
    generatedAt,
  });

  const sha256Checksum = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
  const storageDir = resolveStorageDir();
  const absPath = resolveContainedFilePath(storageDir, fileName);
  fs.writeFileSync(absPath, pdfBuffer);

  if (existingDocs.length > 0) {
    await RefundDocument.updateMany({ refund: refund._id, isLatest: true }, { $set: { isLatest: false } });
  }

  const created = await RefundDocument.create({
    documentNumber,
    refund: refund._id,
    refundId: payload.refundReference,
    invoice: payload.invoiceObjectId,
    invoiceNumber: payload.originalInvoiceRef === 'Not Linked' ? '' : payload.originalInvoiceRef,
    payment: payload.paymentObjectId,
    paymentTransactionId:
      payload.originalPaymentRef === 'Not Available' ? '' : payload.originalPaymentRef,
    customer: refund.customer?._id || refund.customer || null,
    student: payload.studentObjectId,
    version: nextVersion,
    isLatest: true,
    fileName,
    storageRelativePath: fileName,
    mimeType: 'application/pdf',
    fileSize: pdfBuffer.length,
    sha256Checksum,
    snapshot: {
      companyName: payload.company.name,
      documentTitle: payload.documentTitle,
      studentName: payload.studentName,
      studentId: payload.studentId,
      invoiceReference: payload.originalInvoiceRef,
      paymentReference: payload.originalPaymentRef,
      refundDate: payload.refundDate,
      refundAmount: payload.refundAmount,
      currency: payload.currency,
      refundReason: payload.refundReason,
      refundStatus: payload.refundStatus,
      authorizedRemarks: payload.authorizedRemarks,
    },
    generatedBy: req.user?._id || req.user?.id || null,
    generatedAt,
  });

  await logAuditEvent(req, {
    action: nextVersion > 1 ? 'PDF_REGENERATED' : 'PDF_GENERATED',
    refund: refund._id,
    refundId: payload.refundReference,
    refundDocument: created._id,
    documentNumber: created.documentNumber,
    fileName: created.fileName,
    notes:
      nextVersion > 1
        ? `Regenerated refund PDF document version v${nextVersion} without overwriting prior versions.`
        : `Generated initial individual refund PDF document v1.`,
  });

  return { docRecord: created.toObject(), reused: false };
}

/**
 * GET /api/v1/refund-documents
 * Lists accessible refund records paired with their generated PDF document status.
 */
exports.listRefundsWithDocuments = catchAsync(async (req, res) => {
  const roleSlug = req.user?.role?.slug || '';
  const search = String(req.query.search || '').trim().toLowerCase();
  const statusFilter = String(req.query.status || '').trim();

  let allowedOwnerIds = null;
  const refundQuery = {};
  if (roleSlug === 'student' || roleSlug === 'parent') {
    const uid = String(req.user._id || req.user.id);
    allowedOwnerIds = new Set([uid]);
    if (roleSlug === 'parent') {
      const parentProfile = await ParentProfile.findOne({ user: uid }).select('children').lean();
      for (const cid of parentProfile?.children || []) {
        allowedOwnerIds.add(String(cid));
      }
    }
  }
  if (statusFilter && statusFilter !== 'all') {
    refundQuery.status = statusFilter;
  }

  const rawRefunds = await Refund.find(refundQuery)
    .populate('customer', 'fullName email phone studentCode')
    .populate('processedBy', 'fullName')
    .populate('payment', 'transactionId amount paymentMethod currency')
    .populate({
      path: 'invoice',
      select: 'invoiceNumber branch student customer',
      populate: [
        { path: 'student', select: 'fullName studentCode' },
        { path: 'customer', select: 'fullName studentCode' },
        { path: 'branch', select: 'name code' },
      ],
    })
    .sort({ processedAt: -1, createdAt: -1 })
    .lean();

  const refunds = allowedOwnerIds
    ? rawRefunds.filter((r) => {
        const candidates = [
          r.customer?._id || r.customer,
          r.invoice?.student?._id || r.invoice?.student,
          r.invoice?.customer?._id || r.invoice?.customer,
        ]
          .filter(Boolean)
          .map((id) => String(id));
        return candidates.some((id) => allowedOwnerIds.has(id));
      })
    : rawRefunds;

  const refundIds = refunds.map((r) => r._id);
  const docs = await RefundDocument.find({ refund: { $in: refundIds } })
    .sort({ version: -1 })
    .lean();

  const docStatsMap = new Map();
  for (const d of docs) {
    const key = String(d.refund);
    const entry = docStatsMap.get(key) || { latest: null, versions: 0, totalDownloads: 0 };
    entry.versions += 1;
    entry.totalDownloads += Number(d.downloadCount || 0);
    if (!entry.latest || d.isLatest) {
      entry.latest = d;
    }
    docStatsMap.set(key, entry);
  }

  const rows = [];
  for (const r of refunds) {
    const studentInfo = await resolveStudentDetails(r);
    const invNum = r.invoice?.invoiceNumber || '';
    const payTxn = r.payment?.transactionId || '';

    if (search) {
      const haystack = `${r.refundId || ''} ${studentInfo.studentName} ${studentInfo.studentIdDisplay} ${invNum} ${payTxn} ${r.reason || ''}`.toLowerCase();
      if (!haystack.includes(search)) continue;
    }

    const stats = docStatsMap.get(String(r._id)) || {
      latest: null,
      versions: 0,
      totalDownloads: 0,
    };

    rows.push({
      _id: r._id,
      refundId: r.refundId,
      amount: Number(r.amount || 0),
      currency: r.payment?.currency || 'AED',
      reason: r.reason || 'Not Specified',
      status: r.status,
      refundDate: r.processedAt || r.createdAt,
      studentName: studentInfo.studentName,
      studentId: studentInfo.studentIdDisplay,
      invoiceNumber: invNum || 'Not Linked',
      paymentReference: payTxn || 'Not Available',
      branchName: r.invoice?.branch?.name || '',
      processedByName: r.processedBy?.fullName || '',
      hasDocument: Boolean(stats.latest),
      latestDocument: stats.latest
        ? {
            _id: stats.latest._id,
            documentNumber: stats.latest.documentNumber,
            fileName: stats.latest.fileName,
            version: stats.latest.version,
            generatedAt: stats.latest.generatedAt,
            fileSize: stats.latest.fileSize,
          }
        : null,
      versionCount: stats.versions,
      totalDownloads: stats.totalDownloads,
    });
  }

  sendResponse(res, 200, 'Refund PDF registry retrieved successfully', {
    refunds: rows,
    company: DEFAULT_COMPANY_PROFILE,
  });
});

/**
 * GET /api/v1/refund-documents/:refundId
 * Returns authoritative DB preview payload, document versions, and audit history for one refund.
 */
exports.getRefundDocumentDetails = catchAsync(async (req, res) => {
  const refund = await findRefundWithRelations(req.params.refundId);
  await verifyRefundAccess(req, refund, { requireStaff: false });

  const [previewPayload, versions, auditLogs] = await Promise.all([
    resolveRefundPayload(refund),
    RefundDocument.find({ refund: refund._id })
      .populate('generatedBy', 'fullName email')
      .sort({ version: -1 })
      .lean(),
    RefundDocumentAuditLog.find({ refund: refund._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
  ]);

  sendResponse(res, 200, 'Refund document details retrieved successfully', {
    preview: previewPayload,
    versions,
    auditLogs,
  });
});

/**
 * POST /api/v1/refund-documents/:refundId/generate
 * Generates a unique individual refund PDF document (supports authorized regeneration).
 */
exports.generateRefundPdf = catchAsync(async (req, res) => {
  const refund = await findRefundWithRelations(req.params.refundId);
  const wantRegenerate = Boolean(req.body?.regenerate);

  await verifyRefundAccess(req, refund, { requireStaff: wantRegenerate });

  const { docRecord, reused } = await createAndStoreRefundPdfDocument(req, refund, {
    forceNewVersion: wantRegenerate,
  });

  sendResponse(
    res,
    reused ? 200 : 201,
    reused
      ? 'Existing refund PDF document retrieved cleanly'
      : wantRegenerate
        ? 'New refund PDF version regenerated successfully'
        : 'Individual refund PDF generated successfully',
    {
      document: docRecord,
      reused,
    }
  );
});

/**
 * GET /api/v1/refund-documents/:refundId/download
 * Streams verified binary PDF document for download (?mode=download) or inline preview (?mode=preview).
 */
exports.downloadRefundPdf = catchAsync(async (req, res) => {
  const refund = await findRefundWithRelations(req.params.refundId);
  await verifyRefundAccess(req, refund, { requireStaff: false });

  const mode = String(req.query.mode || 'download').toLowerCase() === 'preview' ? 'preview' : 'download';
  const requestedDocId = req.query.documentId ? String(req.query.documentId).trim() : null;

  let docRecord = null;
  if (requestedDocId) {
    if (!mongoose.isValidObjectId(requestedDocId)) {
      throw new AppError('Invalid refund document ID.', 400);
    }
    docRecord = await RefundDocument.findById(requestedDocId).lean();
    if (!docRecord || String(docRecord.refund) !== String(refund._id)) {
      await logAuditEvent(req, {
        action: 'UNAUTHORIZED_ACCESS_DENIED',
        refund: refund._id,
        refundId: refund.refundId,
        notes: 'Document reference mismatch or missing document on download attempt.',
      });
      throw new AppError('Requested PDF document does not belong to this refund.', 403);
    }
  } else {
    const result = await createAndStoreRefundPdfDocument(req, refund, {
      forceNewVersion: false,
    });
    docRecord = result.docRecord;
  }

  const storageDir = resolveStorageDir();
  const absPath = resolveContainedFilePath(storageDir, docRecord.storageRelativePath || docRecord.fileName);

  if (!fs.existsSync(absPath)) {
    throw new AppError('Stored PDF document file is missing from secure storage. Please regenerate.', 404);
  }

  const pdfBuffer = fs.readFileSync(absPath);
  const actualHash = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
  if (docRecord.sha256Checksum && actualHash !== docRecord.sha256Checksum) {
    throw new AppError('Document checksum verification failed. Please regenerate the PDF.', 409);
  }

  await Promise.all([
    RefundDocument.updateOne(
      { _id: docRecord._id },
      {
        $inc: { downloadCount: mode === 'download' ? 1 : 0 },
        $set: {
          lastDownloadedAt: new Date(),
          lastDownloadedBy: req.user?._id || req.user?.id || null,
        },
      }
    ),
    logAuditEvent(req, {
      action: mode === 'preview' ? 'PDF_PREVIEWED' : 'PDF_DOWNLOADED',
      refund: refund._id,
      refundId: docRecord.refundId,
      refundDocument: docRecord._id,
      documentNumber: docRecord.documentNumber,
      fileName: docRecord.fileName,
      notes:
        mode === 'preview'
          ? `Inline PDF preview opened (${docRecord.fileName}).`
          : `Refund PDF downloaded (${docRecord.fileName}).`,
    }),
  ]);

  const dispositionType = mode === 'preview' ? 'inline' : 'attachment';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${dispositionType}; filename="${docRecord.fileName}"`);
  res.setHeader('Content-Length', String(pdfBuffer.length));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(pdfBuffer);
});

/**
 * GET /api/v1/refund-documents/:refundId/history
 * Returns document versions and download/access history for a refund.
 */
exports.getRefundDocumentHistory = catchAsync(async (req, res) => {
  const refund = await findRefundWithRelations(req.params.refundId);
  await verifyRefundAccess(req, refund, { requireStaff: false });

  const [versions, auditLogs] = await Promise.all([
    RefundDocument.find({ refund: refund._id })
      .populate('generatedBy', 'fullName email')
      .populate('lastDownloadedBy', 'fullName email')
      .sort({ version: -1 })
      .lean(),
    RefundDocumentAuditLog.find({ refund: refund._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
  ]);

  sendResponse(res, 200, 'Refund document history retrieved successfully', {
    refundId: refund.refundId,
    versions,
    auditLogs,
  });
});
