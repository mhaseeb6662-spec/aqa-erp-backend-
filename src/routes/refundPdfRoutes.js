const express = require('express');
const refundPdfController = require('../controllers/refundPdfController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

// Accessible by Finance Staff (all refunds) and Students/Parents (strictly scoped to own refunds inside controller)
router.get(
  '/',
  requirePermission(
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_RECEIPTS_VIEW
  ),
  refundPdfController.listRefundsWithDocuments
);

router.get(
  '/:refundId',
  requirePermission(
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_RECEIPTS_VIEW
  ),
  refundPdfController.getRefundDocumentDetails
);

router.post(
  '/:refundId/generate',
  requirePermission(
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_RECEIPTS_VIEW
  ),
  refundPdfController.generateRefundPdf
);

router.get(
  '/:refundId/download',
  requirePermission(
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_RECEIPTS_VIEW
  ),
  refundPdfController.downloadRefundPdf
);

router.get(
  '/:refundId/history',
  requirePermission(
    PERMISSIONS.FINANCE_REFUNDS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_RECEIPTS_VIEW
  ),
  refundPdfController.getRefundDocumentHistory
);

module.exports = router;
