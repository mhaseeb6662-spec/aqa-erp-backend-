require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const TaxConfiguration = require('../models/TaxConfiguration');
const TaxConfigurationAuditLog = require('../models/TaxConfigurationAuditLog');
const InvoiceTaxRecord = require('../models/InvoiceTaxRecord');

/**
 * Migration: Creates addition-only tax_configurations, tax_configuration_audit_logs,
 * and invoice_tax_records collections without inventing predefined legal tax policies
 * or modifying existing invoice/finance collections.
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

  await ensureCollection(db, 'tax_configurations');
  await ensureCollection(db, 'tax_configuration_audit_logs');
  await ensureCollection(db, 'invoice_tax_records');

  await TaxConfiguration.syncIndexes();
  await TaxConfigurationAuditLog.syncIndexes();
  await InvoiceTaxRecord.syncIndexes();
  console.log('[Migration] Synchronized Advanced Tax Management indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Tax Management rollback is non-destructive; historical records preserved.');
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
