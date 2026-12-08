require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const ExpenseCategory = require('../models/ExpenseCategory');
const ExpenseAuditLog = require('../models/ExpenseAuditLog');

/**
 * Migration: Enhances expense_categories (categoryId, normalizedLabel, status)
 * and expense_audit_logs indexes without inventing any predefined categories.
 */
async function up() {
  await connectDB();

  const existingCats = await ExpenseCategory.find({}).lean();
  for (const cat of existingCats) {
    const patch = {};
    if (!cat.categoryId) {
      patch.categoryId = `CAT-${Math.floor(1000 + Math.random() * 9000)}`;
    }
    if (!cat.normalizedLabel && cat.label) {
      patch.normalizedLabel = String(cat.label).trim().toLowerCase();
    }
    if (!cat.status) {
      patch.status = cat.isActive === false ? 'Inactive' : 'Active';
    }
    if (Object.keys(patch).length > 0) {
      await ExpenseCategory.updateOne({ _id: cat._id }, { $set: patch });
    }
  }

  await ExpenseCategory.syncIndexes();
  await ExpenseAuditLog.syncIndexes();
  console.log('[Migration] Synchronized enhanced ExpenseCategory & ExpenseAuditLog indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Expense category & history index migration rollback is non-destructive.');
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
