const mongoose = require('mongoose');

const WALLET_TXN_TYPES = ['CREDIT_ADDED', 'CREDIT_USED', 'ADJUSTMENT'];

/**
 * CreditWalletTransaction Schema (Strict Addition-Only Module)
 * Immutable ledger of credit wallet movements linked to CreditWallet & Customer.
 */
const creditWalletTransactionSchema = new mongoose.Schema(
  {
    transactionCode: {
      type: String,
      required: [true, 'Transaction code is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 50,
    },
    wallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditWallet',
      required: [true, 'Credit wallet reference is required'],
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Student reference is required'],
    },
    type: {
      type: String,
      enum: WALLET_TXN_TYPES,
      required: [true, 'Transaction type is required'],
    },
    amount: {
      type: Number,
      required: true,
      min: [0, 'Transaction amount cannot be negative'],
    },
    balanceBefore: {
      type: Number,
      required: true,
      min: 0,
    },
    balanceAfter: {
      type: Number,
      required: true,
      min: 0,
    },
    reference: {
      type: String,
      trim: true,
      default: '',
      maxlength: 120,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    transactionDate: {
      type: Date,
      default: Date.now,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'credit_wallet_transactions',
  }
);

creditWalletTransactionSchema.index({ wallet: 1, transactionDate: -1 });
creditWalletTransactionSchema.index({ student: 1, transactionDate: -1 });

module.exports = mongoose.model('CreditWalletTransaction', creditWalletTransactionSchema);
module.exports.WALLET_TXN_TYPES = WALLET_TXN_TYPES;
