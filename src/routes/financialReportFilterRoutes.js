const express = require('express');
const financialReportFilterController = require('../controllers/financialReportFilterController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

router.get(
  '/programs',
  requirePermission(PERMISSIONS.FINANCE_REPORTS_VIEW, PERMISSIONS.FINANCE_INVOICES_VIEW),
  financialReportFilterController.getFilterableProgramsAndBounds
);

router.get(
  '/report',
  requirePermission(PERMISSIONS.FINANCE_REPORTS_VIEW, PERMISSIONS.FINANCE_INVOICES_VIEW),
  financialReportFilterController.getMultiProgramFilteredReport
);

router.get(
  '/export/csv',
  requirePermission(PERMISSIONS.FINANCE_REPORTS_VIEW, PERMISSIONS.FINANCE_INVOICES_VIEW),
  financialReportFilterController.exportFilteredReportCsv
);

module.exports = router;
