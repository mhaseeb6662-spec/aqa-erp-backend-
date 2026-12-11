const crypto = require('crypto');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const Customer = require('../models/Customer');
const User = require('../models/User');
const Lead = require('../models/Lead');
const Activity = require('../models/Activity');
const LeadPaymentReference = require('../models/LeadPaymentReference');
const CreditWallet = require('../models/CreditWallet');
const CreditTransaction = require('../models/CreditTransaction');
const { toCents, fromCents } = require('../models/CreditTransaction');
const CreditApplication = require('../models/CreditApplication');
const PaymentLink = require('../models/PaymentLink');
const InvoicePaymentLink = require('../models/InvoicePaymentLink');
const PaymentMethodConfig = require('../models/PaymentMethodConfig');
const PaymentMethodSelection = require('../models/PaymentMethodSelection');
const MembershipPackage = require('../models/MembershipPackage');
const MembershipPackageProgram = require('../models/MembershipPackageProgram');
const PackageMembershipAssignment = require('../models/PackageMembershipAssignment');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipProgramProgress = require('../models/MembershipProgramProgress');
const Program = require('../models/Program');
const CalendarEvent = require('../models/CalendarEvent');
const config = require('../config/config');
const AppError = require('../utils/appError');
const leadPaymentAutomationService = require('./leadPaymentAutomationService');
const { syncAssignmentBalance } = require('./membershipBalanceService');

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves a matching Customer document from either a Customer ID or a User ID
 * (by direct lookup or unambiguous email/phone match).
 */
async function resolveCustomerRecord(entityId) {
  if (!entityId) return null;
  const strId = String(entityId);
  if (mongoose.isValidObjectId(strId)) {
    const directCustomer = await Customer.findById(strId);
    if (directCustomer) return directCustomer;

    const userDoc = await User.findById(strId).select('fullName email phone').lean();
    if (userDoc) {
      if (userDoc.email) {
        const byEmail = await Customer.findOne({
          email: new RegExp(`^${escapeRegex(userDoc.email.trim())}$`, 'i'),
        });
        if (byEmail) return byEmail;
      }
      if (userDoc.phone) {
        const byPhone = await Customer.findOne({ phone: String(userDoc.phone).trim() });
        if (byPhone) return byPhone;
      }
    }
  }
  return null;
}

/**
 * Resolves an active CreditWallet for a student/customer ID (accepts Customer ID or User ID).
 */
async function resolveWalletForStudent(entityId) {
  if (!entityId || !mongoose.isValidObjectId(entityId)) return { customer: null, wallet: null };

  const directWallet = await CreditWallet.findOne({ student: entityId });
  const customer = await resolveCustomerRecord(entityId);
  if (directWallet) {
    return { customer: customer || { _id: entityId }, wallet: directWallet };
  }

  if (customer) {
    const custWallet = await CreditWallet.findOne({ student: customer._id });
    if (custWallet) {
      return { customer, wallet: custWallet };
    }
  }

  return { customer, wallet: null };
}

/**
 * Resolves the related Lead record for a leadId, customerId, studentId, or invoice.
 */
