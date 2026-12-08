const mongoose = require('mongoose');

/**
 * CreditReason Schema (Strict Addition-Only Module)
 * Configurable reasons for adding credit to a student's wallet.
 * Allows administrators to add, rename, or toggle reasons without hardcoded financial policy lock-in.
 */
const creditReasonSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: [true, 'Reason code is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 60,
    },
    label: {
      type: String,
      required: [true, 'Reason label is required'],
      trim: true,
      maxlength: 120,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    isSystem: {
      type: Boolean,
      default: false,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'credit_reasons',
  }
);

creditReasonSchema.index({ isActive: 1, label: 1 });

module.exports = mongoose.model('CreditReason', creditReasonSchema);
