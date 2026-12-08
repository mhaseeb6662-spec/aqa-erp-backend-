const mongoose = require('mongoose');

/**
 * TransactionTraceAuditLog Schema (Strict Addition-Only)
 * Records read-only access events when authorized users inspect Invoice -> Payment -> Refund traceability.
 */
const transactionTraceAuditLogSchema = new mongoose.Schema(
  {
    rootType: {
      type: String,
      enum: ['invoice', 'payment', 'refund'],
      required: true,
    },
    rootId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    reference: {
      type: String,
      required: true,
      trim: true,
    },
    accessedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    roleSlug: {
      type: String,
      default: '',
    },
    integrityIssueCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    accessedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'transaction_trace_audit_logs',
  }
);

transactionTraceAuditLogSchema.index({ accessedAt: -1 });
transactionTraceAuditLogSchema.index({ rootType: 1, rootId: 1, accessedAt: -1 });
transactionTraceAuditLogSchema.index({ accessedBy: 1, accessedAt: -1 });

module.exports = mongoose.model('TransactionTraceAuditLog', transactionTraceAuditLogSchema);
