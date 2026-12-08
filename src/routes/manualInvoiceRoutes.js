const express = require('express');
const manualInvoiceController = require('../controllers/manualInvoiceController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

router.get(
  '/config',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.getManualInvoiceConfig
);

router.get(
  '/students',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.searchStudents
);

router.get(
  '/students/:studentId',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.getStudentDetails
);

router.get(
  '/programs',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.getAvailablePrograms
);

router.post(
  '/preview',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.previewManualInvoice
);

router.post(
  '/',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.createManualInvoice
);

router.get(
  '/:id/pdf',
  requirePermission(PERMISSIONS.FINANCE_INVOICES_VIEW, PERMISSIONS.FINANCE_INVOICES_CREATE),
  manualInvoiceController.downloadManualInvoicePdf
);

module.exports = router;
