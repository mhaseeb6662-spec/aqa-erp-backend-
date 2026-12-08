require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const InvoicePaymentLink = require('../models/InvoicePaymentLink');
const PaymentLinkShareLog = require('../models/PaymentLinkShareLog');

/**
 * Migration: Creates addition-only invoice_payment_links & payment_link_share_logs
 * collections without modifying existing Finance or Payment tables.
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

  await ensureCollection(db, 'invoice_payment_links');
  await ensureCollection(db, 'payment_link_share_logs');

  await InvoicePaymentLink.syncIndexes();
  await PaymentLinkShareLog.syncIndexes();
  console.log('[Migration] Synchronized Email & WhatsApp Payment Link Sharing indexes');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Payment link sharing rollback is non-destructive.');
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
