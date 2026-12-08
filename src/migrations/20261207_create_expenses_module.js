require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const ExpenseCategory = require('../models/ExpenseCategory');
const Expense = require('../models/Expense');
const ExpenseAuditLog = require('../models/ExpenseAuditLog');
const Role = require('../models/Role');
const { DEFAULT_ROLES } = require('../config/rbac.constants');

const DEFAULT_EXPENSE_CATEGORIES = [
  { code: 'FUEL_BOAT_OPS', label: 'Fuel & Boat Operations', description: 'Marine fuel, docking, and vessel operating costs.' },
  { code: 'EQUIPMENT_GEAR', label: 'Equipment & Fishing Gear', description: 'Rods, tackle, kayaks, safety vests, and supplies.' },
  { code: 'MAINTENANCE_REPAIRS', label: 'Maintenance & Repairs', description: 'Scheduled boat, engine, and facility maintenance.' },
  { code: 'FACILITY_UTILITIES', label: 'Facility & Utilities', description: 'Branch rent, electricity, water, and internet.' },
  { code: 'STAFF_TRAINING', label: 'Staff & Training', description: 'Certifications, safety training, and instructor supplies.' },
  { code: 'MARKETING_EVENTS', label: 'Marketing & Events', description: 'Academy campaigns, competitions, and promotional costs.' },
  { code: 'OFFICE_ADMIN', label: 'Office & Administrative', description: 'Stationery, software subscriptions, and admin expenses.' },
  { code: 'OTHER', label: 'Other Business Expense', description: 'Miscellaneous authorized operational expenses.' },
];

async function ensureCollection(db, name) {
  const existing = await db.listCollections({ name }).toArray();
  if (existing.length === 0) {
    try {
      await db.createCollection(name);
      console.log(`[Migration] Created collection: ${name}`);
    } catch (err) {
      if (err?.code === 48 || err?.codeName === 'NamespaceExists') {
        console.log(`[Migration] Collection already exists: ${name}`);
      } else {
        throw err;
      }
    }
  } else {
    console.log(`[Migration] Collection already exists: ${name}`);
  }
}

async function up() {
  await connectDB();
  const db = mongoose.connection.db;

  await ensureCollection(db, 'expense_categories');
  await ensureCollection(db, 'expenses');
  await ensureCollection(db, 'expense_audit_logs');

  await ExpenseCategory.syncIndexes();
  await Expense.syncIndexes();
  await ExpenseAuditLog.syncIndexes();
  console.log('[Migration] Synchronized indexes for expense_categories, expenses, expense_audit_logs');

  for (const cat of DEFAULT_EXPENSE_CATEGORIES) {
    await ExpenseCategory.findOneAndUpdate(
      { code: cat.code },
      { $setOnInsert: { ...cat, isActive: true } },
      { upsert: true, new: true }
    );
  }
  console.log('[Migration] Seeded configurable expense categories');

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
  console.log('[Migration] Synchronized RBAC permissions for Expenses module');
}

async function down() {
  await connectDB();
  const db = mongoose.connection.db;

  for (const colName of ['expense_audit_logs', 'expenses', 'expense_categories']) {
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
