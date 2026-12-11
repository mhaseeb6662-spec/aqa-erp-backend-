const mongoose = require('mongoose');

function blockMutation(next) {
  next(new Error('Tax configuration audit logs are immutable and cannot be modified or deleted.'));
}

const TAX_AUDIT_ACTIONS = ['CREATED', 'UPDATED', 'STATUS_CHANGED', 'DELETED'];

/**
 * TaxConfigurationAuditLog Schema (Strict Addition-Only)
 * Immutable history of every change made to centralized tax configurations.
 */
const taxConfigurationAuditLogSchema = new mongoose.Schema(
  {
    taxConfiguration: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxConfiguration',
      required: true,
      immutable: true,
    },
    taxCode: {
      type: String,
      required: true,
      uppercase: true,
      immutable: true,
    },
    action: {
      type: String,
      enum: TAX_AUDIT_ACTIONS,
      required: true,
      immutable: true,
    },
    previousValues: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
      immutable: true,
    },
    updatedValues: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      immutable: true,
    },
    modificationReason: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    modifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    modifiedAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'tax_configuration_audit_logs',
  }
);

taxConfigurationAuditLogSchema.index({ taxConfiguration: 1, modifiedAt: -1 });
taxConfigurationAuditLogSchema.index({ taxCode: 1, modifiedAt: -1 });

taxConfigurationAuditLogSchema.pre('updateOne', blockMutation);
taxConfigurationAuditLogSchema.pre('updateMany', blockMutation);
taxConfigurationAuditLogSchema.pre('findOneAndUpdate', blockMutation);
taxConfigurationAuditLogSchema.pre('replaceOne', blockMutation);
taxConfigurationAuditLogSchema.pre('deleteOne', blockMutation);
taxConfigurationAuditLogSchema.pre('deleteMany', blockMutation);
taxConfigurationAuditLogSchema.pre('findOneAndDelete', blockMutation);

module.exports = mongoose.model('TaxConfigurationAuditLog', taxConfigurationAuditLogSchema);
module.exports.TAX_AUDIT_ACTIONS = TAX_AUDIT_ACTIONS;
