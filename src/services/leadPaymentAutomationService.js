const crypto = require('crypto');
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const Customer = require('../models/Customer');
const User = require('../models/User');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const Activity = require('../models/Activity');
const LeadPaymentStatusMapping = require('../models/LeadPaymentStatusMapping');
const LeadPaymentReference = require('../models/LeadPaymentReference');
const LeadPaymentStatusAudit = require('../models/LeadPaymentStatusAudit');
const LeadPaymentEventLog = require('../models/LeadPaymentEventLog');

let listenerRegistered = false;

/**
 * Classifies an incoming payment event strictly according to verified state.
 * Never treats payment links, pending, or failed statuses as confirmed payments.
 */
function classifyPaymentEvent({ eventType, status }) {
  const rawType = String(eventType || '').trim().toLowerCase();
  const rawStatus = String(status || '').trim().toLowerCase();

  if (
    rawType.includes('link') ||
    rawStatus === 'method selected' ||
    rawStatus === 'link_created' ||
    rawStatus === 'awaiting_payment'
  ) {
    return { normalizedType: 'LINK_ONLY', outcomeIfIgnored: 'IGNORED_LINK_ONLY' };
  }

  if (rawStatus === 'pending' || rawStatus === 'processing' || rawStatus === 'initiated') {
    return { normalizedType: 'PENDING', outcomeIfIgnored: 'IGNORED_PENDING' };
  }

  if (
    rawStatus === 'failed' ||
    rawStatus === 'declined' ||
    rawStatus === 'cancelled' ||
    rawStatus === 'expired' ||
    rawStatus === 'error'
  ) {
    return { normalizedType: 'FAILED', outcomeIfIgnored: 'IGNORED_FAILED' };
  }

  if (
    rawType === 'payment_reversed' ||
    rawStatus === 'reversed' ||
    rawStatus === 'chargeback' ||
    rawStatus === 'voided'
  ) {
    return { normalizedType: 'PAYMENT_REVERSED', outcomeIfIgnored: null };
  }

  if (
    rawType === 'payment_refunded' ||
    rawStatus === 'refunded' ||
    rawStatus === 'partially refunded' ||
    rawStatus === 'processed_refund'
  ) {
    return { normalizedType: 'PAYMENT_REFUNDED', outcomeIfIgnored: null };
  }

  if (
    rawType === 'payment_confirmed' ||
    rawStatus === 'completed' ||
    rawStatus === 'confirmed' ||
    rawStatus === 'settled' ||
    rawStatus === 'paid' ||
    rawStatus === 'success'
  ) {
    return { normalizedType: 'PAYMENT_CONFIRMED', outcomeIfIgnored: null };
  }

  return { normalizedType: 'IGNORED_UNKNOWN', outcomeIfIgnored: 'IGNORED_PENDING' };
}

/**
 * Resolves the exact Lead associated with a payment / invoice / customer / paymentLink.
 * Never guesses across ambiguous leads or updates unrelated leads.
 */
