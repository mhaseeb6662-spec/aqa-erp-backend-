const express = require('express');
const membershipController = require('../controllers/membershipController');
const membershipDashboardController = require('../controllers/membershipDashboardController');
const membershipProgressController = require('../controllers/membershipProgressController');
const membershipBalanceController = require('../controllers/membershipBalanceController');
const packageAssignmentController = require('../controllers/packageAssignmentController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

// All membership routes require authenticated user
router.use(protect);

// Separate Membership Dashboard APIs (must come before /:id)
router.get(
  '/dashboard',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipDashboardController.getDashboard
);
router.get(
  '/dashboard/stats',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipDashboardController.getDashboardStats
);
router.get(
  '/dashboard/overview',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipDashboardController.getDashboardOverview
);
router.get(
  '/dashboard/charts',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipDashboardController.getDashboardCharts
);

// Individual Program Completion Tracking APIs (must come before /:id)
router.get(
  '/progress',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipProgressController.listAssignmentProgress
);
router.get(
  '/assignments/:assignmentId/progress',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipProgressController.getAssignmentProgress
);
router.patch(
  '/assignments/:assignmentId/programs/:programId/progress',
  requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE),
  membershipProgressController.updateIndividualProgramProgress
);

// Automatic Remaining Membership Balance APIs (must come before /:id)
router.get(
  '/balances',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipBalanceController.listMembershipBalances
);
router.get(
  '/assignments/:assignmentId/balance',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipBalanceController.getAssignmentBalance
);
router.post(
  '/assignments/:assignmentId/balance/recalculate',
  requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE),
  membershipBalanceController.recalculateAssignmentBalance
);

// Package-based Membership Assignment & Separate Student Membership View APIs (must come before /:id)
router.get(
  '/package-assignments',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  packageAssignmentController.listPackageAssignments
);
router.post(
  '/package-assignments',
  requirePermission(PERMISSIONS.MEMBERSHIPS_CREATE, PERMISSIONS.MEMBERSHIPS_UPDATE),
  packageAssignmentController.assignPackageToStudent
);
router.get(
  '/package-assignments/:id',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  packageAssignmentController.getPackageAssignmentById
);
router.patch(
  '/package-assignments/:id/status',
  requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE),
  packageAssignmentController.updatePackageAssignmentStatus
);
router.get(
  '/student-info/:studentId',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  packageAssignmentController.getStudentMembershipInformation
);

router
  .route('/')
  .get(requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW), membershipController.getMemberships)
  .post(requirePermission(PERMISSIONS.MEMBERSHIPS_CREATE), membershipController.createMembership);

router
  .route('/:id')
  .get(requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW), membershipController.getMembershipById)
  .put(requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE), membershipController.updateMembership)
  .patch(requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE), membershipController.updateMembership)
  .delete(requirePermission(PERMISSIONS.MEMBERSHIPS_DELETE), membershipController.deleteOrArchiveMembership);

router.post(
  '/:id/students',
  requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE),
  membershipController.assignStudentsToMembership
);

router.get(
  '/:id/balances',
  requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW),
  membershipBalanceController.getBalancesForMembership
);

router.patch(
  '/:id/students/:studentId/programs/:programId',
  requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE),
  membershipController.updateStudentProgramProgress
);

router.delete(
  '/:id/students/:studentId',
  requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE),
  membershipController.unassignStudentFromMembership
);

module.exports = router;