async function resolveLeadForEntity({ leadId = null, customerId = null, studentId = null, invoice = null } = {}) {
  if (leadId && mongoose.isValidObjectId(leadId)) {
    const direct = await Lead.findById(leadId);
    if (direct) return direct;
  }

  if (invoice?._id) {
    const byInvRef = await LeadPaymentReference.findOne({ invoice: invoice._id }).lean();
    if (byInvRef?.lead) {
      const lead = await Lead.findById(byInvRef.lead);
      if (lead) return lead;
    }
  }

  const candidateIds = [
    ...new Set(
      [
        customerId,
        studentId,
        invoice?.customer?._id || invoice?.customer,
        invoice?.student?._id || invoice?.student,
      ]
        .filter(Boolean)
        .map(String)
    ),
  ];

  // Also check mapped Customer documents when invoice references User IDs
  for (const cid of [...candidateIds]) {
    const cust = await resolveCustomerRecord(cid);
    if (cust && !candidateIds.includes(String(cust._id))) {
      candidateIds.push(String(cust._id));
    }
  }

  if (candidateIds.length > 0) {
    const byEntityRef = await LeadPaymentReference.findOne({
      $or: [{ customer: { $in: candidateIds } }, { student: { $in: candidateIds } }],
    }).lean();
    if (byEntityRef?.lead) {
      const lead = await Lead.findById(byEntityRef.lead);
      if (lead) return lead;
    }

    const convertedLead = await Lead.findOne({ convertedToCustomer: { $in: candidateIds } });
    if (convertedLead) return convertedLead;

    const customers = await Customer.find({
      _id: { $in: candidateIds },
      originalLead: { $ne: null },
    })
      .select('originalLead')
      .lean();
    for (const c of customers) {
      const origLead = await Lead.findById(c.originalLead);
      if (origLead) return origLead;
    }

    const [users, custDocs] = await Promise.all([
      User.find({ _id: { $in: candidateIds } }).select('email phone').lean(),
      Customer.find({ _id: { $in: candidateIds } }).select('email phone').lean(),
    ]);
    const emails = [
      ...new Set(
        [...users, ...custDocs]
          .map((x) => (x.email ? String(x.email).trim().toLowerCase() : ''))
          .filter(Boolean)
      ),
    ];
    if (emails.length > 0) {
      const matches = await Lead.find({ email: { $in: emails } });
      if (matches.length === 1) return matches[0];
    }
  }

  return null;
}

/**
 * Ensures LeadPaymentReference exists linking lead <-> customer/invoice so future
 * payment confirmations resolve the lead reliably.
 */
async function ensureLeadPaymentReference({
  lead,
  customerId = null,
  studentId = null,
  invoice = null,
  notes = '',
  actorId = null,
}) {
  if (!lead) return null;
  const query = invoice?._id
    ? { invoice: invoice._id }
    : { lead: lead._id, invoice: { $exists: false } };

  const existing = await LeadPaymentReference.findOne(query);
  if (existing) {
    if (!existing.customer && customerId) existing.customer = customerId;
    if (!existing.student && studentId) existing.student = studentId;
    await existing.save();
    return existing;
  }

  let resolvedLinkedBy = actorId || lead.assignedTo || lead.createdBy || null;
  if (!resolvedLinkedBy) {
    const anyUser = await User.findOne().select('_id').lean();
    resolvedLinkedBy = anyUser?._id || lead._id;
  }

  return LeadPaymentReference.create({
    lead: lead._id,
    customer: customerId || lead.convertedToCustomer || null,
    student: studentId || null,
    ...(invoice?._id
      ? {
          invoice: invoice._id,
          invoiceNumber: invoice.invoiceNumber || '',
        }
      : {}),
    notes: notes || 'Linked via payment link / invoice workflow',
    linkedBy: resolvedLinkedBy,
  });
}

/**
 * Section 2.1: Treating "Proposal Sent" (`proposal` stage) as confirmation that a payment
 * link was sent/shared with the customer. Transitions earlier stages -> `proposal` and logs activity.
 */
async function markLeadProposalSentOnLink({
  leadId = null,
  customerId = null,
  studentId = null,
  invoice = null,
  paymentUrl = '',
  amount = 0,
  channel = 'Payment Link',
  actorId = null,
}) {
  const lead = await resolveLeadForEntity({ leadId, customerId, studentId, invoice });
  if (!lead) return null;

  await ensureLeadPaymentReference({
    lead,
    customerId: customerId || invoice?.customer?._id || invoice?.customer || null,
    studentId: studentId || invoice?.student?._id || invoice?.student || null,
    invoice,
    notes: `Payment link (${channel}) associated with lead`,
    actorId,
  });

  const earlierStages = ['new', 'contacted', 'qualified'];
  if (!earlierStages.includes(lead.stage)) {
    return { lead, transitioned: false, previousStage: lead.stage, newStage: lead.stage };
  }

  const previousStage = lead.stage;
  lead.stage = 'proposal';
  await lead.save();

  try {
    await Activity.create({
      entityType: 'lead',
      entityId: lead._id,
      type: 'stage_change',
      description: `Proposal Sent — payment link shared via ${channel}${
        amount ? ` (AED ${Number(amount).toFixed(2)})` : ''
      }.`,
      performedBy: actorId || null,
      metadata: {
        from: previousStage,
        to: 'proposal',
        trigger: 'PAYMENT_LINK_SENT',
        channel,
        paymentUrl,
        invoiceNumber: invoice?.invoiceNumber || '',
      },
    });
  } catch (err) {
    console.warn('[erpWorkflowService] Activity log warning on proposal transition:', err.message);
  }

  return { lead, transitioned: true, previousStage, newStage: 'proposal' };
}

