const express = require('express');
const transactionTraceabilityController = require('../controllers/transactionTraceabilityController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

router.get(
  '/search',
  requirePermission(
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_REFUNDS_MANAGE
  ),
  transactionTraceabilityController.searchTraceableTransactions
);

router.get(
  '/audit-logs',
  requirePermission(PERMISSIONS.FINANCE_REPORTS_VIEW, PERMISSIONS.FINANCE_INVOICES_VIEW),
  transactionTraceabilityController.getTraceAuditLogs
);

router.get(
  '/trace/:type/:ref',
  requirePermission(
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_REFUNDS_MANAGE
  ),
  transactionTraceabilityController.traceTransactionRelationships
);

module.exports = router;
