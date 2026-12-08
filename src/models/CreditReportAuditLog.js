const mongoose = require('mongoose');

const REPORT_TYPES = [
  'CREDIT_SUMMARY_EXCEL',
  'CREDIT_HISTORY_EXCEL',
  'STUDENT_STATEMENT_PDF',
  'STUDENT_STATEMENT_DOWNLOAD',
];

/**
 * CreditReportAuditLog Schema (Strict Addition-Only Module)
 * Tracks every export / download of Credit Wallet Reports and Student Credit Statements.
 */
const creditReportAuditLogSchema = new mongoose.Schema(
  {
    reportType: {
      type: String,
      enum: REPORT_TYPES,
      required: true,
    },
    format: {
      type: String,
      enum: ['xls', 'xlsx', 'csv', 'pdf'],
      required: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      default: null,
    },
    wallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditWallet',
      default: null,
    },
    filtersUsed: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    recordCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    exportedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    exportedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'credit_report_audit_logs',
  }
);

creditReportAuditLogSchema.index({ reportType: 1, exportedAt: -1 });
creditReportAuditLogSchema.index({ exportedBy: 1, exportedAt: -1 });
creditReportAuditLogSchema.index({ student: 1, exportedAt: -1 });

module.exports = mongoose.model('CreditReportAuditLog', creditReportAuditLogSchema);
module.exports.REPORT_TYPES = REPORT_TYPES;
