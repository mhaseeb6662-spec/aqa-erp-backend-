const mongoose = require('mongoose');

const refundDocumentSchema = new mongoose.Schema(
  {
    documentNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    refund: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Refund',
      required: true,
      index: true,
    },
    refundId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      default: null,
    },
    invoiceNumber: {
      type: String,
      default: '',
      trim: true,
    },
    payment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PaymentTransaction',
      default: null,
    },
    paymentTransactionId: {
      type: String,
      default: '',
      trim: true,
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
    version: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    isLatest: {
      type: Boolean,
      default: true,
      index: true,
    },
    fileName: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    storageRelativePath: {
      type: String,
      required: true,
      trim: true,
    },
    mimeType: {
      type: String,
      default: 'application/pdf',
    },
    fileSize: {
      type: Number,
      required: true,
      min: 1,
    },
    sha256Checksum: {
      type: String,
      required: true,
      trim: true,
    },
    snapshot: {
      companyName: { type: String, default: '' },
      documentTitle: { type: String, default: 'OFFICIAL REFUND VOUCHER' },
      studentName: { type: String, default: '' },
      studentId: { type: String, default: '' },
      invoiceReference: { type: String, default: '' },
      paymentReference: { type: String, default: '' },
      refundDate: { type: Date, default: null },
      refundAmount: { type: Number, default: 0 },
      currency: { type: String, default: 'AED' },
      refundReason: { type: String, default: '' },
      refundStatus: { type: String, default: '' },
      authorizedRemarks: { type: String, default: '' },
    },
    generatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    generatedAt: {
      type: Date,
      default: Date.now,
    },
    downloadCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastDownloadedAt: {
      type: Date,
      default: null,
    },
    lastDownloadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  { timestamps: true }
);

refundDocumentSchema.index({ refund: 1, version: -1 });
refundDocumentSchema.index({ refund: 1, isLatest: 1 });

module.exports = mongoose.model('RefundDocument', refundDocumentSchema);