async function resolveAssociatedLead({ invoice, paymentTransaction, customerId, studentId, leadId }) {
  if (leadId && mongoose.isValidObjectId(leadId)) {
    const directLeadById = await Lead.findById(leadId);
    if (directLeadById) return directLeadById;
  }

  // 1. Explicit LeadPaymentReference by invoice or paymentTransaction
  if (invoice?._id) {
    const byInv = await LeadPaymentReference.findOne({ invoice: invoice._id }).lean();
    if (byInv?.lead) {
      const lead = await Lead.findById(byInv.lead);
      if (lead) return lead;
    }
  }
  if (paymentTransaction?._id) {
    const byPay = await LeadPaymentReference.findOne({
      paymentTransaction: paymentTransaction._id,
    }).lean();
    if (byPay?.lead) {
      const lead = await Lead.findById(byPay.lead);
      if (lead) return lead;
    }
  }

  const candidateEntityIds = [
    ...new Set(
      [
        paymentTransaction?.customer?._id || paymentTransaction?.customer,
        invoice?.customer?._id || invoice?.customer,
        invoice?.student?._id || invoice?.student,
        customerId,
        studentId,
      ]
        .filter(Boolean)
        .map(String)
    ),
  ];

  // 2. Explicit LeadPaymentReference by customer / student
  if (candidateEntityIds.length > 0) {
    const byEntity = await LeadPaymentReference.findOne({
      $or: [
        { customer: { $in: candidateEntityIds } },
        { student: { $in: candidateEntityIds } },
      ],
    }).lean();
    if (byEntity?.lead) {
      const lead = await Lead.findById(byEntity.lead);
      if (lead) return lead;
    }

    // 3. Direct Customer.originalLead or Lead.convertedToCustomer link
    const directLead = await Lead.findOne({
      convertedToCustomer: { $in: candidateEntityIds },
    });
    if (directLead) return directLead;

    const customers = await Customer.find({
      _id: { $in: candidateEntityIds },
      originalLead: { $ne: null },
    })
      .select('originalLead')
      .lean();
    for (const c of customers) {
      const l = await Lead.findById(c.originalLead);
      if (l) return l;
    }

    // 4. Unique unambiguous exact email or phone match from User/Customer -> Customer/Lead
    const [users, custDocs] = await Promise.all([
      User.find({ _id: { $in: candidateEntityIds } }).select('email phone').lean(),
      Customer.find({ _id: { $in: candidateEntityIds } }).select('email phone originalLead').lean(),
    ]);
    const emails = [
      ...new Set(
        [...users, ...custDocs]
          .map((x) => (x.email ? String(x.email).trim().toLowerCase() : ''))
          .filter(Boolean)
      ),
    ];
    if (emails.length > 0) {
      const emailLeads = await Lead.find({ email: { $in: emails } });
      if (emailLeads.length === 1) {
        return emailLeads[0];
      }
    }
  }

  return null;
}

/**
 * Core idempotent automation processor for verified payment events.
 */
