const mongoose = require('mongoose');

/**
 * ManualInvoiceLog Schema (Strict Addition-Only)
 * Tracks manual invoice submissions, prevents duplicate submissions via idempotencyKey
 * and submissionHash without altering the existing Invoice collection structure.
 */
const manualInvoiceLogSchema = new mongoose.Schema(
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
    idempotencyKey: {
      type: String,
      trim: true,
    },
    submissionHash: {
      type: String,
      required: true,
      index: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    program: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      default: null,
    },
    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Branch',
      default: null,
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
    taxRate: {
      type: Number,
      required: true,
      min: 0,
    },
    taxAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    discount: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    collection: 'manual_invoice_logs',
  }
);

manualInvoiceLogSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
manualInvoiceLogSchema.index({ submissionHash: 1, createdAt: -1 });
manualInvoiceLogSchema.index({ invoice: 1 }, { unique: true });

module.exports = mongoose.model('ManualInvoiceLog', manualInvoiceLogSchema);
