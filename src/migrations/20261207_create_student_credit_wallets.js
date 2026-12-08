/**
 * Migration: 20261207_create_student_credit_wallets
 * ------------------------------------------------------------------
 * Safe, reversible, addition-only migration for the Student Credit Wallet module:
 *  - up():
 *      1. Creates `credit_wallets` and `credit_wallet_transactions` collections.
 *      2. Synchronizes unique indexes (`{ student: 1 }`, `{ walletCode: 1 }`, `{ transactionCode: 1 }`).
 *      3. Syncs `credit-wallets:*` RBAC permissions onto default system roles.
 *      4. Never alters or deletes any existing Finance, Student, Invoice, Payment, or Refund records.
 *  - down():
 *      1. Safely drops ONLY `credit_wallet_transactions` and `credit_wallets` collections.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const CreditWallet = require('../models/CreditWallet');
const CreditWalletTransaction = require('../models/CreditWalletTransaction');
const Role = require('../models/Role');
const { DEFAULT_ROLES } = require('../config/rbac.constants');

async function ensureCollection(db, collectionName) {
  const existing = await db.listCollections({ name: collectionName }).toArray();
  if (existing.length > 0) {
    console.log(`[Migration] Collection already exists: ${collectionName}`);
    return;
  }

  try {
    await db.createCollection(collectionName);
    console.log(`[Migration] Created collection: ${collectionName}`);
  } catch (err) {
    if (err.code === 48 || err.codeName === 'NamespaceExists') {
      console.log(`[Migration] Collection already exists: ${collectionName}`);
      return;
    }
    throw err;
  }
}

async function up() {
  await connectDB();
  const db = mongoose.connection.db;

  await ensureCollection(db, 'credit_wallets');
  await ensureCollection(db, 'credit_wallet_transactions');

  await CreditWallet.syncIndexes();
  await CreditWalletTransaction.syncIndexes();
  console.log('[Migration] Synchronized indexes for credit_wallets and credit_wallet_transactions');

  for (const roleDef of DEFAULT_ROLES) {
    await Role.findOneAndUpdate(
      { slug: roleDef.slug },
      {
        $setOnInsert: {
          name: roleDef.name,
          slug: roleDef.slug,
          description: roleDef.description,
          isSystem: roleDef.isSystem,
        },
        $set: { permissions: roleDef.permissions },
      },
      { upsert: true, new: true }
    );
  }
  console.log('[Migration] Synchronized RBAC permissions for Student Credit Wallet module');

  return { success: true };
}

async function down() {
  await connectDB();
  const db = mongoose.connection.db;
  const existing = (await db.listCollections().toArray()).map((c) => c.name);

  if (existing.includes('credit_wallet_transactions')) {
    await db.dropCollection('credit_wallet_transactions');
    console.log('[Migration:down] Dropped collection: credit_wallet_transactions');
  }
  if (existing.includes('credit_wallets')) {
    await db.dropCollection('credit_wallets');
    console.log('[Migration:down] Dropped collection: credit_wallets');
  }

  return { success: true };
}

if (require.main === module) {
  const direction = process.argv.includes('--down') ? down : up;
  direction()
    .then(() => {
      console.log('[Migration] 20261207_create_student_credit_wallets finished.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Migration] Failed:', err);
      process.exit(1);
    });
}

module.exports = { up, down };
