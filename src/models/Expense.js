const mongoose = require('mongoose');

const EXPENSE_STATUSES = ['Recorded', 'Paid', 'Void'];
const EXPENSE_PAYMENT_METHODS = [
  '',
  'Cash',
  'Credit Card',
  'Debit Card',
  'Bank Transfer',
  'Company Card',
  'Cheque',
  'Other',
];

function roundMoney(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

/**
 * Expense Schema (Strict Addition-Only Module)
 * Independent business expenses ledger isolated from Invoices, Payments, Refunds, and Revenue.
 */
const expenseSchema = new mongoose.Schema(
  {
    expenseId: {
      type: String,
      required: [true, 'Expense ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    expenseReference: {
      type: String,
      uppercase: true,
      trim: true,
      maxlength: 80,
    },
    title: {
      type: String,
      required: [true, 'Expense title is required'],
      trim: true,
      maxlength: 200,
    },
    category: {
      type: String,
      required: [true, 'Expense category is required'],
      trim: true,
      maxlength: 120,
    },
    categoryRef: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ExpenseCategory',
      default: null,
    },
    expenseDate: {
      type: Date,
      required: [true, 'Expense date is required'],
      default: Date.now,
    },
    amount: {
      type: Number,
      required: [true, 'Expense amount is required'],
      validate: {
        validator: (v) => Number.isFinite(v) && v > 0,
        message: 'Expense amount must be strictly greater than zero',
      },
    },
    paymentMethod: {
      type: String,
      enum: EXPENSE_PAYMENT_METHODS,
      default: '',
    },
    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Branch',
      default: null,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 2000,
    },
    supportingDocument: {
      fileName: { type: String, trim: true, default: '', maxlength: 255 },
      mimeType: { type: String, trim: true, default: '', maxlength: 120 },
      fileSize: { type: Number, default: 0, min: 0 },
      fileUrl: { type: String, trim: true, default: '', maxlength: 1000 },
      dataUrl: { type: String, default: '' },
    },
    status: {
      type: String,
      enum: EXPENSE_STATUSES,
      default: 'Recorded',
    },
    isVoided: {
      type: Boolean,
      default: false,
    },
    voidReason: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    voidedAt: {
      type: Date,
      default: null,
    },
    voidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Recorded By user reference is required'],
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'expenses',
  }
);

expenseSchema.pre('validate', function (next) {
  if (Number.isFinite(this.amount)) {
    this.amount = roundMoney(this.amount);
  }
  if (this.expenseReference === '' || this.expenseReference === null) {
    this.expenseReference = undefined;
  }
  next();
});

expenseSchema.index({ expenseReference: 1 }, { unique: true, sparse: true });
expenseSchema.index({ expenseDate: -1, createdAt: -1 });
expenseSchema.index({ status: 1, expenseDate: -1 });
expenseSchema.index({ status: 1, isVoided: 1, expenseDate: -1 });
expenseSchema.index({ category: 1, expenseDate: -1 });
expenseSchema.index({ branch: 1, expenseDate: -1 });

module.exports = mongoose.model('Expense', expenseSchema);
module.exports.EXPENSE_STATUSES = EXPENSE_STATUSES;
module.exports.EXPENSE_PAYMENT_METHODS = EXPENSE_PAYMENT_METHODS;
