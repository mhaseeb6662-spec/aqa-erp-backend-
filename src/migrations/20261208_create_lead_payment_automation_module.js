require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const LeadPaymentStatusMapping = require('../models/LeadPaymentStatusMapping');
const LeadPaymentReference = require('../models/LeadPaymentReference');
const LeadPaymentStatusAudit = require('../models/LeadPaymentStatusAudit');
const LeadPaymentEventLog = require('../models/LeadPaymentEventLog');

/**
 * Migration: Creates addition-only tables for Automatic Lead Status Updates after
 * Confirmed Payments without altering Lead, Customer, Invoice, or Payment collections.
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

  await ensureCollection(db, 'lead_payment_status_mappings');
  await ensureCollection(db, 'lead_payment_references');
  await ensureCollection(db, 'lead_payment_status_audits');
  await ensureCollection(db, 'lead_payment_event_logs');

  await LeadPaymentStatusMapping.syncIndexes();
  await LeadPaymentReference.syncIndexes();
  await LeadPaymentStatusAudit.syncIndexes();
  await LeadPaymentEventLog.syncIndexes();
  console.log('[Migration] Synchronized Lead Payment Automation indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Lead Payment Automation rollback is non-destructive.');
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
