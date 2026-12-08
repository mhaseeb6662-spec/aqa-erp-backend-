const express = require('express');
const creditWalletController = require('../controllers/creditWalletController');
const creditTransactionController = require('../controllers/creditTransactionController');
const creditApplicationController = require('../controllers/creditApplicationController');
const creditReportController = require('../controllers/creditReportController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

// All Student Credit Wallet routes require authenticated user
router.use(protect);

// Configurable Credit Reasons (must come before /:id)
router.get(
  '/reasons',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditTransactionController.getCreditReasons
);
router.post(
  '/reasons',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT, PERMISSIONS.CREDIT_WALLETS_UPDATE),
  creditTransactionController.createCreditReason
);
router.patch(
  '/reasons/:reasonId',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT, PERMISSIONS.CREDIT_WALLETS_UPDATE),
  creditTransactionController.updateCreditReason
);

// Credit Transactions History, Export, Detail & Reversal (must come before /:id)
router.get(
  '/transactions/export',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_EXPORT),
  creditTransactionController.exportCreditTransactionsCsv
);
router.get(
  '/transactions',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditTransactionController.getCreditTransactions
);
router.post(
  '/transactions/add-credit',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT),
  creditTransactionController.addCreditToWallet
);
router.get(
  '/transactions/:id',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditTransactionController.getCreditTransactionById
);
router.post(
  '/transactions/:id/reverse',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT, PERMISSIONS.CREDIT_WALLETS_UPDATE),
  creditTransactionController.reverseCreditTransaction
);

// Credit Application & Automatic Wallet Deduction against Invoices (must come before /:id)
router.get(
  '/applications/student/:studentId/context',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditApplicationController.getStudentCreditContext
);
router.get(
  '/applications',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditApplicationController.listCreditApplications
);
router.post(
  '/applications/apply',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT, PERMISSIONS.CREDIT_WALLETS_UPDATE),
  creditApplicationController.applyCreditToInvoice
);
router.post(
  '/applications/:id/reverse',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT, PERMISSIONS.CREDIT_WALLETS_UPDATE),
  creditApplicationController.reverseCreditApplication
);

// Independent Credit Wallet Reports, Statements, Exports & Audit Logs (must come before /:id)
router.get(
  '/reports/summary',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditReportController.getCreditSummaryReport
);
router.get(
  '/reports/summary/export',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_EXPORT),
  creditReportController.exportCreditSummaryExcel
);
router.get(
  '/reports/history/export',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_EXPORT),
  creditReportController.exportCreditHistoryExcel
);
router.get(
  '/reports/statement/:studentId',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditReportController.getStudentCreditStatement
);
router.get(
  '/reports/statement/:studentId/pdf',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_EXPORT),
  creditReportController.exportStudentStatementPdf
);
router.get(
  '/reports/audit-logs',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditReportController.getReportAuditLogs
);
router.post(
  '/reports/export-audit',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_EXPORT),
  creditReportController.logReportExportAudit
);

// Read-only lookup of students who do not yet have a wallet (must come before /:id)
router.get(
  '/eligible-students',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditWalletController.getEligibleStudents
);

// Lookup wallet by student ID (must come before /:id)
router.get(
  '/student/:studentId',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditWalletController.getWalletByStudentId
);

// List wallets with search, filters, sorting, pagination & KPI summary
router.get(
  '/',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditWalletController.getCreditWallets
);

// Create a unique student credit wallet
router.post(
  '/',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_CREATE),
  creditWalletController.createCreditWallet
);

// Add credit targeting a specific wallet ID
router.post(
  '/:id/add-credit',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_ADD_CREDIT),
  creditTransactionController.addCreditToWallet
);

// View individual wallet details + transaction history
router.get(
  '/:id',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_VIEW),
  creditWalletController.getCreditWalletById
);

// Update wallet status (Active, Frozen, Suspended, Closed)
router.patch(
  '/:id/status',
  requirePermission(PERMISSIONS.CREDIT_WALLETS_UPDATE),
  creditWalletController.updateWalletStatus
);

module.exports = router;
