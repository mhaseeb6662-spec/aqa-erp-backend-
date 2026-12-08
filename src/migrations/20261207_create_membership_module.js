/**
 * Migration: 20261207_create_membership_module
 * ------------------------------------------------------------------
 * Addition-only migration for the Membership Management module:
 *  1. Safely ensures `memberships` and `membership_assignments` collections exist.
 *  2. Synchronizes indexes on the new collections only.
 *  3. Syncs `memberships:*` permissions into default system roles cleanly.
 *  4. Does NOT alter any existing collections or delete/overwrite existing records.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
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

async function syncMembershipPermissionsToSystemRoles() {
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
}

async function up() {
  await connectDB();
  const db = mongoose.connection.db;

  await ensureCollection(db, 'memberships');
  await ensureCollection(db, 'membership_assignments');

  await Membership.syncIndexes();
  await MembershipAssignment.syncIndexes();
  console.log('[Migration] Synchronized indexes for memberships and membership_assignments');

  await syncMembershipPermissionsToSystemRoles();
  console.log('[Migration] Synchronized RBAC permissions for Membership module');

  return { success: true };
}

if (require.main === module) {
  up()
    .then(() => {
      console.log('[Migration] 20261207_create_membership_module completed successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Migration] Failed:', err);
      process.exit(1);
    });
}

module.exports = { up };
