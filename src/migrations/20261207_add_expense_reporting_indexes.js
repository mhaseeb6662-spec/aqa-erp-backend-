require('dotenv').config();
const connectDB = require('../config/db');
const Expense = require('../models/Expense');

/**
 * Migration: Synchronizes compound reporting indexes on expenses collection
 * for high-speed analytical aggregations (status, isVoided, expenseDate).
 */
async function up() {
  await connectDB();
  await Expense.syncIndexes();
  console.log('[Migration] Synchronized Expense reporting compound indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Expense reporting index migration rollback is non-destructive.');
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
