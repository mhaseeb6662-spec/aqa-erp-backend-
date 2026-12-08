const mongoose = require('mongoose');

const SELECTION_STATUSES = ['Method Selected', 'Awaiting Payment', 'Cancelled'];

/**
 * PaymentMethodSelection Schema (Strict Addition-Only)
 * Records the selected payment method and references for an eligible payment request/invoice.
 * Selecting a payment method NEVER confirms receipt of funds (paymentConfirmed remains false).
 */
const paymentMethodSelectionSchema = new mongoose.Schema(
  {
    requestId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      required: [true, 'Eligible invoice reference is required'],
    },
    invoiceNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    requestedAmount: {
      type: Number,
      required: true,
      min: [0.01, 'Requested amount must be strictly positive'],
    },
    paymentMethodConfig: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PaymentMethodConfig',
      required: true,
    },
    paymentMethodId: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    paymentMethodName: {
      type: String,
      required: true,
      trim: true,
    },
    methodReference: {
      type: String,
      trim: true,
      default: '',
      maxlength: 120,
    },
    paymentTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PaymentTransaction',
      default: null,
    },
    status: {
      type: String,
      enum: SELECTION_STATUSES,
      default: 'Method Selected',
    },
    paymentConfirmed: {
      type: Boolean,
      default: false,
      immutable: true,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    selectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'payment_method_selections',
  }
);

paymentMethodSelectionSchema.index({ invoice: 1, createdAt: -1 });
paymentMethodSelectionSchema.index({ paymentMethodConfig: 1, status: 1 });
paymentMethodSelectionSchema.index({ paymentMethodId: 1 });

module.exports = mongoose.model('PaymentMethodSelection', paymentMethodSelectionSchema);
module.exports.SELECTION_STATUSES = SELECTION_STATUSES;
