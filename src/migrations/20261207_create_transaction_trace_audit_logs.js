require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const TransactionTraceAuditLog = require('../models/TransactionTraceAuditLog');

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

  await ensureCollection(db, 'transaction_trace_audit_logs');
  await TransactionTraceAuditLog.syncIndexes();
  console.log('[Migration] Synchronized indexes for transaction_trace_audit_logs');
}

async function down() {
  await connectDB();
  const db = mongoose.connection.db;

  const existing = await db.listCollections({ name: 'transaction_trace_audit_logs' }).toArray();
  if (existing.length > 0) {
    await db.dropCollection('transaction_trace_audit_logs');
    console.log('[Migration:down] Dropped collection: transaction_trace_audit_logs');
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
