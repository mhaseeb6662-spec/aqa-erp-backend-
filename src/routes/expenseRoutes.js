const express = require('express');
const expenseController = require('../controllers/expenseController');
const expenseReportController = require('../controllers/expenseReportController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

// Expense Category Management (must come before /:id)
router.get(
  '/categories',
  requirePermission(PERMISSIONS.EXPENSES_VIEW),
  expenseController.getExpenseCategories
);
router.post(
  '/categories',
  requirePermission(PERMISSIONS.EXPENSES_CREATE, PERMISSIONS.EXPENSES_UPDATE),
  expenseController.createExpenseCategory
);
router
  .route('/categories/:categoryId')
  .put(
    requirePermission(PERMISSIONS.EXPENSES_UPDATE),
    expenseController.updateExpenseCategory
  )
  .patch(
    requirePermission(PERMISSIONS.EXPENSES_UPDATE),
    expenseController.updateExpenseCategory
  );

// Complete Expense History & Audit Trail (must come before /:id)
router.get(
  '/history',
  requirePermission(PERMISSIONS.EXPENSES_VIEW),
  expenseController.getExpenseHistory
);

// Automatic Expense Calculations, Reports & Exports (must come before /:id)
router.get(
  '/reports/analytics',
  requirePermission(PERMISSIONS.EXPENSES_VIEW),
  expenseReportController.getExpenseAnalyticsAndReports
);
router.get(
  '/reports/export/excel',
  requirePermission(PERMISSIONS.EXPENSES_VIEW),
  expenseReportController.exportExpenseReportExcel
);
router.get(
  '/reports/export/pdf',
  requirePermission(PERMISSIONS.EXPENSES_VIEW),
  expenseReportController.exportExpenseReportPdf
);
router.get(
  '/reports/history/download',
  requirePermission(PERMISSIONS.EXPENSES_VIEW),
  expenseReportController.downloadDetailedExpenseHistory
);

// Expenses CRUD + Void
router
  .route('/')
  .get(requirePermission(PERMISSIONS.EXPENSES_VIEW), expenseController.getExpenses)
  .post(requirePermission(PERMISSIONS.EXPENSES_CREATE), expenseController.createExpense);

router.post(
  '/:id/void',
  requirePermission(PERMISSIONS.EXPENSES_UPDATE, PERMISSIONS.EXPENSES_DELETE),
  expenseController.voidExpense
);

router
  .route('/:id')
  .get(requirePermission(PERMISSIONS.EXPENSES_VIEW), expenseController.getExpenseById)
  .put(requirePermission(PERMISSIONS.EXPENSES_UPDATE), expenseController.updateExpense)
  .patch(requirePermission(PERMISSIONS.EXPENSES_UPDATE), expenseController.updateExpense)
  .delete(requirePermission(PERMISSIONS.EXPENSES_DELETE), expenseController.deleteExpense);

module.exports = router;
