require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const PaymentMethodConfig = require('../models/PaymentMethodConfig');
const PaymentMethodSelection = require('../models/PaymentMethodSelection');

/**
 * Migration: Creates addition-only payment_method_configs & payment_method_selections collections
 * without modifying PaymentTransaction or existing Finance collections.
 */
async function ensureCollection(db, name) {
  const exists = await db.listCollections({ name }).hasNext();
  if (!exists) {
    await db.createCollection(name);
    console.log(`[Migration] Created collection: ${name}`);
  } else {
    console.log(`[Migration] Collection already exists: ${name}`);
  }
}

async function up() {
  await connectDB();
  const db = mongoose.connection.db;

  await ensureCollection(db, 'payment_method_configs');
  await ensureCollection(db, 'payment_method_selections');

  await PaymentMethodConfig.syncIndexes();
  await PaymentMethodSelection.syncIndexes();
  console.log('[Migration] Synchronized Payment Method Selection indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Payment Method Selection rollback is non-destructive.');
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
