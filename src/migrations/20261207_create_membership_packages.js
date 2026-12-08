/**
 * Migration: 20261207_create_membership_packages
 * ------------------------------------------------------------------
 * Safe, idempotent, addition-only migration for Multiple Programs Package Creation:
 *  1. Ensures `membership_packages` and `membership_package_programs` collections exist.
 *  2. Synchronizes indexes (including unique `{ package: 1, program: 1 }` constraint).
 *  3. Does NOT alter existing `programs` or any other existing ERP tables.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const MembershipPackage = require('../models/MembershipPackage');
const MembershipPackageProgram = require('../models/MembershipPackageProgram');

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

  await ensureCollection(db, 'membership_packages');
  await ensureCollection(db, 'membership_package_programs');

  await MembershipPackage.syncIndexes();
  await MembershipPackageProgram.syncIndexes();
  console.log('[Migration] Synchronized indexes for membership_packages and membership_package_programs');

  return { success: true };
}

if (require.main === module) {
  up()
    .then(() => {
      console.log('[Migration] 20261207_create_membership_packages completed successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Migration] Failed:', err);
      process.exit(1);
    });
}

module.exports = { up };
