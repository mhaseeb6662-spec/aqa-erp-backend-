require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const CreditApplication = require('../models/CreditApplication');
const CreditReportAuditLog = require('../models/CreditReportAuditLog');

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

  await ensureCollection(db, 'credit_applications');
  await ensureCollection(db, 'credit_report_audit_logs');

  await CreditApplication.syncIndexes();
  await CreditReportAuditLog.syncIndexes();
  console.log('[Migration] Synchronized indexes for credit_applications and credit_report_audit_logs');
}

async function down() {
  await connectDB();
  const db = mongoose.connection.db;

  for (const colName of ['credit_applications', 'credit_report_audit_logs']) {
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
