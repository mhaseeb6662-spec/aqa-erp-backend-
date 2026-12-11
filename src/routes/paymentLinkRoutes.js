const express = require('express');
const crypto = require('crypto');
const { body } = require('express-validator');
const paymentLinkController = require('../controllers/paymentLinkController');
const PaymentLink = require('../models/PaymentLink');
const Lead = require('../models/Lead');
const config = require('../config/config');
const validate = require('../middleware/validate');
const { protect } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../config/rbac.constants');
const erpWorkflowService = require('../services/erpWorkflowService');

const router = express.Router();

// Public routes for payment link checkout (no auth required)
router.get('/public/:token', paymentLinkController.getPublicPaymentLink);
router.post('/public/:token/checkout', paymentLinkController.createPublicPaymentLinkCheckout);
router.post('/public/:token/confirm', async (req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    const token = req.params.token;
    if (res.statusCode >= 200 && res.statusCode < 300 && token) {
      PaymentLink.findOne({ token, status: 'paid' })
        .then((linkDoc) => {
          if (linkDoc) {
            return erpWorkflowService.syncPaidPaymentLinkWorkflow({ paymentLink: linkDoc });
          }
          return null;
        })
        .catch((err) => console.warn('[paymentLinkConfirm] Sync warning:', err.message))
        .finally(() => originalJson(payload));
      return res;
    }
    return originalJson(payload);
  };
  return paymentLinkController.confirmPublicPaymentLink(req, res, next);
});

router.use(protect);

router.get('/', paymentLinkController.getPaymentLinks);

router.post(
  '/',
  requirePermission(PERMISSIONS.PAYMENTS_CREATE),
  [
    body('amount').isFloat({ gt: 0 }).withMessage('A valid amount is required.'),
    body('description').trim().notEmpty().withMessage('Description is required.'),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { customerId, leadId, invoiceId, amount, description, preferredGateway = '', expiresInDays = 7 } = req.body;
      if (!customerId && !leadId && !invoiceId) {
        return res.status(400).json({
          success: false,
          message: 'Either customerId, leadId, or invoiceId is required.',
        });
      }

      // Direct Lead / Invoice link creation when customerId is omitted (unconverted lead)
      if (!customerId && leadId) {
        const lead = await Lead.findById(leadId);
        if (!lead) {
          return res.status(404).json({ success: false, message: 'Lead not found.' });
        }
        const token = crypto.randomBytes(16).toString('hex');
        const expiresAt = new Date(Date.now() + Number(expiresInDays || 7) * 86400000);
        const link = await PaymentLink.create({
          token,
          customerId: lead.convertedToCustomer || null,
          leadId: lead._id,
          invoiceId: invoiceId || null,
          amount: Number(amount),
          description: String(description).trim(),
          preferredGateway: String(preferredGateway || '').trim(),
          status: 'pending',
          expiresAt,
          createdBy: req.user?._id || req.user?.id || null,
        });

        const baseUrl = (req.headers?.origin || config.clientUrl || 'https://aquafishinghub.com').replace(/\/+$/, '');
        const paymentUrl = `${baseUrl}/pay/${token}`;
        await erpWorkflowService.markLeadProposalSentOnLink({
          leadId: lead._id,
          customerId: lead.convertedToCustomer || null,
          paymentUrl,
          amount: link.amount,
          channel: preferredGateway || 'Lead Payment Link',
          actorId: req.user?._id || req.user?.id || null,
        });

        return res.status(201).json({
          success: true,
          message: 'Payment link generated and lead moved to Proposal Sent.',
          data: { ...link.toObject(), paymentUrl },
        });
      }

      // Wrap customer link creation to associate invoiceId/leadId and trigger Proposal Sent
      const originalJson = res.json.bind(res);
      res.json = (payload) => {
        if (res.statusCode >= 200 && res.statusCode < 300 && payload?.data?._id) {
          const updates = {};
          if (invoiceId) updates.invoiceId = invoiceId;
          if (leadId) updates.leadId = leadId;
          if (preferredGateway) updates.preferredGateway = preferredGateway;

          const finishSync = async () => {
            if (Object.keys(updates).length > 0) {
              await PaymentLink.updateOne({ _id: payload.data._id }, { $set: updates });
            }
            const baseUrl = (req.headers?.origin || config.clientUrl || 'https://aquafishinghub.com').replace(/\/+$/, '');
            const url = payload.data.paymentUrl || `${baseUrl}/pay/${payload.data.token}`;
            await erpWorkflowService.markLeadProposalSentOnLink({
              leadId: leadId || null,
              customerId,
              paymentUrl: url,
              amount: payload.data.amount,
              channel: preferredGateway || 'Customer Payment Link',
              actorId: req.user?._id || req.user?.id || null,
            });
          };
          finishSync().catch((err) => console.warn('[paymentLinkCreate] Sync warning:', err.message));
        }
        return originalJson(payload);
      };

      return paymentLinkController.generatePaymentLink(req, res, next);
    } catch (err) {
      return next(err);
    }
  }
);

router.patch(
  '/:id/cancel',
  requirePermission(PERMISSIONS.PAYMENTS_CREATE),
  paymentLinkController.cancelPaymentLink
);

module.exports = router;
