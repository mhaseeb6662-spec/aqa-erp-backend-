const express = require('express');
const router = express.Router();

const authRoutes = require('./authRoutes');
const userRoutes = require('./userRoutes');
const roleRoutes = require('./roleRoutes');
const branchRoutes = require('./branchRoutes');
const programRoutes = require('./programRoutes');
const programCategoryRoutes = require('./programCategoryRoutes');

// CRM
const leadRoutes = require('./leadRoutes');
const customerRoutes = require('./customerRoutes');
const followUpRoutes = require('./followUpRoutes');
const activityRoutes = require('./activityRoutes');
const paymentLinkRoutes = require('./paymentLinkRoutes');
const salesTeamRoutes = require('./salesTeamRoutes');
const salesPerformanceRoutes = require('./salesPerformanceRoutes');
const leadWebhookRoutes = require('./leadWebhookRoutes');

// Operations
const calendarRoutes = require('./calendarRoutes');
const scheduleRoutes = require('./scheduleRoutes');
const bookingRoutes = require('./bookingRoutes');
const coachRoutes = require('./coachRoutes');
const studentRoutes = require('./studentRoutes');
const parentRoutes = require('./parentRoutes');
const documentRoutes = require('./documentRoutes');
const financeRoutes = require('./financeRoutes');
const notificationRoutes = require('./notificationRoutes');

router.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Aqua Fishing Academy ERP API is running.',
    timestamp: new Date().toISOString(),
  });
});

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/roles', roleRoutes);
router.use('/branches', branchRoutes);
router.use('/programs', programRoutes);
router.use('/program-categories', programCategoryRoutes);

router.use('/leads', leadRoutes);
router.use('/customers', customerRoutes);
router.use('/follow-ups', followUpRoutes);
router.use('/activities', activityRoutes);
router.use('/payment-links', paymentLinkRoutes);
router.use('/sales-team', salesTeamRoutes);
router.use('/sales-performance', salesPerformanceRoutes);
router.use('/webhooks/leads', leadWebhookRoutes);

router.use('/calendar', calendarRoutes);
router.use('/schedule', scheduleRoutes);
router.use('/schedules', scheduleRoutes);

router.use('/bookings', bookingRoutes);
router.use('/booking', bookingRoutes);

router.use('/coach', coachRoutes);
router.use('/coaches', coachRoutes);

router.use('/students', studentRoutes);
router.use('/student', studentRoutes);

router.use('/parents', parentRoutes);
router.use('/parent', parentRoutes);

router.use('/documents', documentRoutes);
router.use('/document', documentRoutes);

router.use('/finance', financeRoutes);
router.use('/notifications', notificationRoutes);

// Phase 5 - Operations & Fleet
const operationsRoutes = require('./operationsRoutes');
router.use('/operations', operationsRoutes);
router.use('/operation', operationsRoutes);

// Phase 7 - Management Dashboard & Command Center
const managementRoutes = require('./managementRoutes');
router.use('/management', managementRoutes);

// Phase 8 - Third-Party Integrations
const integrationRoutes = require('./integrationRoutes');
router.use('/integrations', integrationRoutes);

// Phase 9 - Reports & Analytics
const reportRoutes = require('./reportRoutes');
router.use('/reports', reportRoutes);

const paymentRoutes = require('./paymentRoutes');
router.use('/payments', paymentRoutes);

// Membership Management Module (Addition-Only)
const membershipRoutes = require('./membershipRoutes');
router.use('/memberships', membershipRoutes);
const membershipPackageRoutes = require('./membershipPackageRoutes');
router.use('/membership-packages', membershipPackageRoutes);

// Student Credit Wallet Module (Addition-Only)
const creditWalletRoutes = require('./creditWalletRoutes');
router.use('/credit-wallets', creditWalletRoutes);

// Clickable Transaction Reference Lookup (Addition-Only, Read-Only)
const transactionReferenceRoutes = require('./transactionReferenceRoutes');
router.use('/transaction-references', transactionReferenceRoutes);

// Invoice -> Payment -> Refund Transaction Traceability (Addition-Only, Read-Only)
const transactionTraceabilityRoutes = require('./transactionTraceabilityRoutes');
router.use('/transaction-traceability', transactionTraceabilityRoutes);

// Dedicated Expenses Management Module (Addition-Only)
const expenseRoutes = require('./expenseRoutes');
router.use('/expenses', expenseRoutes);

// Manual Invoice Creation Module (Addition-Only)
const manualInvoiceRoutes = require('./manualInvoiceRoutes');
router.use('/manual-invoices', manualInvoiceRoutes);

// Invoice Editing Module (Addition-Only)
const invoiceEditRoutes = require('./invoiceEditRoutes');
router.use('/invoice-editing', invoiceEditRoutes);

// Advanced Tax Management Module (Addition-Only)
const taxManagementRoutes = require('./taxManagementRoutes');
router.use('/tax-management', taxManagementRoutes);

// Payment Method Selection Module (Addition-Only)
const paymentMethodRoutes = require('./paymentMethodRoutes');
router.use('/payment-methods', paymentMethodRoutes);

// Email & WhatsApp Payment Link Sharing (Addition-Only)
const paymentLinkShareRoutes = require('./paymentLinkShareRoutes');
router.use('/payment-link-sharing', paymentLinkShareRoutes);

// Automatic Lead Status Updates After Confirmed Payments (Addition-Only)
const leadPaymentAutomationRoutes = require('./leadPaymentAutomationRoutes');
router.use('/lead-payment-automation', leadPaymentAutomationRoutes);

// Multiple Program & Calendar Date Filtering for Financial Reports (Addition-Only)
const financialReportFilterRoutes = require('./financialReportFilterRoutes');
router.use('/financial-report-filters', financialReportFilterRoutes);

// Individual Refund PDF Generation & Download (Addition-Only)
const refundPdfRoutes = require('./refundPdfRoutes');
router.use('/refund-documents', refundPdfRoutes);

module.exports = router;