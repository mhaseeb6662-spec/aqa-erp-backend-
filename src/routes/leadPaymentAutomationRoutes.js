const express = require('express');
const leadPaymentAutomationController = require('../controllers/leadPaymentAutomationController');
const { registerLeadPaymentEventListeners } = require('../services/leadPaymentAutomationService');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

// Attach non-invasive Mongoose event listeners for confirmed PaymentTransaction & Refund saves
registerLeadPaymentEventListeners();

const router = express.Router();

// Signature-authenticated webhook endpoint (before protect middleware)
router.post(
  '/webhooks/:provider',
  leadPaymentAutomationController.handlePaymentConfirmationWebhook
);

router.use(protect);

router.get(
  '/meta',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.LEADS_VIEW),
  leadPaymentAutomationController.getAutomationMeta
);

router
  .route('/mappings')
  .get(
    requirePermission(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.LEADS_VIEW),
    leadPaymentAutomationController.getStatusMappings
  )
  .post(
    requirePermission(PERMISSIONS.SETTINGS_MANAGE),
    leadPaymentAutomationController.createStatusMapping
  );

router
  .route('/mappings/:id')
  .put(
    requirePermission(PERMISSIONS.SETTINGS_MANAGE),
    leadPaymentAutomationController.updateStatusMapping
  )
  .patch(
    requirePermission(PERMISSIONS.SETTINGS_MANAGE),
    leadPaymentAutomationController.updateStatusMapping
  );

router
  .route('/references')
  .get(
    requirePermission(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.LEADS_VIEW),
    leadPaymentAutomationController.getLeadReferences
  )
  .post(
    requirePermission(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.LEADS_UPDATE),
    leadPaymentAutomationController.linkLeadToInvoiceOrStudent
  );

router.post(
  '/process-event',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.FINANCE_PAYMENTS_PROCESS),
  leadPaymentAutomationController.processVerifiedDbPaymentEvent
);

router.get(
  '/audit-history',
  requirePermission(
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.LEADS_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW
  ),
  leadPaymentAutomationController.getLeadStatusAuditHistory
);

router.get(
  '/event-logs',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.LEADS_VIEW),
  leadPaymentAutomationController.getPaymentEventLogs
);

module.exports = router;