/**
 * Section 4.2 & 4.3: Applies available student wallet credit directly when creating or settling
 * an invoice, atomically updating CreditWallet, CreditTransaction, CreditApplication, and Invoice.
 */
async function applyWalletCreditToInvoice({
  studentOrCustomerId,
  invoice,
  requestedAmount,
  actorId = null,
  notes = '',
}) {
  const rawAmt = Number(requestedAmount);
  if (!Number.isFinite(rawAmt) || rawAmt <= 0) return null;

  const applyCents = Math.round(rawAmt * 100);
  if (applyCents <= 0) return null;

  const cleanApply = fromCents(applyCents);
  const { wallet } = await resolveWalletForStudent(
    studentOrCustomerId || invoice.student || invoice.customer
  );

  if (!wallet) {
    throw new AppError('Selected student does not have an active credit wallet.', 404);
  }
  if (wallet.status !== 'Active') {
    throw new AppError(
      `Cannot apply credit because wallet ${wallet.walletCode} is ${wallet.status}.`,
      400
    );
  }

  const prevBalanceCents = toCents(wallet.availableCredit);
  if (applyCents > prevBalanceCents) {
    throw new AppError(
      `Requested credit (${cleanApply.toFixed(2)} AED) exceeds available wallet balance (${fromCents(
        prevBalanceCents
      ).toFixed(2)} AED).`,
      400
    );
  }

  const balanceDueCents = toCents(invoice.balanceDue ?? invoice.totalAmount);
  if (applyCents > balanceDueCents) {
    throw new AppError(
      `Applied credit (${cleanApply.toFixed(2)} AED) cannot exceed invoice payable amount (${fromCents(
        balanceDueCents
      ).toFixed(2)} AED).`,
      400
    );
  }

  const newBalanceCents = prevBalanceCents - applyCents;
  const newTotalUsedCents = toCents(wallet.totalCreditUsed) + applyCents;
  const prevBalance = fromCents(prevBalanceCents);
  const newBalance = fromCents(newBalanceCents);
  const newTotalUsed = fromCents(newTotalUsedCents);
  const now = new Date();

  const updatedWallet = await CreditWallet.findOneAndUpdate(
    {
      _id: wallet._id,
      availableCredit: { $gte: cleanApply, $eq: wallet.availableCredit },
      status: 'Active',
    },
    {
      $set: {
        availableCredit: newBalance,
        totalCreditUsed: newTotalUsed,
        lastTransactionDate: now,
        updatedBy: actorId || null,
      },
    },
    { new: true }
  );

  if (!updatedWallet) {
    throw new AppError('Concurrent wallet balance conflict. Please retry.', 409);
  }

  try {
    const appId = `CAP-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const txnId = `CTX-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const createdTxn = await CreditTransaction.create({
      transactionId: txnId,
      wallet: wallet._id,
      walletCode: wallet.walletCode,
      student: wallet.student,
      transactionType: 'CREDIT_USED',
      creditDirection: 'DEBIT',
      creditAmount: cleanApply,
      creditAdded: 0,
      creditUsed: cleanApply,
      balanceBefore: prevBalance,
      balanceAfter: newBalance,
      transactionDate: now,
      referenceNumber: appId,
      originalReferenceNumber: appId,
      reason: `Credit Applied to Invoice ${invoice.invoiceNumber}`,
      description:
        String(notes || '').trim() ||
        `Applied ${cleanApply.toFixed(2)} AED wallet credit on Invoice ${invoice.invoiceNumber}.`,
      status: 'POSTED',
      createdBy: actorId || wallet.student,
    });

    const newAmountPaidCents = toCents(invoice.amountPaid) + applyCents;
    const newBalanceDueCents = Math.max(0, toCents(invoice.totalAmount) - newAmountPaidCents);
    const remainingInvoiceAmount = fromCents(newBalanceDueCents);

    const createdApp = await CreditApplication.create({
      applicationId: appId,
      student: wallet.student,
      wallet: wallet._id,
      walletCode: wallet.walletCode,
      invoice: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      creditTransaction: createdTxn._id,
      originalInvoiceAmount: Number(invoice.totalAmount || 0),
      eligibleInvoiceAmountBefore: fromCents(balanceDueCents),
      appliedCredit: cleanApply,
      remainingInvoiceAmount,
      previousWalletBalance: prevBalance,
      newWalletBalance: newBalance,
      status: 'APPLIED',
      notes: String(notes || '').trim(),
      appliedBy: actorId || wallet.student,
      transactionDate: now,
    });

    invoice.appliedCreditAmount = fromCents(toCents(invoice.appliedCreditAmount) + applyCents);
    invoice.amountPaid = fromCents(newAmountPaidCents);
    invoice.balanceDue = remainingInvoiceAmount;
    invoice.status = newBalanceDueCents <= 0 ? 'Paid' : 'Partially Paid';
    await invoice.save();

    return {
      wallet: updatedWallet,
      transaction: createdTxn,
      application: createdApp,
      appliedCredit: cleanApply,
      remainingBalanceDue: remainingInvoiceAmount,
    };
  } catch (err) {
    // Compensatory rollback on wallet if ledger/invoice persistence fails
    await CreditWallet.updateOne(
      { _id: wallet._id },
      {
        $set: {
          availableCredit: wallet.availableCredit,
          totalCreditUsed: wallet.totalCreditUsed,
          lastTransactionDate: wallet.lastTransactionDate,
          updatedBy: wallet.updatedBy,
        },
      }
    );
    throw err;
  }
}

