const mongoose = require('mongoose');
const Membership = require('../models/Membership');
const MembershipPackageProgram = require('../models/MembershipPackageProgram');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipProgramProgress = require('../models/MembershipProgramProgress');
const MembershipBalanceSnapshot = require('../models/MembershipBalanceSnapshot');
const Program = require('../models/Program');

/**
 * Resolves the deduplicated set of valid, currently existing Program IDs
 * included in a Membership (and optionally its linked MembershipPackage).
 * Excludes missing or invalid program references safely.
 */
async function resolveValidPackageProgramIds(membershipDoc) {
  if (!membershipDoc) return { validProgramIds: [], missingProgramIds: [] };

  const candidateIds = new Set();

  for (const ip of membershipDoc.includedPrograms || []) {
    const rawId = ip?.program?._id || ip?.program;
    if (rawId && mongoose.isValidObjectId(rawId)) {
      candidateIds.add(String(rawId));
    }
  }

  if (membershipDoc.package && mongoose.isValidObjectId(membershipDoc.package)) {
    const pkgLinks = await MembershipPackageProgram.find({
      package: membershipDoc.package,
    })
      .select('program')
      .lean();
    for (const link of pkgLinks) {
      if (link.program && mongoose.isValidObjectId(link.program)) {
        candidateIds.add(String(link.program));
      }
    }
  }

  const candidateList = Array.from(candidateIds);
  if (candidateList.length === 0) {
    return { validProgramIds: [], missingProgramIds: [] };
  }

  const existingPrograms = await Program.find({ _id: { $in: candidateList } })
    .select('_id')
    .lean();

  const existingSet = new Set(existingPrograms.map((p) => String(p._id)));
  const validProgramIds = candidateList.filter((id) => existingSet.has(id));
  const missingProgramIds = candidateList.filter((id) => !existingSet.has(id));

  return { validProgramIds, missingProgramIds };
}

/**
 * Calculates live remaining membership balance for one MembershipAssignment
 * directly from actual database records:
 *   Total Programs = valid deduplicated programs in membership/package
 *   Completed Programs = unique valid programs individually marked Completed
 *   Remaining Programs = max(0, Total Programs - Completed Programs)
 *   Completion Percentage = Total > 0 ? round((Completed / Total) * 100) : 0
 */
async function calculateAssignmentBalance(assignmentId) {
  if (!mongoose.isValidObjectId(assignmentId)) {
    return null;
  }

  const assignment = await MembershipAssignment.findById(assignmentId).lean();
  if (!assignment) return null;

  const membership = await Membership.findById(assignment.membership).lean();
  if (!membership) {
    return {
      assignmentId: assignment._id,
      membershipId: assignment.membership,
      studentId: assignment.student,
      totalPrograms: 0,
      completedPrograms: 0,
      remainingPrograms: 0,
      completionPercentage: 0,
      missingProgramIds: [],
      calculatedAt: new Date(),
    };
  }

  const { validProgramIds, missingProgramIds } = await resolveValidPackageProgramIds(membership);
  const validSet = new Set(validProgramIds);

  const progressDocs = await MembershipProgramProgress.find({
    assignment: assignment._id,
  })
    .select('program status')
    .lean();

  const completedValidSet = new Set();

  if (progressDocs.length > 0) {
    for (const doc of progressDocs) {
      const pId = String(doc.program);
      if (doc.status === 'Completed' && validSet.has(pId)) {
        completedValidSet.add(pId);
      }
    }
  } else {
    // Fallback for assignments created before MembershipProgramProgress rows exist
    for (const entry of assignment.programProgress || []) {
      const pId = String(entry.program);
      if (entry.completed && validSet.has(pId)) {
        completedValidSet.add(pId);
      }
    }
  }

  const totalPrograms = validProgramIds.length;
  const completedPrograms = Math.min(totalPrograms, completedValidSet.size);
  const remainingPrograms = Math.max(0, totalPrograms - completedPrograms);
  const completionPercentage =
    totalPrograms > 0 ? Math.round((completedPrograms / totalPrograms) * 100) : 0;

  return {
    assignmentId: assignment._id,
    membershipId: membership._id,
    studentId: assignment.student,
    totalPrograms,
    completedPrograms,
    remainingPrograms,
    completionPercentage,
    missingProgramIds,
    calculatedAt: new Date(),
  };
}

/**
 * Recalculates balance for an assignment, updates cached `balanceSummary` on
 * `MembershipAssignment`, and appends an immutable `MembershipBalanceSnapshot` audit record.
 */
