const express = require('express');
const taxManagementController = require('../controllers/taxManagementController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

// Read & Calculate Taxes (Finance Invoice Creators / Editors / Settings Admins)
router.get(
  '/configs',
  requirePermission(
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_INVOICES_CREATE,
    PERMISSIONS.FINANCE_INVOICES_UPDATE
  ),
  taxManagementController.getTaxConfigurations
);

router.post(
  '/calculate',
  requirePermission(
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.FINANCE_INVOICES_CREATE,
    PERMISSIONS.FINANCE_INVOICES_UPDATE
  ),
  taxManagementController.calculateInvoiceTaxPreview
);

router.get(
  '/invoices/:invoiceId/tax-record',
  requirePermission(
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.FINANCE_INVOICES_VIEW,
    PERMISSIONS.FINANCE_INVOICES_UPDATE
  ),
  taxManagementController.getInvoiceTaxHistoryRecord
);

// Manage Centralized Tax Configurations & Audit History (Authorized Admins only)
router.post(
  '/configs',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE),
  taxManagementController.createTaxConfiguration
);

router
  .route('/configs/:id')
  .put(requirePermission(PERMISSIONS.SETTINGS_MANAGE), taxManagementController.updateTaxConfiguration)
  .patch(requirePermission(PERMISSIONS.SETTINGS_MANAGE), taxManagementController.updateTaxConfiguration)
  .delete(requirePermission(PERMISSIONS.SETTINGS_MANAGE), taxManagementController.deleteTaxConfiguration);

router.get(
  '/configs/:id/history',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE),
  taxManagementController.getTaxConfigurationHistory
);

module.exports = router;
