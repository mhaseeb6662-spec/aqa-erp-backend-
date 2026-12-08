const mongoose = require('mongoose');

function blockMutation(next) {
  next(new Error('Lead payment event logs are immutable and cannot be modified or deleted.'));
}

/**
 * LeadPaymentEventLog Schema (Strict Addition-Only)
 * Secure, idempotent log of all verified/rejected/ignored payment events and webhooks.
 * Secrets & credentials are never persisted here.
 */
const leadPaymentEventLogSchema = new mongoose.Schema(
  {
    idempotencyKey: {
      type: String,
      required: true,
      index: true,
      immutable: true,
    },
    provider: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    eventType: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    rawStatus: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    signatureVerified: {
      type: Boolean,
      required: true,
      immutable: true,
    },
    outcome: {
      type: String,
      enum: [
        'UPDATED',
        'IGNORED_PENDING',
        'IGNORED_FAILED',
        'IGNORED_LINK_ONLY',
        'IGNORED_DUPLICATE',
        'SKIPPED_NO_LEAD',
        'SKIPPED_NO_MAPPING',
        'SKIPPED_STAGE_NOT_ELIGIBLE',
        'REJECTED_INVALID_SIGNATURE',
      ],
      required: true,
      immutable: true,
    },
    lead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      default: null,
      immutable: true,
    },
    invoiceReference: {
      type: String,
      uppercase: true,
      trim: true,
      default: '',
      immutable: true,
    },
    paymentReference: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    reason: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    processedAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'lead_payment_event_logs',
  }
);

leadPaymentEventLogSchema.pre('updateOne', blockMutation);
leadPaymentEventLogSchema.pre('updateMany', blockMutation);
leadPaymentEventLogSchema.pre('findOneAndUpdate', blockMutation);
leadPaymentEventLogSchema.pre('deleteOne', blockMutation);
leadPaymentEventLogSchema.pre('deleteMany', blockMutation);
leadPaymentEventLogSchema.pre('findOneAndDelete', blockMutation);

module.exports = mongoose.model('LeadPaymentEventLog', leadPaymentEventLogSchema);