/**
 * Section 1.4 & 1.5: Creates or retrieves a linked PaymentMethodSelection + PaymentLink +
 * InvoicePaymentLink for an invoice using one of the configured payment methods (e.g. PayTabs, TotalPay, Tabby).
 * Never marks the invoice Paid prematurely.
 */
async function createInvoicePaymentMethodAndLink({
  invoice,
  selectedPaymentMethod = '',
  paymentMethodConfigId = null,
  leadId = null,
  actorId = null,
  baseClientUrl = '',
  generateLink = true,
}) {
  if (!invoice || Number(invoice.balanceDue) <= 0) return null;

  const trimmedMethod = String(selectedPaymentMethod || '').trim();
  if (!trimmedMethod && !paymentMethodConfigId && !generateLink) return null;

  let configDoc = null;
  if (paymentMethodConfigId && mongoose.isValidObjectId(paymentMethodConfigId)) {
    configDoc = await PaymentMethodConfig.findOne({
      _id: paymentMethodConfigId,
      status: 'Active',
    }).lean();
  } else if (trimmedMethod) {
    configDoc = await PaymentMethodConfig.findOne({
      $or: [
        { normalizedName: trimmedMethod.toLowerCase() },
        { paymentMethodName: new RegExp(`^${escapeRegex(trimmedMethod)}$`, 'i') },
        { supportedBusinessMethod: new RegExp(`^${escapeRegex(trimmedMethod)}$`, 'i') },
      ],
      status: 'Active',
    }).lean();
  }

  const resolvedMethodName =
    configDoc?.paymentMethodName || trimmedMethod || 'ERP Checkout';

  // Record PaymentMethodSelection if a PaymentMethodConfig exists
  let methodSelection = null;
  if (configDoc) {
    const reqId = `PMR-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    methodSelection = await PaymentMethodSelection.create({
      requestId: reqId,
      invoice: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      customer: invoice.customer?._id || invoice.customer || actorId,
      student: invoice.student?._id || invoice.student || null,
      requestedAmount: Number(invoice.balanceDue),
      paymentMethodConfig: configDoc._id,
      paymentMethodId: configDoc.paymentMethodId,
      paymentMethodName: configDoc.paymentMethodName,
      methodReference: resolvedMethodName,
      status: 'Awaiting Payment',
      paymentConfirmed: false,
      notes: `Selected ${configDoc.paymentMethodName} during invoice creation`,
      selectedBy: actorId || null,
    });

    if (invoice.selectedPaymentMethod !== configDoc.paymentMethodName) {
      await Invoice.updateOne(
        { _id: invoice._id },
        { $set: { selectedPaymentMethod: configDoc.paymentMethodName } }
      );
      invoice.selectedPaymentMethod = configDoc.paymentMethodName;
    }
  } else if (trimmedMethod) {
    await Invoice.updateOne(
      { _id: invoice._id },
      { $set: { selectedPaymentMethod: trimmedMethod } }
    );
    invoice.selectedPaymentMethod = trimmedMethod;
  }

  if (!generateLink) {
    return { methodSelection, paymentLink: null, invoicePaymentLink: null };
  }

  const clientBase = (baseClientUrl || config.clientUrl || 'https://aquafishinghub.com').replace(
    /\/+$/,
    ''
  );
  const mappedCustomer = await resolveCustomerRecord(
    invoice.customer?._id || invoice.customer || invoice.student
  );
  const resolvedGateway = ['PayTabs', 'TotalPay', 'Tabby'].find(
    (g) => g.toLowerCase() === resolvedMethodName.toLowerCase()
  ) || '';

  const token = crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 86400000);
  const publicPayUrl = `${clientBase}/pay/${token}`;

  const paymentLink = await PaymentLink.create({
    token,
    customerId: mappedCustomer?._id || null,
    leadId: leadId && mongoose.isValidObjectId(leadId) ? leadId : null,
    invoiceId: invoice._id,
    amount: Number(invoice.balanceDue),
    description: `Invoice ${invoice.invoiceNumber}${resolvedGateway ? ` (${resolvedGateway})` : ''}`,
    preferredGateway: resolvedGateway,
    status: 'pending',
    expiresAt,
    createdBy: actorId || null,
  });

  const linkId = `LNK-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const invoicePaymentLink = await InvoicePaymentLink.create({
    linkId,
    token,
    invoice: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    student: invoice.student?._id || invoice.student || null,
    customer: invoice.customer?._id || invoice.customer || actorId,
    amount: Number(invoice.balanceDue),
    currency: 'AED',
    provider: resolvedGateway || 'ERP Checkout',
    providerSessionId: token,
    paymentUrl: publicPayUrl,
    expiresAt,
    status: 'Active',
    createdBy: actorId || null,
  });

  // Ensure lead link association (does not mark paid, prepares Proposal Sent association if leadId provided)
  if (leadId) {
    await markLeadProposalSentOnLink({
      leadId,
      customerId: mappedCustomer?._id || invoice.customer,
      studentId: invoice.student,
      invoice,
      paymentUrl: publicPayUrl,
      amount: invoice.balanceDue,
      channel: resolvedGateway || 'Invoice Payment Link',
      actorId,
    });
  }

  return {
    methodSelection,
    paymentLink: {
      ...paymentLink.toObject(),
      paymentUrl: publicPayUrl,
    },
    invoicePaymentLink: invoicePaymentLink.toObject(),
    paymentUrl: publicPayUrl,
  };
}

/**
 * Section 3.2: Automatically associates a purchased MembershipPackage or Membership
 * with the student's Customer profile (idempotent — avoids duplicate active assignments).
 */
async function autoAssignMembershipFromInvoice({
  invoice,
  explicitMembershipPackageId = null,
  explicitMembershipId = null,
  actorId = null,
}) {
  if (!invoice) return null;

  const customer = await resolveCustomerRecord(
    invoice.student?._id || invoice.student || invoice.customer?._id || invoice.customer
  );
  if (!customer) return null;

  const createdAssignments = [];

  // 1. Resolve MembershipPackage(s)
  const pkgIds = new Set();
  if (explicitMembershipPackageId && mongoose.isValidObjectId(explicitMembershipPackageId)) {
    pkgIds.add(String(explicitMembershipPackageId));
  }
  for (const li of invoice.lineItems || []) {
    if (li.membershipPackageId && mongoose.isValidObjectId(li.membershipPackageId)) {
      pkgIds.add(String(li.membershipPackageId));
    }
  }

  if (pkgIds.size === 0 && Array.isArray(invoice.lineItems) && invoice.lineItems.length > 0) {
    // Match active MembershipPackage by exact name or packageCode inside line items
    const activePackages = await MembershipPackage.find({
      isArchived: { $ne: true },
      status: 'Active',
    })
      .select('_id packageCode name description version')
      .lean();

    for (const pkg of activePackages) {
      const codeLower = String(pkg.packageCode || '').toLowerCase();
      const nameLower = String(pkg.name || '').toLowerCase();
      const matched = invoice.lineItems.some((li) => {
        const text = `${li.item || ''} ${li.description || ''}`.toLowerCase();
        return (codeLower && text.includes(codeLower)) || (nameLower && text.includes(nameLower));
      });
      if (matched) pkgIds.add(String(pkg._id));
    }
  }

  for (const pid of pkgIds) {
    const pkg = await MembershipPackage.findById(pid).lean();
    if (!pkg) continue;

    const alreadyAssigned = await PackageMembershipAssignment.findOne({
      student: customer._id,
      package: pkg._id,
      status: { $in: ['Active', 'Completed'] },
    }).lean();

    if (!alreadyAssigned) {
      const mappings = await MembershipPackageProgram.find({ package: pkg._id })
        .populate('program', 'title code category status price')
        .sort({ displayOrder: 1, createdAt: 1 })
        .lean();

      const includedPrograms = mappings
        .filter((m) => m.program)
        .map((m) => ({
          program: m.program._id,
          title: m.program.title || '',
          code: m.program.code || '',
          category: m.program.category || '',
        }));

      const asgId = `ASG-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const created = await PackageMembershipAssignment.create({
        assignmentId: asgId,
        student: customer._id,
        package: pkg._id,
        packageCode: pkg.packageCode,
        packageName: pkg.name,
        packageDescription: pkg.description || '',
        packageVersion: pkg.version || 1,
        includedPrograms,
        totalPrograms: includedPrograms.length,
        assignmentDate: new Date(),
        assignedBy: actorId || invoice.createdBy || invoice.invoicedBy,
        status: 'Active',
        notes: `Auto-assigned from Invoice ${invoice.invoiceNumber}`,
      });
      createdAssignments.push({ type: 'package', assignment: created });
    }

    // Ensure a corresponding Membership + MembershipAssignment exists for granular completion tracking
    let linkedMembership = await Membership.findOne({ package: pkg._id });
    if (!linkedMembership) {
      const mappings = await MembershipPackageProgram.find({ package: pkg._id }).lean();
      if (mappings.length > 0) {
        const memCode = `MEM-${pkg.packageCode}`.slice(0, 40).toUpperCase();
        linkedMembership = await Membership.findOne({ membershipCode: memCode });
        if (!linkedMembership) {
          linkedMembership = await Membership.create({
            membershipCode: memCode,
            name: pkg.name,
            description: pkg.description || '',
            package: pkg._id,
            includedPrograms: mappings.map((m) => ({
              program: m.program,
              sessionsIncluded: 1,
            })),
            status: 'Active',
            createdBy: actorId || invoice.createdBy || null,
          });
        }
      }
    }

    if (linkedMembership) {
      await ensureMembershipAssignmentAndProgress(customer._id, linkedMembership, actorId, invoice);
    }
  }

  // 2. Resolve direct Membership plan purchase
  const memIds = new Set();
  if (explicitMembershipId && mongoose.isValidObjectId(explicitMembershipId)) {
    memIds.add(String(explicitMembershipId));
  }
  if (memIds.size === 0 && Array.isArray(invoice.lineItems) && invoice.lineItems.length > 0) {
    const activeMemberships = await Membership.find({
      isArchived: { $ne: true },
      status: 'Active',
    })
      .select('_id membershipCode name')
      .lean();

    for (const m of activeMemberships) {
      const codeLower = String(m.membershipCode || '').toLowerCase();
      const nameLower = String(m.name || '').toLowerCase();
      const matched = invoice.lineItems.some((li) => {
        const text = `${li.item || ''} ${li.description || ''}`.toLowerCase();
        return (codeLower && text.includes(codeLower)) || (nameLower && text.includes(nameLower));
      });
      if (matched) memIds.add(String(m._id));
    }
  }

  for (const mid of memIds) {
    const membership = await Membership.findById(mid).lean();
    if (!membership) continue;
    const asg = await ensureMembershipAssignmentAndProgress(customer._id, membership, actorId, invoice);
    if (asg) createdAssignments.push({ type: 'membership', assignment: asg });
  }

  return createdAssignments;
}

async function ensureMembershipAssignmentAndProgress(customerId, membership, actorId, invoice) {
  let assignment = await MembershipAssignment.findOne({
    membership: membership._id,
    student: customerId,
  });

  if (!assignment) {
    const now = new Date();
    const durationDays = Math.max(1, Number(membership.durationDays) || 365);
    const expiryDate = new Date(now.getTime() + durationDays * 86400000);
    assignment = await MembershipAssignment.create({
      membership: membership._id,
      student: customerId,
      assignedDate: now,
      expiryDate,
      status: 'Active',
      notes: invoice ? `Auto-associated from Invoice ${invoice.invoiceNumber}` : 'Auto-associated membership',
      assignedBy: actorId || null,
    });
  }

  const included = (membership.includedPrograms || []).filter((ip) => ip.program);
  if (included.length > 0) {
    const ops = included.map((ip) => ({
      updateOne: {
        filter: { assignment: assignment._id, program: ip.program._id || ip.program },
        update: {
          $setOnInsert: {
            assignment: assignment._id,
            membership: membership._id,
            student: customerId,
            program: ip.program._id || ip.program,
            status: 'Pending',
            completedAt: null,
            completedBy: null,
            updatedBy: actorId || null,
            history: [
              {
                action: 'INITIALIZED',
                previousStatus: null,
                newStatus: 'Pending',
                completedAtSnapshot: null,
                changedAt: new Date(),
                changedBy: actorId || null,
                notes: 'Program tracking initialized automatically upon membership association',
              },
            ],
          },
        },
        upsert: true,
      },
    }));
    await MembershipProgramProgress.bulkWrite(ops);
  }

  await syncAssignmentBalance(assignment._id, {
    actorId: actorId || null,
    notes: 'Initial balance computed on membership assignment',
  });

  return assignment;
}

/**
 * Attaches a created invoice back to a CalendarEvent registration when initiated from Calendar.
 */
async function attachInvoiceToCalendarRegistration({ calendarEventId, registrationId, invoice }) {
  if (!calendarEventId || !invoice?._id) return false;
  if (!mongoose.isValidObjectId(calendarEventId)) return false;

  const newStatus =
    invoice.status === 'Paid'
      ? 'Paid'
      : invoice.status === 'Partially Paid'
      ? 'Partially Paid'
      : 'Invoiced';

  if (registrationId && mongoose.isValidObjectId(registrationId)) {
    const res = await CalendarEvent.updateOne(
      { _id: calendarEventId, 'registrations._id': registrationId },
      {
        $set: {
          'registrations.$.invoice': invoice._id,
          'registrations.$.paymentStatus': newStatus,
        },
      }
    );
    return res.modifiedCount > 0;
  }

  if (invoice.student) {
    const res = await CalendarEvent.updateOne(
      { _id: calendarEventId, 'registrations.student': invoice.student },
      {
        $set: {
          'registrations.$.invoice': invoice._id,
          'registrations.$.paymentStatus': newStatus,
        },
      }
    );
    return res.modifiedCount > 0;
  }

  return false;
}

/**
 * Triggers all confirmed-payment workflows idempotently:
 * 1. Lead status automation (`PAYMENT_CONFIRMED` -> `won` via approved mapping)
 * 2. Invoice membership package auto-association
 * 3. Expire active InvoicePaymentLink when invoice reaches Paid
 */
async function triggerConfirmedPaymentAutomation({
  invoice = null,
  paymentTransaction = null,
  paymentLink = null,
  customerId = null,
  leadId = null,
  actorId = null,
}) {
  let resolvedInvoice = invoice;
  if (!resolvedInvoice && paymentLink?.invoiceId) {
    resolvedInvoice = await Invoice.findById(paymentLink.invoiceId);
  }
  if (!resolvedInvoice && paymentTransaction?.invoice) {
    resolvedInvoice = await Invoice.findById(paymentTransaction.invoice);
  }

  // Ensure lead payment reference exists when leadId was on paymentLink
  const resolvedLead = await resolveLeadForEntity({
    leadId: leadId || paymentLink?.leadId || null,
    customerId: customerId || paymentLink?.customerId || resolvedInvoice?.customer || null,
    studentId: resolvedInvoice?.student || null,
    invoice: resolvedInvoice,
  });

  if (resolvedLead) {
    await ensureLeadPaymentReference({
      lead: resolvedLead,
      customerId: customerId || paymentLink?.customerId || resolvedInvoice?.customer || null,
      studentId: resolvedInvoice?.student || null,
      invoice: resolvedInvoice,
      notes: 'Linked automatically on confirmed payment',
      actorId,
    });
  }

  let automationResult = null;
  try {
    automationResult = await leadPaymentAutomationService.processVerifiedPaymentEvent({
      provider: paymentTransaction?.provider || paymentLink?.preferredGateway || 'VerifiedPaymentEvent',
      eventType: 'PAYMENT_CONFIRMED',
      status: 'Completed',
      paymentTransaction,
      invoice: resolvedInvoice,
      paymentReference:
        paymentTransaction?.transactionId ||
        paymentTransaction?.providerTransactionId ||
        paymentLink?.token ||
        '',
      customerId: customerId || paymentLink?.customerId?._id || paymentLink?.customerId || null,
      studentId: resolvedInvoice?.student?._id || resolvedInvoice?.student || null,
      leadId: resolvedLead?._id || leadId || paymentLink?.leadId || null,
      signatureVerified: true,
      triggeredByUserId: actorId || null,
    });
  } catch (err) {
    console.warn('[erpWorkflowService] Lead payment automation warning:', err.message);
  }

  // Expire active payment links once invoice balance is settled
  if (resolvedInvoice && (resolvedInvoice.status === 'Paid' || Number(resolvedInvoice.balanceDue) <= 0)) {
    await Promise.all([
      InvoicePaymentLink.updateMany(
        { invoice: resolvedInvoice._id, status: 'Active' },
        { $set: { status: 'Expired' } }
      ),
      autoAssignMembershipFromInvoice({ invoice: resolvedInvoice, actorId }),
    ]);
  }

  return { automationResult, lead: resolvedLead };
}

/**
 * Syncs a paid PaymentLink (e.g., confirmed via /payment-links/public/:token/confirm or gateway callback):
 * updates linked Invoice balance & status (idempotently), InvoicePaymentLink, and Lead -> Won automation.
 */
async function syncPaidPaymentLinkWorkflow({ paymentLink, paymentTransaction = null, actorId = null }) {
  if (!paymentLink) return null;

  let updatedInvoice = null;
  if (paymentLink.invoiceId) {
    const invoice = await Invoice.findById(paymentLink.invoiceId);
    if (invoice && invoice.status !== 'Paid' && Number(invoice.balanceDue) > 0) {
      const paidAmt = Math.min(Number(paymentLink.amount || 0), Number(invoice.balanceDue || 0));
      if (paidAmt > 0) {
        const payCents = toCents(paidAmt);
        const newPaidCents = toCents(invoice.amountPaid) + payCents;
        const newDueCents = Math.max(0, toCents(invoice.totalAmount) - newPaidCents);
        invoice.amountPaid = fromCents(newPaidCents);
        invoice.balanceDue = fromCents(newDueCents);
        invoice.status = newDueCents <= 0 ? 'Paid' : 'Partially Paid';
        await invoice.save();
      }
    }
    updatedInvoice = invoice;
  }

  const resolvedGateway =
    paymentLink.preferredGateway || paymentTransaction?.provider || 'Payment Link';

  // Ensure a transaction reference exists for audit & idempotency
  const txRef =
    paymentTransaction || {
      transactionId: `LNKPAID-${paymentLink.token || paymentLink._id}`,
      provider: resolvedGateway,
      customer: paymentLink.customerId?._id || paymentLink.customerId || null,
      invoice: updatedInvoice?._id || null,
      amount: paymentLink.amount,
    };

  return triggerConfirmedPaymentAutomation({
    invoice: updatedInvoice,
    paymentTransaction: txRef,
    paymentLink,
    customerId: paymentLink.customerId?._id || paymentLink.customerId || null,
    leadId: paymentLink.leadId || null,
    actorId,
  });
}

module.exports = {
  resolveCustomerRecord,
  resolveWalletForStudent,
  resolveLeadForEntity,
  ensureLeadPaymentReference,
  markLeadProposalSentOnLink,
  applyWalletCreditToInvoice,
  createInvoicePaymentMethodAndLink,
  autoAssignMembershipFromInvoice,
  ensureMembershipAssignmentAndProgress,
  attachInvoiceToCalendarRegistration,
  triggerConfirmedPaymentAutomation,
  syncPaidPaymentLinkWorkflow,
};
