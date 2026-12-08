const mongoose = require('mongoose');

const CREDIT_TRANSACTION_TYPES = ['CREDIT_ADDED', 'CREDIT_USED', 'CREDIT_ADJUSTMENT', 'REVERSAL'];
const TRANSACTION_STATUSES = ['POSTED', 'REVERSED'];

function toCents(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100);
}

function fromCents(cents) {
  return Math.round(Number(cents) || 0) / 100;
}

/**
 * CreditTransaction Schema (Strict Addition-Only Module)
 * Immutable financial ledger table (`credit_transactions`) storing credit additions
 * to student credit wallets. Previous balances and transactions are never silently overwritten.
 */
const creditTransactionSchema = new mongoose.Schema(
  {
    transactionId: {
      type: String,
      required: [true, 'Transaction ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 60,
      immutable: true,
    },
    wallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditWallet',
      required: [true, 'Wallet reference is required'],
      immutable: true,
    },
    walletCode: {
      type: String,
      required: [true, 'Wallet ID snapshot is required'],
      uppercase: true,
      trim: true,
      maxlength: 40,
      immutable: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Student ID reference is required'],
      immutable: true,
    },
    transactionType: {
      type: String,
      enum: CREDIT_TRANSACTION_TYPES,
      default: 'CREDIT_ADDED',
      required: true,
      immutable: true,
    },
    creditDirection: {
      type: String,
      enum: ['CREDIT', 'DEBIT'],
      default: 'CREDIT',
      immutable: true,
    },
    creditAmount: {
      type: Number,
      required: [true, 'Credit amount is required'],
      validate: {
        validator: (v) => Number.isFinite(v) && v > 0,
        message: 'Credit amount must be strictly greater than zero',
      },
      immutable: true,
    },
    creditAdded: {
      type: Number,
      default: 0,
      min: 0,
      immutable: true,
    },
    creditUsed: {
      type: Number,
      default: 0,
      min: 0,
      immutable: true,
    },
    balanceBefore: {
      type: Number,
      required: true,
      min: 0,
      immutable: true,
    },
    balanceAfter: {
      type: Number,
      required: true,
      min: 0,
      immutable: true,
    },
    transactionDate: {
      type: Date,
      required: [true, 'Transaction date is required'],
      default: Date.now,
      immutable: true,
    },
    referenceNumber: {
      type: String,
      required: [true, 'Credit reference number is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 80,
      immutable: true,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      immutable: true,
    },
    reason: {
      type: String,
      required: [true, 'Credit reason is required'],
      trim: true,
      maxlength: 150,
      immutable: true,
    },
    reasonRef: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditReason',
      default: null,
      immutable: true,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
      immutable: true,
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
      enum: TRANSACTION_STATUSES,
      default: 'POSTED',
      immutable: true,
    },
    reversedTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditTransaction',
      default: undefined,
      immutable: true,
    },
    originalReferenceNumber: {
      type: String,
      uppercase: true,
      trim: true,
      default: '',
      maxlength: 80,
      immutable: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Created By user reference is required'],
      immutable: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'credit_transactions',
  }
);

creditTransactionSchema.pre('validate', function (next) {
  if (Number.isFinite(this.creditAmount)) {
    this.creditAmount = fromCents(toCents(this.creditAmount));
  }
  if (Number.isFinite(this.balanceBefore)) {
    this.balanceBefore = fromCents(toCents(this.balanceBefore));
  }
  if (Number.isFinite(this.balanceAfter)) {
    this.balanceAfter = fromCents(toCents(this.balanceAfter));
  }
  if (this.transactionType === 'CREDIT_USED') {
    this.creditDirection = 'DEBIT';
    this.creditAdded = 0;
    this.creditUsed = this.creditAmount || 0;
  } else if (this.transactionType === 'REVERSAL') {
    if (this.creditDirection === 'CREDIT') {
      this.creditAdded = this.creditAmount || 0;
      this.creditUsed = 0;
    } else {
      this.creditDirection = 'DEBIT';
      this.creditAdded = 0;
      this.creditUsed = this.creditAmount || 0;
    }
  } else if (this.transactionType === 'CREDIT_ADJUSTMENT' && this.creditDirection === 'DEBIT') {
    this.creditAdded = 0;
    this.creditUsed = this.creditAmount || 0;
  } else {
    this.creditDirection = 'CREDIT';
    this.creditAdded = this.creditAmount || 0;
    this.creditUsed = 0;
  }
  next();
});

// Enforce strict ledger immutability: prevent updates or deletions on credit_transactions
function rejectMutation(next) {
  next(
    new Error(
      'CreditTransaction records are immutable financial ledger entries and cannot be modified or deleted.'
    )
  );
}

creditTransactionSchema.pre('updateOne', rejectMutation);
creditTransactionSchema.pre('updateMany', rejectMutation);
creditTransactionSchema.pre('findOneAndUpdate', rejectMutation);
creditTransactionSchema.pre('replaceOne', rejectMutation);
creditTransactionSchema.pre('deleteOne', { document: false, query: true }, rejectMutation);
creditTransactionSchema.pre('deleteMany', rejectMutation);
creditTransactionSchema.pre('findOneAndDelete', rejectMutation);

creditTransactionSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
creditTransactionSchema.index({ reversedTransaction: 1 }, { unique: true, sparse: true });
creditTransactionSchema.index({ wallet: 1, transactionDate: -1, createdAt: -1 });
creditTransactionSchema.index({ student: 1, transactionDate: -1, createdAt: -1 });
creditTransactionSchema.index({ transactionType: 1, transactionDate: -1 });
creditTransactionSchema.index({ createdAt: -1 });

module.exports = mongoose.model('CreditTransaction', creditTransactionSchema);
module.exports.CREDIT_TRANSACTION_TYPES = CREDIT_TRANSACTION_TYPES;
module.exports.TRANSACTION_STATUSES = TRANSACTION_STATUSES;
module.exports.toCents = toCents;
module.exports.fromCents = fromCents;
