const mongoose = require('mongoose');

const EXPENSE_AUDIT_ACTIONS = [
  'CREATED',
  'UPDATED',
  'CATEGORY_CHANGED',
  'AMOUNT_CHANGED',
  'VOIDED',
  'DELETED',
];

/**
 * ExpenseAuditLog Schema (Strict Addition-Only Module)
 * Immutable audit trail of expense creation, updates, category/amount changes, and voids.
 */
const expenseAuditLogSchema = new mongoose.Schema(
  {
    expense: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Expense',
      required: true,
      immutable: true,
    },
    expenseId: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      immutable: true,
    },
    action: {
      type: String,
      enum: EXPENSE_AUDIT_ACTIONS,
      required: true,
      immutable: true,
    },
    changes: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
      immutable: true,
    },
    reason: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
      immutable: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    performedAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'expense_audit_logs',
  }
);

function rejectAuditMutation(next) {
  next(
    new Error(
      'ExpenseAuditLog records are immutable historical records and cannot be modified or deleted.'
    )
  );
}

expenseAuditLogSchema.pre('updateOne', rejectAuditMutation);
expenseAuditLogSchema.pre('updateMany', rejectAuditMutation);
expenseAuditLogSchema.pre('findOneAndUpdate', rejectAuditMutation);
expenseAuditLogSchema.pre('replaceOne', rejectAuditMutation);
expenseAuditLogSchema.pre('deleteOne', { document: false, query: true }, rejectAuditMutation);
expenseAuditLogSchema.pre('deleteMany', rejectAuditMutation);
expenseAuditLogSchema.pre('findOneAndDelete', rejectAuditMutation);

expenseAuditLogSchema.index({ expense: 1, performedAt: -1 });
expenseAuditLogSchema.index({ expenseId: 1, performedAt: -1 });
expenseAuditLogSchema.index({ action: 1, performedAt: -1 });

module.exports = mongoose.model('ExpenseAuditLog', expenseAuditLogSchema);
module.exports.EXPENSE_AUDIT_ACTIONS = EXPENSE_AUDIT_ACTIONS;
