require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const CreditTransaction = require('../models/CreditTransaction');
const Role = require('../models/Role');
const { DEFAULT_ROLES } = require('../config/rbac.constants');

async function up() {
  await connectDB();

  await CreditTransaction.syncIndexes();
  console.log('[Migration] Synchronized credit_transactions history & reversal audit indexes');

  for (const roleDef of DEFAULT_ROLES) {
    await Role.findOneAndUpdate(
      { slug: roleDef.slug },
      {
        $setOnInsert: {
          name: roleDef.name,
          description: roleDef.description,
          isSystem: roleDef.isSystem,
        },
        $addToSet: {
          permissions: { $each: roleDef.permissions },
        },
      },
      { upsert: true, new: true }
    );
  }
  console.log('[Migration] Synchronized RBAC permissions (including credit-wallets:export)');
}

async function down() {
  await connectDB();
  console.log('[Migration:down] Credit transaction history indexes migration rollback is non-destructive.');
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
