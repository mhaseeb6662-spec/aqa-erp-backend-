const mongoose = require('mongoose');

const WALLET_STATUSES = ['Active', 'Frozen', 'Suspended', 'Closed'];

function roundMoney(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

/**
 * CreditWallet Schema (Strict Addition-Only Module)
 * Maintains one independent credit wallet per existing student (Customer),
 * without altering Customer, StudentProfile, Invoice, Payment, or Refund tables.
 */
const creditWalletSchema = new mongoose.Schema(
  {
    walletCode: {
      type: String,
      required: [true, 'Wallet ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Student reference is required'],
      unique: true, // Enforces strictly one wallet per student
    },
    availableCredit: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'Available credit balance cannot be negative'],
    },
    totalCreditAdded: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'Total credit added cannot be negative'],
    },
    totalCreditUsed: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'Total credit used cannot be negative'],
    },
    lastTransactionDate: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: WALLET_STATUSES,
      default: 'Active',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'credit_wallets',
  }
);

creditWalletSchema.pre('save', function (next) {
  this.availableCredit = roundMoney(this.availableCredit);
  this.totalCreditAdded = roundMoney(this.totalCreditAdded);
  this.totalCreditUsed = roundMoney(this.totalCreditUsed);
  next();
});

creditWalletSchema.index({ status: 1, createdAt: -1 });
creditWalletSchema.index({ availableCredit: -1 });
creditWalletSchema.index({ lastTransactionDate: -1 });

module.exports = mongoose.model('CreditWallet', creditWalletSchema);
module.exports.WALLET_STATUSES = WALLET_STATUSES;
