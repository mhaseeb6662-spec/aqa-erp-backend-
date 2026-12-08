const express = require('express');
const transactionReferenceController = require('../controllers/transactionReferenceController');
const { protect } = require('../middleware/auth');

const router = express.Router();

// All Transaction Reference lookups require authentication; granular RBAC is enforced
// per resolved transaction type (invoice / payment / refund) inside the controller.
router.use(protect);

router.get('/resolve', transactionReferenceController.resolveTransactionReference);
router.get('/:type/:ref', transactionReferenceController.resolveTransactionReference);

module.exports = router;