async function processVerifiedPaymentEvent({
  provider = 'VerifiedPaymentEvent',
  eventType = '',
  status = '',
  paymentTransaction = null,
  refund = null,
  invoice = null,
  paymentReference = '',
  invoiceReference = '',
  customerId = null,
  studentId = null,
  leadId = null,
  signatureVerified = true,
  triggeredByUserId = null,
}) {
  const effectivePayRef =
    paymentReference ||
    paymentTransaction?.transactionId ||
    paymentTransaction?.providerTransactionId ||
    refund?.refundId ||
    '';

  const effectiveInvRef =
    invoiceReference ||
    invoice?.invoiceNumber ||
    '';

  const classified = classifyPaymentEvent({ eventType, status });
  const idempotencyKey = `${provider}:${classified.normalizedType}:${effectivePayRef || invoice?._id || 'NONE'}:${effectiveInvRef}`;

  // Duplicate / Idempotency guard (never process same confirmed/refunded/reversed event twice)
  const existingAudit = await LeadPaymentStatusAudit.findOne({ idempotencyKey }).lean();
  const existingSuccessEvent = await LeadPaymentEventLog.findOne({
    idempotencyKey,
    outcome: 'UPDATED',
  }).lean();

  if (existingAudit || existingSuccessEvent) {
    const dupLog = await LeadPaymentEventLog.create({
      idempotencyKey,
      provider,
      eventType: classified.normalizedType,
      rawStatus: String(status || ''),
      signatureVerified,
      outcome: 'IGNORED_DUPLICATE',
      lead: existingAudit?.lead || existingSuccessEvent?.lead || null,
      invoiceReference: effectiveInvRef,
      paymentReference: effectivePayRef,
      reason: 'Duplicate payment event suppressed via idempotency guard.',
      processedAt: new Date(),
    });
    return { updated: false, outcome: 'IGNORED_DUPLICATE', eventLog: dupLog };
  }

  // Non-confirming events (link created, pending, failed) MUST NOT trigger status changes
  if (classified.outcomeIfIgnored) {
    const ignoredLog = await LeadPaymentEventLog.create({
      idempotencyKey,
      provider,
      eventType: classified.normalizedType,
      rawStatus: String(status || ''),
      signatureVerified,
      outcome: classified.outcomeIfIgnored,
      invoiceReference: effectiveInvRef,
      paymentReference: effectivePayRef,
      reason: `Event status "${status || eventType}" is non-confirming and does not update lead status.`,
      processedAt: new Date(),
    });
    return { updated: false, outcome: classified.outcomeIfIgnored, eventLog: ignoredLog };
  }

  // Resolve Invoice if only ID/reference was present
  let resolvedInvoice = invoice;
  if (!resolvedInvoice && paymentTransaction?.invoice) {
    resolvedInvoice = await Invoice.findById(paymentTransaction.invoice).lean();
  }
  if (!resolvedInvoice && effectiveInvRef) {
    resolvedInvoice = await Invoice.findOne({
      invoiceNumber: String(effectiveInvRef).trim().toUpperCase(),
    }).lean();
  }

  const finalInvRef = effectiveInvRef || resolvedInvoice?.invoiceNumber || '';

  // Resolve exact linked Lead
  const lead = await resolveAssociatedLead({
    invoice: resolvedInvoice,
    paymentTransaction,
    customerId,
    studentId,
    leadId,
  });

  if (!lead) {
    const noLeadLog = await LeadPaymentEventLog.create({
      idempotencyKey,
      provider,
      eventType: classified.normalizedType,
      rawStatus: String(status || ''),
      signatureVerified,
      outcome: 'SKIPPED_NO_LEAD',
      invoiceReference: finalInvRef,
      paymentReference: effectivePayRef,
      reason: 'No unambiguous associated Lead found for this payment/invoice.',
      processedAt: new Date(),
    });
    return { updated: false, outcome: 'SKIPPED_NO_LEAD', eventLog: noLeadLog };
  }

  // Look up administrator-approved mapping for this eventType & current lead.stage
  const activeMappings = await LeadPaymentStatusMapping.find({
    eventType: classified.normalizedType,
    isActive: true,
  })
    .sort({ createdAt: -1 })
    .lean();

  if (activeMappings.length === 0) {
    const noMapLog = await LeadPaymentEventLog.create({
      idempotencyKey,
      provider,
      eventType: classified.normalizedType,
      rawStatus: String(status || ''),
      signatureVerified,
      outcome: 'SKIPPED_NO_MAPPING',
      lead: lead._id,
      invoiceReference: finalInvRef,
      paymentReference: effectivePayRef,
      reason: `No administrator-approved status mapping configured for ${classified.normalizedType}.`,
      processedAt: new Date(),
    });
    return { updated: false, outcome: 'SKIPPED_NO_MAPPING', eventLog: noMapLog };
  }

  const matchingMapping = activeMappings.find(
    (m) => !m.fromStages || m.fromStages.length === 0 || m.fromStages.includes(lead.stage)
  );

  if (!matchingMapping) {
    const ineligibleLog = await LeadPaymentEventLog.create({
      idempotencyKey,
      provider,
      eventType: classified.normalizedType,
      rawStatus: String(status || ''),
      signatureVerified,
      outcome: 'SKIPPED_STAGE_NOT_ELIGIBLE',
      lead: lead._id,
      invoiceReference: finalInvRef,
      paymentReference: effectivePayRef,
      reason: `Lead current stage "${lead.stage}" is not in configured source stages.`,
      processedAt: new Date(),
    });
    return { updated: false, outcome: 'SKIPPED_STAGE_NOT_ELIGIBLE', eventLog: ineligibleLog };
  }

  const previousStage = lead.stage;
  const targetStage = matchingMapping.targetStage;

  // Perform atomic stage update on Lead (only touching stage without rewriting CRM workflows)
  await Lead.updateOne({ _id: lead._id }, { $set: { stage: targetStage } });

  const automationRef = `AUTO-LEAD-PAY-${Date.now().toString().slice(-6)}-${crypto
    .randomBytes(2)
    .toString('hex')
    .toUpperCase()}`;

  let auditLog;
  try {
    auditLog = await LeadPaymentStatusAudit.create({
      lead: lead._id,
      leadName: lead.fullName,
      previousLeadStatus: previousStage,
      newLeadStatus: targetStage,
      eventType: classified.normalizedType,
      invoice: resolvedInvoice?._id || null,
      invoiceReference: finalInvRef,
      paymentTransaction: paymentTransaction?._id || null,
      paymentReference: effectivePayRef || 'VERIFIED-PAYMENT',
      paymentConfirmationSource: provider,
      idempotencyKey,
      updatedDate: new Date(),
      updatedByOrAutomationRef: triggeredByUserId
        ? `${automationRef} (TriggeredBy:${triggeredByUserId})`
        : automationRef,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return { updated: false, outcome: 'IGNORED_DUPLICATE' };
    }
    throw err;
  }

  // Record CRM timeline Activity cleanly (non-blocking)
  await Activity.create({
    entityType: 'lead',
    entityId: lead._id,
    type: 'stage_change',
    description: `Lead status automatically updated from "${previousStage}" to "${targetStage}" after verified ${classified.normalizedType} (${effectivePayRef || finalInvRef}, source: ${provider}).`,
    performedBy: triggeredByUserId || null,
  }).catch(() => {});

  const eventLog = await LeadPaymentEventLog.create({
    idempotencyKey,
    provider,
    eventType: classified.normalizedType,
    rawStatus: String(status || ''),
    signatureVerified,
    outcome: 'UPDATED',
    lead: lead._id,
    invoiceReference: finalInvRef,
    paymentReference: effectivePayRef,
    reason: `Lead transitioned ${previousStage} -> ${targetStage}`,
    processedAt: new Date(),
  });

  return {
    updated: true,
    outcome: 'UPDATED',
    previousStage,
    newStage: targetStage,
    auditLog,
    eventLog,
  };
}

/**
 * Attaches non-invasive post-save Mongoose listeners to PaymentTransaction and Refund
 * so genuine confirmed/refunded transactions created through existing ERP flows
 * automatically evaluate lead status mappings without rewriting existing controllers.
 */
function registerLeadPaymentEventListeners() {
  if (listenerRegistered) return;
  listenerRegistered = true;

  PaymentTransaction.schema.post('save', function (doc) {
    if (!doc) return;
    const st = String(doc.status || '');
    if (!['Completed', 'Refunded', 'Partially Refunded', 'Pending', 'Failed'].includes(st)) {
      return;
    }
    setImmediate(() => {
      processVerifiedPaymentEvent({
        provider: doc.provider || 'ERP Payment',
        status: st,
        paymentTransaction: doc,
        paymentReference: doc.transactionId,
        customerId: doc.customer,
        signatureVerified: true,
      }).catch((err) => {
        console.warn('[LeadPaymentAutomation] Async PaymentTransaction listener error:', err.message);
      });
    });
  });

  Refund.schema.post('save', function (doc) {
    if (!doc || doc.status !== 'Processed') return;
    setImmediate(() => {
      processVerifiedPaymentEvent({
        provider: 'ERP Refund',
        eventType: 'PAYMENT_REFUNDED',
        status: 'Refunded',
        refund: doc,
        paymentReference: doc.refundId,
        invoice: doc.invoice ? { _id: doc.invoice } : null,
        customerId: doc.customer,
        signatureVerified: true,
        triggeredByUserId: doc.processedBy || null,
      }).catch((err) => {
        console.warn('[LeadPaymentAutomation] Async Refund listener error:', err.message);
      });
    });
  });
}

module.exports = {
  classifyPaymentEvent,
  resolveAssociatedLead,
  processVerifiedPaymentEvent,
  registerLeadPaymentEventListeners,
};
