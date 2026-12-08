const mongoose = require('mongoose');

function blockMutation(next) {
  next(new Error('Invoice edit audit logs are immutable and cannot be modified or deleted.'));
}

/**
 * InvoiceEditAuditLog Schema (Strict Addition-Only)
 * Immutable audit trail recording previous/updated snapshots, modifier, timestamp, and reason.
 */
const invoiceEditAuditLogSchema = new mongoose.Schema(
  {
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      required: true,
      immutable: true,
    },
    invoiceNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      immutable: true,
    },
    previousValues: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      immutable: true,
    },
    updatedValues: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      immutable: true,
    },
    changedFields: {
      type: [String],
      default: [],
      immutable: true,
    },
    financialImplications: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
      immutable: true,
    },
    modifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    modificationDate: {
      type: Date,
      default: Date.now,
      required: true,
      immutable: true,
    },
    modificationReason: {
      type: String,
      required: [true, 'Modification reason is required'],
      trim: true,
      maxlength: 1000,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'invoice_edit_audit_logs',
  }
);

invoiceEditAuditLogSchema.index({ invoice: 1, modificationDate: -1 });
invoiceEditAuditLogSchema.index({ invoiceNumber: 1, modificationDate: -1 });

invoiceEditAuditLogSchema.pre('updateOne', blockMutation);
invoiceEditAuditLogSchema.pre('updateMany', blockMutation);
invoiceEditAuditLogSchema.pre('findOneAndUpdate', blockMutation);
invoiceEditAuditLogSchema.pre('replaceOne', blockMutation);
invoiceEditAuditLogSchema.pre('deleteOne', blockMutation);
invoiceEditAuditLogSchema.pre('deleteMany', blockMutation);
invoiceEditAuditLogSchema.pre('findOneAndDelete', blockMutation);

module.exports = mongoose.model('InvoiceEditAuditLog', invoiceEditAuditLogSchema);
