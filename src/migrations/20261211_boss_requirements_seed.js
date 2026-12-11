const mongoose = require('mongoose');
const ExpenseCategory = require('../models/ExpenseCategory');
const LeadPaymentStatusMapping = require('../models/LeadPaymentStatusMapping');
const PaymentMethodConfig = require('../models/PaymentMethodConfig');
const User = require('../models/User');

const SECTION_9_EXPENSE_CATEGORIES = [
  {
    categoryId: 'CAT-BOAT-REPAIR',
    code: 'BOAT_REPAIR_MAINTENANCE',
    label: 'Boat Repair & Maintenance',
    description: 'Hull repairs, engine servicing, fiberglass work, and scheduled vessel maintenance.',
  },
  {
    categoryId: 'CAT-BOAT-EQUIP',
    code: 'BOAT_EQUIPMENT_EXPENSES',
    label: 'Boat Equipment Expenses',
    description: 'Marine electronics, safety gear, fishing tackle, GPS/sonar, and onboard equipment.',
  },
  {
    categoryId: 'CAT-GEN-MAINT',
    code: 'GENERAL_MAINTENANCE',
    label: 'General Maintenance',
    description: 'Facility upkeep, dock/marina maintenance, cleaning supplies, and general repairs.',
  },
  {
    categoryId: 'CAT-OPS-EXP',
    code: 'OPERATIONAL_EXPENSES',
    label: 'Operational Expenses',
    description: 'Utilities, marina fees, permits, licenses, insurance, and recurring operating costs.',
  },
  {
    categoryId: 'CAT-OTHER-BIZ',
    code: 'OTHER_BUSINESS_EXPENSES',
    label: 'Other Business Expenses',
    description: 'Administrative, marketing, training materials, and miscellaneous business expenses.',
  },
];

const DEFAULT_PAYMENT_METHODS = [
  {
    paymentMethodId: 'PM-PAYTABS',
    paymentMethodName: 'PayTabs',
    supportedBusinessMethod: 'PayTabs',
    description: 'Online card checkout and hosted payment link via PayTabs.',
    status: 'Active',
  },
  {
    paymentMethodId: 'PM-TOTALPAY',
    paymentMethodName: 'TotalPay',
    supportedBusinessMethod: 'TotalPay',
    description: 'Online payment gateway checkout via TotalPay.',
    status: 'Active',
  },
  {
    paymentMethodId: 'PM-TABBY',
    paymentMethodName: 'Tabby',
    supportedBusinessMethod: 'Tabby',
    description: 'Buy Now Pay Later installment checkout via Tabby.',
    status: 'Active',
  },
];

async function runMigration() {
  const adminUser = await User.findOne().sort({ createdAt: 1 }).select('_id').lean();
  const actorId = adminUser?._id || new mongoose.Types.ObjectId();

  // 1. Seed Section 9.2 exact Expense Categories (idempotent upsert by normalizedLabel)
  let categoriesSeeded = 0;
  for (const cat of SECTION_9_EXPENSE_CATEGORIES) {
    const normalizedLabel = cat.label.trim().toLowerCase();
    const existing = await ExpenseCategory.findOne({
      $or: [{ normalizedLabel }, { code: cat.code }],
    });
    if (!existing) {
      await ExpenseCategory.create({
        categoryId: cat.categoryId,
        code: cat.code,
        label: cat.label,
        normalizedLabel,
        description: cat.description,
        status: 'Active',
        isActive: true,
        createdBy: actorId,
        updatedBy: actorId,
      });
      categoriesSeeded++;
    } else {
      let changed = false;
      if (existing.label !== cat.label) {
        existing.label = cat.label;
        changed = true;
      }
      if (!existing.isActive || existing.status !== 'Active') {
        existing.isActive = true;
        existing.status = 'Active';
        changed = true;
      }
      if (changed) {
        existing.updatedBy = actorId;
        await existing.save();
        categoriesSeeded++;
      }
    }
  }

  // 2. Seed Section 2.2 confirmed payment -> Won pipeline stage automation rule
  let leadMappingCreated = false;
  const existingConfirmedRule = await LeadPaymentStatusMapping.findOne({
    eventType: 'PAYMENT_CONFIRMED',
    targetStage: 'won',
  });
  if (!existingConfirmedRule) {
    await LeadPaymentStatusMapping.create({
      eventType: 'PAYMENT_CONFIRMED',
      fromStages: ['new', 'contacted', 'qualified', 'proposal', 'negotiation'],
      targetStage: 'won',
      description: 'Automatically move lead to Won stage once associated payment is confirmed.',
      isActive: true,
      createdBy: actorId,
      updatedBy: actorId,
    });
    leadMappingCreated = true;
  } else if (!existingConfirmedRule.isActive) {
    existingConfirmedRule.isActive = true;
    existingConfirmedRule.updatedBy = actorId;
    await existingConfirmedRule.save();
    leadMappingCreated = true;
  }

  // 3. Seed Section 1.4 configured online payment methods (PayTabs, TotalPay, Tabby) if missing
  let methodsSeeded = 0;
  for (const pm of DEFAULT_PAYMENT_METHODS) {
    const normalizedName = pm.paymentMethodName.toLowerCase();
    const exists = await PaymentMethodConfig.findOne({ normalizedName }).lean();
    if (!exists) {
      await PaymentMethodConfig.create({
        ...pm,
        normalizedName,
        adminApproved: true,
        createdBy: actorId,
        updatedBy: actorId,
      });
      methodsSeeded++;
    }
  }

  return { categoriesSeeded, leadMappingCreated, methodsSeeded };
}

if (require.main === module) {
  require('dotenv').config();
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) {
    console.error('Missing MONGO_URI / MONGODB_URI');
    process.exit(1);
  }
  mongoose
    .connect(uri)
    .then(async () => {
      const res = await runMigration();
      console.log('Migration complete:', JSON.stringify(res));
      await mongoose.disconnect();
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}

module.exports = {
  runMigration,
  SECTION_9_EXPENSE_CATEGORIES,
  DEFAULT_PAYMENT_METHODS,
};
