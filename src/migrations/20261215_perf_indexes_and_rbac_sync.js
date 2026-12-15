/**
 * Safe idempotent migration:
 * 1. Syncs newly added permissions in DEFAULT_ROLES into existing system roles using $addToSet
 *    (preserves any custom permissions added manually by administrators).
 * 2. Ensures performance indexes exist across core collections.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Role = require('../models/Role');
const { DEFAULT_ROLES } = require('../config/rbac.constants');

const Invoice = require('../models/Invoice');
const Customer = require('../models/Customer');
const Lead = require('../models/Lead');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const Notification = require('../models/Notification');
const Expense = require('../models/Expense');
const Schedule = require('../models/Schedule');
const Booking = require('../models/Booking');
const Activity = require('../models/Activity');
const Program = require('../models/Program');

async function run() {
  await connectDB();

  let syncedRoles = 0;
  for (const roleDef of DEFAULT_ROLES) {
    const existing = await Role.findOne({ slug: roleDef.slug });
    if (!existing) {
      await Role.create({
        name: roleDef.name,
        slug: roleDef.slug,
        description: roleDef.description,
        isSystem: roleDef.isSystem,
        permissions: roleDef.permissions,
      });
      syncedRoles += 1;
    } else {
      await Role.updateOne(
        { _id: existing._id },
        {
          $addToSet: { permissions: { $each: roleDef.permissions } },
        }
      );
      syncedRoles += 1;
    }
  }
  console.log(`[Migration 20261215] Synced permissions for ${syncedRoles} default roles.`);

  const indexedModels = [
    ['Invoice', Invoice],
    ['Customer', Customer],
    ['Lead', Lead],
    ['PaymentTransaction', PaymentTransaction],
    ['Refund', Refund],
    ['Notification', Notification],
    ['Expense', Expense],
    ['Schedule', Schedule],
    ['Booking', Booking],
    ['Activity', Activity],
    ['Program', Program],
  ];

  for (const [name, Model] of indexedModels) {
    try {
      await Model.createIndexes();
      console.log(`[Migration 20261215] Indexes ensured for ${name}`);
    } catch (err) {
      console.warn(`[Migration 20261215] Warning creating indexes for ${name}:`, err.message);
    }
  }

  await mongoose.disconnect();
  console.log('[Migration 20261215] Complete.');
}

if (require.main === module) {
  run()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[Migration 20261215] Failed:', err);
      process.exit(1);
    });
}

module.exports = { run };
