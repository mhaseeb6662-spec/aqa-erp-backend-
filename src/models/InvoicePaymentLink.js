const mongoose = require('mongoose');
const crypto = require('crypto');

const LINK_STATUSES = ['Active', 'Expired', 'Cancelled'];

/**
 * InvoicePaymentLink Schema (Strict Addition-Only)
 * Associates generated/retrieved payment links with eligible unpaid/partially-paid invoices.
 * Generating or sharing a payment link NEVER marks the invoice as Paid.
 */
const invoicePaymentLinkSchema = new mongoose.Schema(
  {
    linkId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    token: {
      type: String,
      required: true,
      unique: true,
      default: () => crypto.randomBytes(16).toString('hex'),
    },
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
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: [0.01, 'Payment link amount must be strictly positive'],
    },
    currency: {
      type: String,
      default: 'AED',
      uppercase: true,
    },
    provider: {
      type: String,
      trim: true,
      default: 'ERP Checkout',
    },
    providerSessionId: {
      type: String,
      trim: true,
      default: '',
    },
    paymentUrl: {
      type: String,
      required: true,
      trim: true,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: LINK_STATUSES,
      default: 'Active',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    collection: 'invoice_payment_links',
  }
);

invoicePaymentLinkSchema.index({ invoice: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('InvoicePaymentLink', invoicePaymentLinkSchema);
module.exports.LINK_STATUSES = LINK_STATUSES;
