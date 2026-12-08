const express = require('express');
const paymentMethodController = require('../controllers/paymentMethodController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

// Supported ERP methods & listing configurations
router.get(
  '/supported',
  requirePermission(
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_PROCESS,
    PERMISSIONS.FINANCE_INVOICES_VIEW
  ),
  paymentMethodController.getBusinessSupportedMethods
);

router.get(
  '/configs',
  requirePermission(
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.FINANCE_PAYMENTS_VIEW,
    PERMISSIONS.FINANCE_PAYMENTS_PROCESS,
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_INVOICES_CREATE
  ),
  paymentMethodController.getPaymentMethodConfigs
);

// Payment Method Configuration CRUD (Authorized Administrators)
router.post(
  '/configs',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE),
  paymentMethodController.createPaymentMethodConfig
);

router
  .route('/configs/:id')
  .put(requirePermission(PERMISSIONS.SETTINGS_MANAGE), paymentMethodController.updatePaymentMethodConfig)
  .patch(requirePermission(PERMISSIONS.SETTINGS_MANAGE), paymentMethodController.updatePaymentMethodConfig);

// Eligible invoices & Payment Method Selections for payment requests (Authorized Finance/Admin users)
router.get(
  '/eligible-invoices',
  requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS, PERMISSIONS.FINANCE_PAYMENTS_VIEW),
  paymentMethodController.getEligibleInvoices
);

router
  .route('/selections')
  .get(
    requirePermission(PERMISSIONS.FINANCE_PAYMENTS_VIEW, PERMISSIONS.FINANCE_PAYMENTS_PROCESS),
    paymentMethodController.getPaymentMethodSelections
  )
  .post(
    requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS, PERMISSIONS.FINANCE_INVOICES_CREATE),
    paymentMethodController.createPaymentMethodSelection
  );

router
  .route('/selections/:id')
  .put(
    requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS),
    paymentMethodController.updatePaymentMethodSelection
  )
  .patch(
    requirePermission(PERMISSIONS.FINANCE_PAYMENTS_PROCESS),
    paymentMethodController.updatePaymentMethodSelection
  );

// Search & filter existing completed payments by payment method
router.get(
  '/payments-overview',
  requirePermission(PERMISSIONS.FINANCE_PAYMENTS_VIEW),
  paymentMethodController.getExistingPaymentsByMethod
);

module.exports = router;
