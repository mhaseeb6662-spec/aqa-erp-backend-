const mongoose = require('mongoose');

const PAYMENT_METHOD_STATUSES = ['Active', 'Inactive'];

/**
 * PaymentMethodConfig Schema (Strict Addition-Only)
 * Configurable payment method catalog managed by authorized administrators
 * without inventing external gateways or fake payment confirmations.
 */
const paymentMethodConfigSchema = new mongoose.Schema(
  {
    paymentMethodId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    paymentMethodName: {
      type: String,
      required: [true, 'Payment Method Name is required'],
      trim: true,
      maxlength: 120,
    },
    normalizedName: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    supportedBusinessMethod: {
      type: String,
      trim: true,
      default: '',
      maxlength: 120,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    status: {
      type: String,
      enum: PAYMENT_METHOD_STATUSES,
      default: 'Active',
    },
    adminApproved: {
      type: Boolean,
      default: true,
    },
    createdBy: {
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
    collection: 'payment_method_configs',
  }
);

paymentMethodConfigSchema.pre('validate', function (next) {
  if (this.paymentMethodName) {
    this.normalizedName = String(this.paymentMethodName).trim().toLowerCase();
  }
  if (this.paymentMethodId) {
    this.paymentMethodId = String(this.paymentMethodId).trim().toUpperCase();
  }
  next();
});

paymentMethodConfigSchema.index({ status: 1, paymentMethodName: 1 });

module.exports = mongoose.model('PaymentMethodConfig', paymentMethodConfigSchema);
module.exports.PAYMENT_METHOD_STATUSES = PAYMENT_METHOD_STATUSES;
