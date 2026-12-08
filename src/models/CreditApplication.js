const mongoose = require('mongoose');

const CREDIT_APPLICATION_STATUSES = ['APPLIED', 'REVERSED'];

/**
 * CreditApplication Schema (Strict Addition-Only Module)
 * Records student credit wallet usage against existing invoices without altering
 * PaymentTransaction, Refund, or general Student Financial Balance structures.
 */
const creditApplicationSchema = new mongoose.Schema(
  {
    applicationId: {
      type: String,
      required: [true, 'Credit Application ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 60,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Student reference is required'],
    },
    wallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditWallet',
      required: [true, 'Wallet reference is required'],
    },
    walletCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      required: [true, 'Invoice reference is required'],
    },
    invoiceNumber: {
      type: String,
      required: true,
      trim: true,
      maxlength: 60,
    },
    creditTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditTransaction',
      required: [true, 'Linked CreditTransaction reference is required'],
    },
    originalInvoiceAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    eligibleInvoiceAmountBefore: {
      type: Number,
      required: true,
      min: 0,
    },
    appliedCredit: {
      type: Number,
      required: [true, 'Applied credit amount is required'],
      validate: {
        validator: (v) => Number.isFinite(v) && v > 0,
        message: 'Applied credit must be strictly greater than zero',
      },
    },
    remainingInvoiceAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    previousWalletBalance: {
      type: Number,
      required: true,
      min: 0,
    },
    newWalletBalance: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: CREDIT_APPLICATION_STATUSES,
      default: 'APPLIED',
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
    },
    appliedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    transactionDate: {
      type: Date,
      default: Date.now,
    },
    reversedAt: {
      type: Date,
      default: null,
    },
    reversedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reversalTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditTransaction',
      default: null,
    },
    reversalReason: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
  },
  {
    timestamps: true,
    collection: 'credit_applications',
  }
);

creditApplicationSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
creditApplicationSchema.index({ invoice: 1, status: 1 });
creditApplicationSchema.index({ wallet: 1, transactionDate: -1 });
creditApplicationSchema.index({ student: 1, transactionDate: -1 });

module.exports = mongoose.model('CreditApplication', creditApplicationSchema);
module.exports.CREDIT_APPLICATION_STATUSES = CREDIT_APPLICATION_STATUSES;
