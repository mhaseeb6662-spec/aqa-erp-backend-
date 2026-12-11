const mongoose = require('mongoose');

/**
 * LeadPaymentReference Schema (Strict Addition-Only)
 * Explicit association linking an existing Lead to its Customer/Student/Invoice records
 * without modifying Lead, Customer, or Invoice collections.
 */
const leadPaymentReferenceSchema = new mongoose.Schema(
  {
    lead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: true,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      default: undefined,
    },
    invoiceNumber: {
      type: String,
      uppercase: true,
      trim: true,
      default: '',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    linkedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    collection: 'lead_payment_references',
  }
);

leadPaymentReferenceSchema.index({ invoice: 1 }, { unique: true, sparse: true });
leadPaymentReferenceSchema.index({ lead: 1 });
leadPaymentReferenceSchema.index({ customer: 1, student: 1 });

module.exports = mongoose.model('LeadPaymentReference', leadPaymentReferenceSchema);
