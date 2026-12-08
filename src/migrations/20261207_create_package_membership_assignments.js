require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const PackageMembershipAssignment = require('../models/PackageMembershipAssignment');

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

  await ensureCollection(db, 'package_membership_assignments');
  await PackageMembershipAssignment.syncIndexes();
  console.log('[Migration] Synchronized indexes for package_membership_assignments');
}

async function down() {
  await connectDB();
  const db = mongoose.connection.db;

  const existing = await db.listCollections({ name: 'package_membership_assignments' }).toArray();
  if (existing.length > 0) {
    await db.dropCollection('package_membership_assignments');
    console.log('[Migration:down] Dropped collection: package_membership_assignments');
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
