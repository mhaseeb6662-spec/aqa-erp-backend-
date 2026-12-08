/**
 * Migration: 20261207_create_membership_program_progress
 * ------------------------------------------------------------------
 * Safe, idempotent, addition-only migration:
 *  1. Ensures `membership_program_progress` collection exists.
 *  2. Synchronizes unique `{ assignment: 1, program: 1 }` and query indexes.
 *  3. Safely backfills initial `Pending` / `Completed` progress records for any existing
 *     `MembershipAssignment` documents using `$setOnInsert` (never overwrites existing records).
 *  4. Does NOT alter Attendance, Enrollment, Program Management, or Student Management tables.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipProgramProgress = require('../models/MembershipProgramProgress');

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

  await ensureCollection(db, 'membership_program_progress');
  await MembershipProgramProgress.syncIndexes();
  console.log('[Migration] Synchronized indexes for membership_program_progress');

  const assignments = await MembershipAssignment.find().lean();
  if (assignments.length > 0) {
    const membershipIds = Array.from(new Set(assignments.map((a) => String(a.membership))));
    const memberships = await Membership.find({ _id: { $in: membershipIds } }).lean();
    const membershipMap = new Map(memberships.map((m) => [String(m._id), m]));

    const ops = [];
    for (const assignment of assignments) {
      const m = membershipMap.get(String(assignment.membership));
      if (!m) continue;
      for (const ip of m.includedPrograms || []) {
        if (!ip.program) continue;
        const explicit = (assignment.programProgress || []).find(
          (pp) => String(pp.program) === String(ip.program)
        );
        const isDone = Boolean(explicit?.completed);
        ops.push({
          updateOne: {
            filter: { assignment: assignment._id, program: ip.program },
            update: {
              $setOnInsert: {
                assignment: assignment._id,
                membership: assignment.membership,
                student: assignment.student,
                program: ip.program,
                status: isDone ? 'Completed' : 'Pending',
                completedAt: isDone ? explicit?.completedAt || new Date() : null,
                completedBy: isDone ? explicit?.updatedBy || null : null,
                updatedBy: explicit?.updatedBy || null,
                history: [
                  {
                    action: isDone ? 'MARKED_COMPLETED' : 'INITIALIZED',
                    previousStatus: null,
                    newStatus: isDone ? 'Completed' : 'Pending',
                    completedAtSnapshot: isDone ? explicit?.completedAt || new Date() : null,
                    changedAt: new Date(),
                    changedBy: explicit?.updatedBy || null,
                    notes: 'Initialized via migration',
                  },
                ],
              },
            },
            upsert: true,
          },
        });
      }
    }

    if (ops.length > 0) {
      await MembershipProgramProgress.bulkWrite(ops);
      console.log(`[Migration] Ensured ${ops.length} program progress record(s) without overwriting existing data`);
    }
  }

  return { success: true };
}

if (require.main === module) {
  up()
    .then(() => {
      console.log('[Migration] 20261207_create_membership_program_progress completed successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Migration] Failed:', err);
      process.exit(1);
    });
}

module.exports = { up };