async function syncAssignmentBalance(assignmentId, options = {}) {
  const {
    triggerEvent = 'MANUAL_RECALC',
    triggeredByProgram = null,
    performedBy = null,
    notes = '',
    recordSnapshot = true,
  } = options;

  const balance = await calculateAssignmentBalance(assignmentId);
  if (!balance) return null;

  await MembershipAssignment.findByIdAndUpdate(assignmentId, {
    $set: {
      balanceSummary: {
        totalPrograms: balance.totalPrograms,
        completedPrograms: balance.completedPrograms,
        remainingPrograms: balance.remainingPrograms,
        completionPercentage: balance.completionPercentage,
        lastCalculatedAt: balance.calculatedAt,
      },
    },
  });

  if (recordSnapshot) {
    await MembershipBalanceSnapshot.create({
      assignment: balance.assignmentId,
      membership: balance.membershipId,
      student: balance.studentId,
      totalPrograms: balance.totalPrograms,
      completedPrograms: balance.completedPrograms,
      remainingPrograms: balance.remainingPrograms,
      completionPercentage: balance.completionPercentage,
      triggerEvent,
      triggeredByProgram:
        triggeredByProgram && mongoose.isValidObjectId(triggeredByProgram)
          ? new mongoose.Types.ObjectId(triggeredByProgram)
          : null,
      performedBy:
        performedBy && mongoose.isValidObjectId(performedBy)
          ? new mongoose.Types.ObjectId(performedBy)
          : null,
      calculatedAt: balance.calculatedAt,
      notes: String(notes || '').trim(),
    });
  }

  return balance;
}

/**
 * Batch-computes live remaining membership balances for an array of assignments
 * without N+1 queries and with strict duplicate prevention.
 */
async function computeBalancesForAssignments(assignments) {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return new Map();
  }

  const membershipIds = Array.from(
    new Set(assignments.map((a) => String(a.membership?._id || a.membership)).filter(Boolean))
  );
  const assignmentIds = assignments.map((a) => a._id);

  const [memberships, progressDocs] = await Promise.all([
    Membership.find({ _id: { $in: membershipIds } }).lean(),
    MembershipProgramProgress.find({ assignment: { $in: assignmentIds } })
      .select('assignment program status')
      .lean(),
  ]);

  const membershipMap = new Map(memberships.map((m) => [String(m._id), m]));

  // Gather all candidate program IDs across all memberships + linked packages
  const pkgIds = memberships.map((m) => m.package).filter((id) => id && mongoose.isValidObjectId(id));
  const pkgLinks = pkgIds.length
    ? await MembershipPackageProgram.find({ package: { $in: pkgIds } }).lean()
    : [];
  const pkgProgramsMap = new Map();
  for (const link of pkgLinks) {
    const k = String(link.package);
    if (!pkgProgramsMap.has(k)) pkgProgramsMap.set(k, []);
    pkgProgramsMap.get(k).push(String(link.program));
  }

  const allCandidateProgramIds = new Set();
  const membershipCandidatePrograms = new Map();

  for (const m of memberships) {
    const mKey = String(m._id);
    const set = new Set();
    for (const ip of m.includedPrograms || []) {
      const rawId = ip?.program?._id || ip?.program;
      if (rawId && mongoose.isValidObjectId(rawId)) {
        const pId = String(rawId);
        set.add(pId);
        allCandidateProgramIds.add(pId);
      }
    }
    if (m.package && pkgProgramsMap.has(String(m.package))) {
      for (const pId of pkgProgramsMap.get(String(m.package))) {
        set.add(pId);
        allCandidateProgramIds.add(pId);
      }
    }
    membershipCandidatePrograms.set(mKey, set);
  }

  const existingPrograms = allCandidateProgramIds.size
    ? await Program.find({ _id: { $in: Array.from(allCandidateProgramIds) } })
        .select('_id')
        .lean()
    : [];
  const existingProgramSet = new Set(existingPrograms.map((p) => String(p._id)));

  const progressByAssignment = new Map();
  for (const doc of progressDocs) {
    const aKey = String(doc.assignment);
    if (!progressByAssignment.has(aKey)) progressByAssignment.set(aKey, []);
    progressByAssignment.get(aKey).push(doc);
  }

  const balanceMap = new Map();
  for (const a of assignments) {
    const aKey = String(a._id);
    const mKey = String(a.membership?._id || a.membership);
    const candSet = membershipCandidatePrograms.get(mKey) || new Set();
    const validSet = new Set(Array.from(candSet).filter((id) => existingProgramSet.has(id)));

    const docs = progressByAssignment.get(aKey) || [];
    const completedSet = new Set();
    if (docs.length > 0) {
      for (const doc of docs) {
        const pId = String(doc.program);
        if (doc.status === 'Completed' && validSet.has(pId)) {
          completedSet.add(pId);
        }
      }
    } else {
      for (const entry of a.programProgress || []) {
        const pId = String(entry.program);
        if (entry.completed && validSet.has(pId)) {
          completedSet.add(pId);
        }
      }
    }

    const totalPrograms = validSet.size;
    const completedPrograms = Math.min(totalPrograms, completedSet.size);
    const remainingPrograms = Math.max(0, totalPrograms - completedPrograms);
    const completionPercentage =
      totalPrograms > 0 ? Math.round((completedPrograms / totalPrograms) * 100) : 0;

    balanceMap.set(aKey, {
      totalPrograms,
      completedPrograms,
      remainingPrograms,
      completionPercentage,
    });
  }

  return balanceMap;
}

module.exports = {
  resolveValidPackageProgramIds,
  calculateAssignmentBalance,
  syncAssignmentBalance,
  computeBalancesForAssignments,
};
