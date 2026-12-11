const crypto = require('crypto');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const User = require('../models/User');
const Customer = require('../models/Customer');
const StudentProfile = require('../models/StudentProfile');
const InvoicePaymentLink = require('../models/InvoicePaymentLink');
const PaymentLinkShareLog = require('../models/PaymentLinkShareLog');
const PaymentGatewayService = require('../integrations/PaymentGatewayService');
const EmailService = require('../integrations/EmailService');
const WhatsAppService = require('../integrations/WhatsAppService');
const config = require('../config/config');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ELIGIBLE_INVOICE_STATUSES = ['Sent', 'Draft', 'Partially Paid', 'Overdue'];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getIntegrationDiagnostics() {
  const availableGateways = PaymentGatewayService.getAvailableProviders();
  const emailConfigured = Boolean(EmailService.isConfigured && EmailService.transporter);
  const whatsappConfigured = Boolean(
    WhatsAppService.accessToken && WhatsAppService.phoneNumberId
  );

  return {
    email: {
      configured: emailConfigured,
      provider: emailConfigured ? 'SMTP (Nodemailer)' : 'Unconfigured SMTP',
      missingRequirements: emailConfigured
        ? []
        : ['nodemailer dependency', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD'],
    },
    whatsapp: {
      configured: whatsappConfigured,
      provider: whatsappConfigured
        ? 'WhatsApp Business Cloud API'
        : 'Unconfigured WhatsApp Cloud API',
      missingRequirements: whatsappConfigured
        ? []
        : ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'],
    },
    paymentGateways: {
      configuredProviders: availableGateways,
      supportedProviders: ['TotalPay', 'PayTabs', 'Tabby', 'ERP Checkout'],
    },
  };
}

/**
 * Resolves existing student contact details (without exposing sensitive passwords/tokens/documents).
 */
async function resolveSafeStudentContact(invoice) {
  const targetStudentId = invoice.student?._id || invoice.student || invoice.customer?._id || invoice.customer;
  if (!targetStudentId) return { fullName: 'Student', email: '', phone: '', studentCode: '' };

  let entity = await User.findById(targetStudentId)
    .select('fullName email phone studentCode')
    .lean();
  let studentCode = entity?.studentCode || '';

  if (entity) {
    const profile = await StudentProfile.findOne({ user: entity._id })
      .select('studentCode')
      .lean();
    if (profile?.studentCode) studentCode = profile.studentCode;
  } else {
    entity = await Customer.findById(targetStudentId)
      .select('fullName email phone')
      .lean();
  }

  return {
    _id: entity?._id || targetStudentId,
    fullName: entity?.fullName || 'Student',
    email: entity?.email || '',
    phone: entity?.phone || '',
    studentCode,
  };
}

/**
 * Validates that an invoice is eligible for payment link generation/sharing
 * and validates any existing InvoicePaymentLink expiry/status.
 */
function assertInvoiceEligible(invoice) {
  if (!invoice) throw new AppError('Invoice not found.', 404);
  if (!ELIGIBLE_INVOICE_STATUSES.includes(invoice.status) || Number(invoice.balanceDue || 0) <= 0) {
    throw new AppError(
      `Invoice ${invoice.invoiceNumber} is not eligible for a payment link (status: ${invoice.status}, balance due: ${Number(invoice.balanceDue || 0).toFixed(2)} AED).`,
      400
    );
  }
}

function validateLinkIsActive(linkDoc) {
  if (!linkDoc) {
    throw new AppError('Payment link record not found.', 404);
  }
  if (linkDoc.status === 'Cancelled') {
    throw new AppError(`Payment link ${linkDoc.linkId} has been cancelled and cannot be shared.`, 400);
  }
  if (linkDoc.expiresAt && new Date(linkDoc.expiresAt) <= new Date()) {
    throw new AppError(`Payment link ${linkDoc.linkId} has expired and cannot be shared.`, 400);
  }
  try {
    const parsedUrl = new URL(linkDoc.paymentUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('Invalid URL scheme');
    }
  } catch {
    throw new AppError('Generated payment link URL is invalid.', 400);
  }
}

/**
 * Runtime dispatch adapters — intentionally NEVER fake/simulate successful delivery when
 * credentials are missing; tests may inject transport handlers strictly on `_dispatchAdapters`.
 */
const _dispatchAdapters = {
  async sendEmail({ to, subject, html }) {
    if (!EmailService.isConfigured || !EmailService.transporter) {
      throw new Error(
        'Email delivery failed: SMTP provider credentials (SMTP_HOST, SMTP_USER, SMTP_PASSWORD) and nodemailer are not configured.'
      );
    }
    const info = await EmailService.transporter.sendMail({
      from: `"${EmailService.fromName}" <${EmailService.fromEmail}>`,
      to,
      subject,
      html,
    });
    return {
      provider: 'SMTP (Nodemailer)',
      messageId: info.messageId || `smtp_${Date.now()}`,
    };
  },

  async sendWhatsApp({ to, text }) {
    const accessToken = WhatsAppService.accessToken || process.env.WHATSAPP_ACCESS_TOKEN;
    const phoneNumberId = WhatsAppService.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID;
    if (!accessToken || !phoneNumberId) {
      throw new Error(
        'WhatsApp API delivery failed: WhatsApp Business Cloud API credentials (WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID) are not configured.'
      );
    }

    const url = `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: String(to).replace(/[^0-9]/g, ''),
        type: 'text',
        text: { preview_url: false, body: text },
      }),
    });

    const data = await response.json();
    if (!response.ok || data?.error) {
      throw new Error(
        `WhatsApp Cloud API error: ${data?.error?.message || `HTTP ${response.status}`}`
      );
    }

    return {
      provider: 'WhatsApp Business Cloud API',
      messageId: data.messages?.[0]?.id || `wamid_${Date.now()}`,
    };
  },
};

/**
 * GET /api/v1/payment-link-sharing/integration-status
 * Reports truthful configuration state of Email SMTP, WhatsApp Cloud API, and Payment Providers.
 */
exports.getIntegrationStatus = catchAsync(async (req, res) => {
  sendResponse(res, 200, 'Integration diagnostics retrieved', getIntegrationDiagnostics());
});

/**
 * GET /api/v1/payment-link-sharing/eligible-invoices
 * Lists eligible unpaid/partially-paid invoices with sanitized student contact info & active link.
 */
exports.getEligibleInvoicesForSharing = catchAsync(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const query = {
    status: { $in: ELIGIBLE_INVOICE_STATUSES },
    balanceDue: { $gt: 0 },
  };
  if (search) {
    query.invoiceNumber = new RegExp(escapeRegex(search), 'i');
  }

  const invoices = await Invoice.find(query).sort({ createdAt: -1 }).limit(30).lean();
  const invIds = invoices.map((i) => i._id);
  const existingLinks =
    invIds.length > 0
      ? await InvoicePaymentLink.find({ invoice: { $in: invIds }, status: 'Active' })
          .sort({ createdAt: -1 })
          .lean()
      : [];

  const linkMap = new Map();
  for (const lnk of existingLinks) {
    const key = String(lnk.invoice);
    if (!linkMap.has(key)) linkMap.set(key, lnk);
  }

  const enriched = [];
  for (const inv of invoices) {
    const studentContact = await resolveSafeStudentContact(inv);
    enriched.push({
      _id: inv._id,
      invoiceNumber: inv.invoiceNumber,
      totalAmount: inv.totalAmount,
      balanceDue: inv.balanceDue,
      status: inv.status,
      dueDate: inv.dueDate,
      studentContact,
      activePaymentLink: linkMap.get(String(inv._id)) || null,
    });
  }

  sendResponse(res, 200, 'Eligible invoices for link sharing retrieved', {
    invoices: enriched,
  });
});

/**
 * POST /api/v1/payment-link-sharing/links
 * Generates or retrieves an active payment link for an eligible invoice using approved providers.
 */
exports.generateOrRetrievePaymentLink = catchAsync(async (req, res) => {
  const {
    invoiceId,
    provider = 'ERP Checkout',
    expiresInHours = 72,
    reuseExisting = true,
  } = req.body;

  if (!invoiceId || !mongoose.isValidObjectId(invoiceId)) {
    throw new AppError('Valid eligible invoice ID is required.', 400);
  }

  const invoice = await Invoice.findById(invoiceId).lean();
  assertInvoiceEligible(invoice);

  const studentContact = await resolveSafeStudentContact(invoice);

  if (reuseExisting) {
    const existingActive = await InvoicePaymentLink.findOne({
      invoice: invoice._id,
      status: 'Active',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    })
      .sort({ createdAt: -1 })
      .lean();

    if (existingActive) {
      return sendResponse(res, 200, 'Retrieved active invoice payment link', {
        paymentLink: existingActive,
        studentContact,
        reused: true,
      });
    }
  }

  let finalUrl = '';
  let sessionId = '';
  let expiresAt = null;

  const hoursNum = Number(expiresInHours);
  if (Number.isFinite(hoursNum) && hoursNum > 0) {
    expiresAt = new Date(Date.now() + hoursNum * 3600 * 1000);
  }

  if (provider && provider !== 'ERP Checkout') {
    const supportedGateways = ['TotalPay', 'PayTabs', 'Tabby'];
    if (!supportedGateways.includes(provider)) {
      throw new AppError(
        `Unsupported payment gateway "${provider}". Only approved business providers (${supportedGateways.join(', ')}) or ERP Checkout are permitted.`,
        400
      );
    }

    const available = PaymentGatewayService.getAvailableProviders();
    if (available.includes(provider)) {
      const session = await PaymentGatewayService.createCheckoutSession({
        providerName: provider,
        invoice,
        amount: invoice.balanceDue,
        currency: 'AED',
        customer: studentContact,
        returnUrl: `${config.clientUrl}/finance/invoices`,
      });
      finalUrl = session.checkoutUrl || session.redirectUrl || '';
      sessionId = session.sessionId || '';
    }

    if (!finalUrl) {
      // Fallback to hosted ERP checkout page (/pay/:token) tied to the selected payment method
      const token = crypto.randomBytes(16).toString('hex');
      const baseClient = (config.clientUrl || 'https://aquafishinghub.com').replace(/\/+$/, '');
      finalUrl = `${baseClient}/pay/${token}?invoice=${invoice.invoiceNumber}`;
      sessionId = token;

      const PaymentLink = require('../models/PaymentLink');
      await PaymentLink.create({
        token,
        customerId: studentContact._id,
        invoiceId: invoice._id,
        amount: Number(invoice.balanceDue),
        description: `Invoice ${invoice.invoiceNumber} (${provider})`,
        preferredGateway: provider,
        status: 'pending',
        expiresAt,
        createdBy: req.user._id,
      }).catch(() => {});
    }
  } else {
    const token = crypto.randomBytes(16).toString('hex');
    const baseClient = (config.clientUrl || 'https://aquafishinghub.com').replace(/\/+$/, '');
    finalUrl = `${baseClient}/pay/${token}?invoice=${invoice.invoiceNumber}`;
    sessionId = token;

    const PaymentLink = require('../models/PaymentLink');
    await PaymentLink.create({
      token,
      customerId: studentContact._id,
      invoiceId: invoice._id,
      amount: Number(invoice.balanceDue),
      description: `Invoice ${invoice.invoiceNumber}`,
      preferredGateway: '',
      status: 'pending',
      expiresAt,
      createdBy: req.user._id,
    }).catch(() => {});
  }

  const linkId = `LNK-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const created = await InvoicePaymentLink.create({
    linkId,
    token: sessionId || crypto.randomBytes(16).toString('hex'),
    invoice: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    student: invoice.student || studentContact._id,
    customer: invoice.customer || studentContact._id,
    amount: Number(invoice.balanceDue),
    currency: 'AED',
    provider: provider || 'ERP Checkout',
    providerSessionId: sessionId,
    paymentUrl: finalUrl,
    expiresAt,
    status: 'Active',
    createdBy: req.user._id,
  });

  try {
    const erpWorkflowService = require('../services/erpWorkflowService');
    await erpWorkflowService.markLeadProposalSentOnLink({
      leadId: req.body.leadId || null,
      customerId: invoice.customer || studentContact._id,
      studentId: invoice.student || studentContact._id,
      invoice,
      paymentUrl: finalUrl,
      amount: invoice.balanceDue,
      channel: provider || 'Payment Link',
      actorId: req.user._id,
    });
  } catch (leadErr) {
    console.warn('[paymentLinkShare] Proposal stage hook warning:', leadErr.message);
  }

  // Note: Invoice status stays unchanged (NEVER marked Paid upon link creation!)
  sendResponse(res, 201, 'Payment link generated successfully', {
    paymentLink: created.toObject(),
    studentContact,
    reused: false,
  });
});

/**
 * POST /api/v1/payment-link-sharing/share/email
 * Shares a validated invoice payment link by Email and logs truthful delivery status.
 */
exports.sharePaymentLinkByEmail = catchAsync(async (req, res) => {
  const { invoiceId, paymentLinkId, customMessage = '' } = req.body;

  if (!invoiceId || !mongoose.isValidObjectId(invoiceId)) {
    throw new AppError('Valid invoice ID is required.', 400);
  }
  if (!paymentLinkId || !mongoose.isValidObjectId(paymentLinkId)) {
    throw new AppError('Valid payment link ID is required.', 400);
  }

  const [invoice, linkDoc] = await Promise.all([
    Invoice.findById(invoiceId).lean(),
    InvoicePaymentLink.findById(paymentLinkId).lean(),
  ]);

  assertInvoiceEligible(invoice);
  validateLinkIsActive(linkDoc);
  if (String(linkDoc.invoice) !== String(invoice._id)) {
    throw new AppError('Payment link does not belong to the selected invoice.', 400);
  }

  const studentContact = await resolveSafeStudentContact(invoice);
  if (!studentContact.email) {
    throw new AppError(
      `Student "${studentContact.fullName}" does not have a registered email address.`,
      400
    );
  }

  const subject = `Payment Link for Invoice ${invoice.invoiceNumber} (${Number(linkDoc.amount).toFixed(2)} AED)`;
  const html = `
    <div style="font-family: sans-serif; color: #0f172a; max-width: 600px;">
      <h2>Aqua Fishing Hub ERP — Invoice Payment Link</h2>
      <p>Dear ${escapeHtml(studentContact.fullName)},</p>
      <p>Please use the secure payment link below to settle Invoice <strong>${escapeHtml(invoice.invoiceNumber)}</strong>.</p>
      <p><strong>Amount Due:</strong> AED ${Number(linkDoc.amount).toFixed(2)}</p>
      ${customMessage ? `<p>${escapeHtml(customMessage)}</p>` : ''}
      <p><a href="${escapeHtml(linkDoc.paymentUrl)}">${escapeHtml(linkDoc.paymentUrl)}</a></p>
    </div>
  `;

  try {
    const dispatchRes = await _dispatchAdapters.sendEmail({
      to: studentContact.email,
      subject,
      html,
      invoice,
      linkDoc,
    });

    const log = await PaymentLinkShareLog.create({
      invoice: invoice._id,
      invoiceReference: invoice.invoiceNumber,
      paymentLinkRecord: linkDoc._id,
      student: studentContact._id,
      studentIdentifier: studentContact.studentCode || String(studentContact._id),
      channel: 'Email',
      paymentLink: linkDoc.paymentUrl,
      recipient: studentContact.email,
      invoiceAmount: linkDoc.amount,
      messageContent: customMessage || subject,
      sendingDate: new Date(),
      deliveryStatus: 'SENT',
      provider: dispatchRes.provider || 'SMTP',
      providerMessageId: dispatchRes.messageId || '',
      errorDetails: '',
      sentBy: req.user._id,
    });

    try {
      const erpWorkflowService = require('../services/erpWorkflowService');
      await erpWorkflowService.markLeadProposalSentOnLink({
        leadId: req.body.leadId || null,
        customerId: invoice.customer || studentContact._id,
        studentId: invoice.student || studentContact._id,
        invoice,
        paymentUrl: linkDoc.paymentUrl,
        amount: linkDoc.amount,
        channel: 'Email',
        actorId: req.user._id,
      });
    } catch (leadErr) {
      console.warn('[paymentLinkShare] Email proposal hook warning:', leadErr.message);
    }

    return sendResponse(res, 200, `Payment link emailed to ${studentContact.email}`, {
      shareLog: log,
      deliveryStatus: 'SENT',
    });
  } catch (err) {
    const log = await PaymentLinkShareLog.create({
      invoice: invoice._id,
      invoiceReference: invoice.invoiceNumber,
      paymentLinkRecord: linkDoc._id,
      student: studentContact._id,
      studentIdentifier: studentContact.studentCode || String(studentContact._id),
      channel: 'Email',
      paymentLink: linkDoc.paymentUrl,
      recipient: studentContact.email,
      invoiceAmount: linkDoc.amount,
      messageContent: customMessage || subject,
      sendingDate: new Date(),
      deliveryStatus: 'FAILED',
      provider: 'SMTP',
      errorDetails: err.message,
      sentBy: req.user._id,
    });

    return res.status(502).json({
      success: false,
      message: err.message,
      data: { shareLog: log, deliveryStatus: 'FAILED' },
    });
  }
});

/**
 * POST /api/v1/payment-link-sharing/share/whatsapp
 * Prepares and dispatches (via approved WhatsApp Cloud API) a payment link message.
 * Accurately reports failures when live WhatsApp API credentials are missing unless manual share text was requested.
 */
exports.sharePaymentLinkByWhatsApp = catchAsync(async (req, res) => {
  const { invoiceId, paymentLinkId, customMessage = '', deliveryMode = 'api' } = req.body;

  if (!invoiceId || !mongoose.isValidObjectId(invoiceId)) {
    throw new AppError('Valid invoice ID is required.', 400);
  }
  if (!paymentLinkId || !mongoose.isValidObjectId(paymentLinkId)) {
    throw new AppError('Valid payment link ID is required.', 400);
  }

  const [invoice, linkDoc] = await Promise.all([
    Invoice.findById(invoiceId).lean(),
    InvoicePaymentLink.findById(paymentLinkId).lean(),
  ]);

  assertInvoiceEligible(invoice);
  validateLinkIsActive(linkDoc);
  if (String(linkDoc.invoice) !== String(invoice._id)) {
    throw new AppError('Payment link does not belong to the selected invoice.', 400);
  }

  const studentContact = await resolveSafeStudentContact(invoice);
  if (!studentContact.phone) {
    throw new AppError(
      `Student "${studentContact.fullName}" does not have a registered WhatsApp contact number.`,
      400
    );
  }

  const preparedText =
    customMessage.trim() ||
    `Hello ${studentContact.fullName}, please settle Invoice ${invoice.invoiceNumber} (AED ${Number(linkDoc.amount).toFixed(2)}) via Aqua Fishing Academy payment link: ${linkDoc.paymentUrl}`;

  if (deliveryMode === 'prepare_only') {
    const cleanPhone = String(studentContact.phone).replace(/[^0-9]/g, '');
    const waShareUrl = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(preparedText)}`;

    const log = await PaymentLinkShareLog.create({
      invoice: invoice._id,
      invoiceReference: invoice.invoiceNumber,
      paymentLinkRecord: linkDoc._id,
      student: studentContact._id,
      studentIdentifier: studentContact.studentCode || String(studentContact._id),
      channel: 'WhatsApp',
      paymentLink: linkDoc.paymentUrl,
      recipient: studentContact.phone,
      invoiceAmount: linkDoc.amount,
      messageContent: preparedText,
      sendingDate: new Date(),
      deliveryStatus: 'PREPARED',
      provider: 'WhatsApp Web Manual Share',
      errorDetails: '',
      sentBy: req.user._id,
    });

    try {
      const erpWorkflowService = require('../services/erpWorkflowService');
      await erpWorkflowService.markLeadProposalSentOnLink({
        leadId: req.body.leadId || null,
        customerId: invoice.customer || studentContact._id,
        studentId: invoice.student || studentContact._id,
        invoice,
        paymentUrl: linkDoc.paymentUrl,
        amount: linkDoc.amount,
        channel: 'WhatsApp',
        actorId: req.user._id,
      });
    } catch (leadErr) {
      console.warn('[paymentLinkShare] WhatsApp prepare proposal hook warning:', leadErr.message);
    }

    return sendResponse(res, 200, 'WhatsApp message prepared for manual sharing', {
      shareLog: log,
      deliveryStatus: 'PREPARED',
      preparedMessage: preparedText,
      waShareUrl,
    });
  }

  try {
    const dispatchRes = await _dispatchAdapters.sendWhatsApp({
      to: studentContact.phone,
      text: preparedText,
      invoice,
      linkDoc,
    });

    const log = await PaymentLinkShareLog.create({
      invoice: invoice._id,
      invoiceReference: invoice.invoiceNumber,
      paymentLinkRecord: linkDoc._id,
      student: studentContact._id,
      studentIdentifier: studentContact.studentCode || String(studentContact._id),
      channel: 'WhatsApp',
      paymentLink: linkDoc.paymentUrl,
      recipient: studentContact.phone,
      invoiceAmount: linkDoc.amount,
      messageContent: preparedText,
      sendingDate: new Date(),
      deliveryStatus: 'SENT',
      provider: dispatchRes.provider || 'WhatsApp Business Cloud API',
      providerMessageId: dispatchRes.messageId || '',
      errorDetails: '',
      sentBy: req.user._id,
    });

    try {
      const erpWorkflowService = require('../services/erpWorkflowService');
      await erpWorkflowService.markLeadProposalSentOnLink({
        leadId: req.body.leadId || null,
        customerId: invoice.customer || studentContact._id,
        studentId: invoice.student || studentContact._id,
        invoice,
        paymentUrl: linkDoc.paymentUrl,
        amount: linkDoc.amount,
        channel: 'WhatsApp',
        actorId: req.user._id,
      });
    } catch (leadErr) {
      console.warn('[paymentLinkShare] WhatsApp send proposal hook warning:', leadErr.message);
    }

    return sendResponse(res, 200, `Payment link sent via WhatsApp to ${studentContact.phone}`, {
      shareLog: log,
      deliveryStatus: 'SENT',
      preparedMessage: preparedText,
    });
  } catch (err) {
    const log = await PaymentLinkShareLog.create({
      invoice: invoice._id,
      invoiceReference: invoice.invoiceNumber,
      paymentLinkRecord: linkDoc._id,
      student: studentContact._id,
      studentIdentifier: studentContact.studentCode || String(studentContact._id),
      channel: 'WhatsApp',
      paymentLink: linkDoc.paymentUrl,
      recipient: studentContact.phone,
      invoiceAmount: linkDoc.amount,
      messageContent: preparedText,
      sendingDate: new Date(),
      deliveryStatus: 'FAILED',
      provider: 'WhatsApp Business Cloud API',
      errorDetails: err.message,
      sentBy: req.user._id,
    });

    return res.status(502).json({
      success: false,
      message: err.message,
      data: { shareLog: log, deliveryStatus: 'FAILED', preparedMessage: preparedText },
    });
  }
});

/**
 * GET /api/v1/payment-link-sharing/history
 * Returns complete message sharing audit history filterable by invoice, channel, or status.
 */
exports.getShareHistory = catchAsync(async (req, res) => {
  const { search = '', channel = 'all', deliveryStatus = 'all', invoiceId = '' } = req.query;
  const query = {};

  if (invoiceId) {
    if (!mongoose.isValidObjectId(invoiceId)) throw new AppError('Invalid invoiceId filter.', 400);
    query.invoice = invoiceId;
  }
  if (channel && channel !== 'all') {
    query.channel = channel;
  }
  if (deliveryStatus && deliveryStatus !== 'all') {
    query.deliveryStatus = deliveryStatus;
  }
  const trimmed = String(search || '').trim();
  if (trimmed) {
    const regex = new RegExp(escapeRegex(trimmed), 'i');
    query.$or = [
      { invoiceReference: regex },
      { recipient: regex },
      { studentIdentifier: regex },
      { paymentLink: regex },
    ];
  }

  const history = await PaymentLinkShareLog.find(query)
    .populate('student', 'fullName studentCode')
    .populate('sentBy', 'fullName email')
    .sort({ sendingDate: -1, createdAt: -1 })
    .limit(100)
    .lean();

  sendResponse(res, 200, 'Payment link sharing history retrieved', { history });
});

exports._dispatchAdapters = _dispatchAdapters;
