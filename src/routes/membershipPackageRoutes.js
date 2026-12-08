const express = require('express');
const membershipPackageController = require('../controllers/membershipPackageController');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');

const router = express.Router();

router.use(protect);

router
  .route('/')
  .get(requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW), membershipPackageController.getPackages)
  .post(requirePermission(PERMISSIONS.MEMBERSHIPS_CREATE), membershipPackageController.createPackage);

router
  .route('/:id')
  .get(requirePermission(PERMISSIONS.MEMBERSHIPS_VIEW), membershipPackageController.getPackageById)
  .put(requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE), membershipPackageController.updatePackage)
  .patch(requirePermission(PERMISSIONS.MEMBERSHIPS_UPDATE), membershipPackageController.updatePackage)
  .delete(requirePermission(PERMISSIONS.MEMBERSHIPS_DELETE), membershipPackageController.deleteOrArchivePackage);

module.exports = router;
