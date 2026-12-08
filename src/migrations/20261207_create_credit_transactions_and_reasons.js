require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const CreditReason = require('../models/CreditReason');
const CreditTransaction = require('../models/CreditTransaction');
const Role = require('../models/Role');
const { DEFAULT_ROLES } = require('../config/rbac.constants');

const DEFAULT_CREDIT_REASONS = [
  {
    code: 'SCHEDULE_ADJUSTMENT',
    label: 'Schedule Adjustment',
    description: 'Credit issued due to academy schedule adjustment or rescheduling.',
    isActive: true,
    isSystem: false,
  },
  {
    code: 'SESSION_CANCELLATION',
    label: 'Session / Program Cancellation Credit',
    description: 'Wallet credit added in place of a cancelled session or program.',
    isActive: true,
    isSystem: false,
  },
  {
    code: 'ALTERNATIVE_TO_REFUND',
    label: 'Alternative to Monetary Refund',
    description: 'Credit added to student wallet per request instead of monetary refund.',
    isActive: true,
    isSystem: false,
  },
  {
    code: 'GOODWILL_CREDIT',
    label: 'Goodwill / Customer Care Credit',
    description: 'Discretionary student care wallet credit authorized by management.',
    isActive: true,
    isSystem: false,
  },
  {
    code: 'OVERPAYMENT_CREDIT',
    label: 'Overpayment Allocation',
    description: 'Excess amount allocated to student wallet for future Academy use.',
    isActive: true,
    isSystem: false,
  },
  {
    code: 'OTHER',
    label: 'Other Authorized Reason',
    description: 'Other administrator-specified credit reason documented in description.',
    isActive: true,
    isSystem: false,
  },
];

async function ensureCollection(db, name) {
  const existing = await db.listCollections({ name }).toArray();
  if (existing.length === 0) {
    await db.createCollection(name);
    console.log(`[Migration] Created collection: ${name}`);
  } else {
    console.log(`[Migration] Collection already exists: ${name}`);
  }
}

async function up() {
  await connectDB();
  const db = mongoose.connection.db;

  await ensureCollection(db, 'credit_reasons');
  await ensureCollection(db, 'credit_transactions');

  await CreditReason.syncIndexes();
  await CreditTransaction.syncIndexes();
  console.log('[Migration] Synchronized indexes for credit_reasons and credit_transactions');

  for (const reason of DEFAULT_CREDIT_REASONS) {
    await CreditReason.findOneAndUpdate(
      { code: reason.code },
      { $setOnInsert: reason },
      { upsert: true, new: true }
    );
  }
  console.log('[Migration] Seeded configurable credit reasons');

  for (const roleDef of DEFAULT_ROLES) {
    await Role.findOneAndUpdate(
      { slug: roleDef.slug },
      {
        $setOnInsert: {
          name: roleDef.name,
          description: roleDef.description,
          isSystem: roleDef.isSystem,
        },
        $addToSet: {
          permissions: { $each: roleDef.permissions },
        },
      },
      { upsert: true, new: true }
    );
  }
  console.log('[Migration] Synchronized RBAC permissions for Add Credit functionality');
}

async function down() {
  await connectDB();
  const db = mongoose.connection.db;

  for (const colName of ['credit_transactions', 'credit_reasons']) {
    const existing = await db.listCollections({ name: colName }).toArray();
    if (existing.length > 0) {
      await db.dropCollection(colName);
      console.log(`[Migration:down] Dropped collection: ${colName}`);
    }
  }
}

if (require.main === module) {
  const action = process.argv[2] === 'down' ? down : up;
  action()
    .then(() => {
      console.log('[Migration] Done');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Migration] Failed:', err);
      process.exit(1);
    });
}

module.exports = { up, down };
