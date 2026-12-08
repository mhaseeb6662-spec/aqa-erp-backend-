require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const ManualInvoiceLog = require('../models/ManualInvoiceLog');

/**
 * Migration: Creates addition-only manual_invoice_logs collection & indexes
 * without modifying the existing invoices collection schema.
 */
async function up() {
  await connectDB();
  const db = mongoose.connection.db;
  const exists = await db.listCollections({ name: 'manual_invoice_logs' }).hasNext();
  if (!exists) {
    await db.createCollection('manual_invoice_logs');
    console.log('[Migration] Created collection: manual_invoice_logs');
  } else {
    console.log('[Migration] Collection already exists: manual_invoice_logs');
  }
  await ManualInvoiceLog.syncIndexes();
  console.log('[Migration] Synchronized manual_invoice_logs indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Manual invoice logs rollback is non-destructive.');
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
