const mongoose = require('mongoose');

function blockMutation(next) {
  next(new Error('Lead payment status audit records are immutable and cannot be altered or deleted.'));
}

/**
 * LeadPaymentStatusAudit Schema (Strict Addition-Only)
 * Immutable audit trail capturing automated Lead status transitions triggered
 * strictly by verified payment events.
 */
const leadPaymentStatusAuditSchema = new mongoose.Schema(
  {
    lead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: true,
      immutable: true,
    },
    leadName: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    previousLeadStatus: {
      type: String,
      required: true,
      immutable: true,
    },
    newLeadStatus: {
      type: String,
      required: true,
      immutable: true,
    },
    eventType: {
      type: String,
      required: true,
      immutable: true,
    },
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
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
    paymentTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PaymentTransaction',
      default: null,
      immutable: true,
    },
    paymentReference: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    paymentConfirmationSource: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
    },
    updatedDate: {
      type: Date,
      default: Date.now,
      required: true,
      immutable: true,
    },
    updatedByOrAutomationRef: {
      type: String,
      required: true,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'lead_payment_status_audits',
  }
);

leadPaymentStatusAuditSchema.index({ lead: 1, updatedDate: -1 });
leadPaymentStatusAuditSchema.index({ paymentReference: 1 });

leadPaymentStatusAuditSchema.pre('updateOne', blockMutation);
leadPaymentStatusAuditSchema.pre('updateMany', blockMutation);
leadPaymentStatusAuditSchema.pre('findOneAndUpdate', blockMutation);
leadPaymentStatusAuditSchema.pre('deleteOne', blockMutation);
leadPaymentStatusAuditSchema.pre('deleteMany', blockMutation);
leadPaymentStatusAuditSchema.pre('findOneAndDelete', blockMutation);

module.exports = mongoose.model('LeadPaymentStatusAudit', leadPaymentStatusAuditSchema);
