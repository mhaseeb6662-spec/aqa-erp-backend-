const express = require('express');
const invoiceEditController = require('../controllers/invoiceEditController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

router.get(
  '/search',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_UPDATE),
  invoiceEditController.searchInvoicesForEdit
);

router.get(
  '/:id',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_UPDATE),
  invoiceEditController.getInvoiceForEdit
);

router.post(
  '/:id/preview',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_UPDATE),
  invoiceEditController.previewInvoiceEdit
);

router.get(
  '/:id/history',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_VIEW, PERMISSIONS.FINANCE_INVOICES_UPDATE),
  invoiceEditController.getInvoiceEditHistory
);

router
  .route('/:id')
  .put(requirePermission(PERMISSIONS.FINANCE_INVOICES_UPDATE), invoiceEditController.updateEligibleInvoice)
  .patch(requirePermission(PERMISSIONS.FINANCE_INVOICES_UPDATE), invoiceEditController.updateEligibleInvoice);

module.exports = router;
