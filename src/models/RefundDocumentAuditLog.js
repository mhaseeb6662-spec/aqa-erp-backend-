const mongoose = require('mongoose');

const refundDocumentAuditLogSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      required: true,
      enum: [
        'PDF_GENERATED',
        'PDF_REGENERATED',
        'PDF_PREVIEWED',
        'PDF_DOWNLOADED',
        'UNAUTHORIZED_ACCESS_DENIED',
      ],
    },
    refund: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Refund',
      default: null,
      index: true,
    },
    refundId: {
      type: String,
      default: '',
      trim: true,
    },
    refundDocument: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'RefundDocument',
      default: null,
    },
    documentNumber: {
      type: String,
      default: '',
      trim: true,
    },
    fileName: {
      type: String,
      default: '',
      trim: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    performedByName: {
      type: String,
      default: '',
      trim: true,
    },
    performedByRole: {
      type: String,
      default: '',
      trim: true,
    },
    ipAddress: {
      type: String,
      default: '',
      trim: true,
    },
    userAgent: {
      type: String,
      default: '',
      trim: true,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
  },
  { timestamps: true }
);

refundDocumentAuditLogSchema.index({ refund: 1, createdAt: -1 });
refundDocumentAuditLogSchema.index({ performedBy: 1, createdAt: -1 });

module.exports = mongoose.model('RefundDocumentAuditLog', refundDocumentAuditLogSchema);
