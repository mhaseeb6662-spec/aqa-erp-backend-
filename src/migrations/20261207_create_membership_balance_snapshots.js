/**
 * Migration: 20261207_create_membership_balance_snapshots
 * ------------------------------------------------------------------
 * Safe, idempotent, addition-only migration:
 *  1. Ensures `membership_balance_snapshots` collection exists & syncs indexes.
 *  2. Computes & stores an initial balance snapshot for any existing `MembershipAssignment`
 *     that does not yet have a snapshot, without modifying any Finance/Student/Invoice tables.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipBalanceSnapshot = require('../models/MembershipBalanceSnapshot');
const { syncAssignmentBalance } = require('../services/membershipBalanceService');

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

  await ensureCollection(db, 'membership_balance_snapshots');
  await MembershipBalanceSnapshot.syncIndexes();
  console.log('[Migration] Synchronized indexes for membership_balance_snapshots');

  const assignments = await MembershipAssignment.find().select('_id').lean();
  let initializedCount = 0;
  for (const a of assignments) {
    const existingSnap = await MembershipBalanceSnapshot.exists({ assignment: a._id });
    if (!existingSnap) {
      await syncAssignmentBalance(a._id, {
        triggerEvent: 'INITIALIZED',
        notes: 'Initial balance snapshot created by migration',
        recordSnapshot: true,
      });
      initializedCount += 1;
    }
  }
  console.log(`[Migration] Initialized balance snapshots for ${initializedCount} assignment(s).`);

  return { success: true };
}

if (require.main === module) {
  up()
    .then(() => {
      console.log('[Migration] 20261207_create_membership_balance_snapshots completed successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Migration] Failed:', err);
      process.exit(1);
    });
}

module.exports = { up };
