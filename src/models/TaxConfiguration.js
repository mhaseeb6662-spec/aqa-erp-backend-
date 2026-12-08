const mongoose = require('mongoose');

const TAX_STATUSES = ['Active', 'Inactive'];

/**
 * TaxConfiguration Schema (Strict Addition-Only)
 * Centralized administrator-managed tax configurations without hardcoded legal tax rates.
 */
const taxConfigurationSchema = new mongoose.Schema(
  {
    taxCode: {
      type: String,
      required: [true, 'Tax code is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    taxName: {
      type: String,
      required: [true, 'Tax name is required'],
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
    taxRate: {
      type: Number,
      required: [true, 'Tax rate is required'],
      min: [0, 'Tax rate cannot be negative'],
      max: [100, 'Tax rate cannot exceed 100%'],
    },
    taxType: {
      type: String,
      required: [true, 'Tax type is required'],
      trim: true,
      maxlength: 80,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    status: {
      type: String,
      enum: TAX_STATUSES,
      default: 'Active',
    },
    effectiveDate: {
      type: Date,
      default: null,
    },
    allowExemption: {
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
    collection: 'tax_configurations',
  }
);

taxConfigurationSchema.pre('validate', function (next) {
  if (this.taxName) {
    this.normalizedName = String(this.taxName).trim().toLowerCase();
  }
  if (this.taxCode) {
    this.taxCode = String(this.taxCode).trim().toUpperCase();
  }
  next();
});

taxConfigurationSchema.index({ status: 1, effectiveDate: -1 });

module.exports = mongoose.model('TaxConfiguration', taxConfigurationSchema);
module.exports.TAX_STATUSES = TAX_STATUSES;
