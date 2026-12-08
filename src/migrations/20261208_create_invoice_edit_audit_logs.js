require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const InvoiceEditAuditLog = require('../models/InvoiceEditAuditLog');

/**
 * Migration: Creates addition-only invoice_edit_audit_logs collection & indexes
 * without altering existing invoices, payment_transactions, or refunds tables.
 */
async function up() {
  await connectDB();
  const db = mongoose.connection.db;
  const exists = await db.listCollections({ name: 'invoice_edit_audit_logs' }).hasNext();
  if (!exists) {
    await db.createCollection('invoice_edit_audit_logs');
    console.log('[Migration] Created collection: invoice_edit_audit_logs');
  } else {
    console.log('[Migration] Collection already exists: invoice_edit_audit_logs');
  }
  await InvoiceEditAuditLog.syncIndexes();
  console.log('[Migration] Synchronized invoice_edit_audit_logs indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Invoice edit audit logs rollback is non-destructive.');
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
