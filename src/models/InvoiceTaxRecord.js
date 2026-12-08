const mongoose = require('mongoose');

/**
 * InvoiceTaxRecord Schema (Strict Addition-Only)
 * Preserves an isolated historical tax application snapshot per invoice without
 * modifying the existing Invoice collection schema, ensuring future tax edits
 * never retroactively mutate historical invoices.
 */
const invoiceTaxRecordSchema = new mongoose.Schema(
  {
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      required: true,
    },
    invoiceNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    taxConfiguration: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxConfiguration',
      default: null,
    },
    taxCode: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    taxName: {
      type: String,
      trim: true,
      default: '',
    },
    taxType: {
      type: String,
      trim: true,
      default: '',
    },
    taxRate: {
      type: Number,
      required: true,
      min: 0,
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
    discount: {
      type: Number,
      default: 0,
      min: 0,
    },
    taxableAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    taxAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    isExempt: {
      type: Boolean,
      default: false,
    },
    exemptionReason: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    itemTaxSnapshots: [
      {
        item: { type: String, trim: true, default: '' },
        taxConfiguration: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'TaxConfiguration',
          default: null,
        },
        taxCode: { type: String, trim: true, default: '' },
        taxName: { type: String, trim: true, default: '' },
        taxType: { type: String, trim: true, default: '' },
        taxableAmount: { type: Number, default: 0 },
        taxRate: { type: Number, default: 0 },
        taxAmount: { type: Number, default: 0 },
        isExempt: { type: Boolean, default: false },
      },
    ],
    appliedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    appliedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
    collection: 'invoice_tax_records',
  }
);

invoiceTaxRecordSchema.index({ invoice: 1, appliedAt: -1 });
invoiceTaxRecordSchema.index({ taxConfiguration: 1, appliedAt: -1 });
invoiceTaxRecordSchema.index({ invoiceNumber: 1 });

module.exports = mongoose.model('InvoiceTaxRecord', invoiceTaxRecordSchema);
