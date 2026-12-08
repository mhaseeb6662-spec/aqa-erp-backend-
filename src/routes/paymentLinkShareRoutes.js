const express = require('express');
const paymentLinkShareController = require('../controllers/paymentLinkShareController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

router.get(
  '/integration-status',
  requirePermission(
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_PROCESS,
    PERMISSIONS.FINANCE_INVOICES_UPDATE
  ),
  paymentLinkShareController.getIntegrationStatus
);

router.get(
  '/eligible-invoices',
  requirePermission(
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_PROCESS,
    PERMISSIONS.FINANCE_INVOICES_UPDATE
  ),
  paymentLinkShareController.getEligibleInvoicesForSharing
);

router.post(
  '/links',
  requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS, PERMISSIONS.FINANCE_INVOICES_UPDATE),
  paymentLinkShareController.generateOrRetrievePaymentLink
);

router.post(
  '/share/email',
  requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS, PERMISSIONS.FINANCE_INVOICES_UPDATE),
  paymentLinkShareController.sharePaymentLinkByEmail
);

router.post(
  '/share/whatsapp',
  requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS, PERMISSIONS.FINANCE_INVOICES_UPDATE),
  paymentLinkShareController.sharePaymentLinkByWhatsApp
);

router.get(
  '/history',
  requirePermission(
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_PROCESS
  ),
  paymentLinkShareController.getShareHistory
);

module.exports = router;
