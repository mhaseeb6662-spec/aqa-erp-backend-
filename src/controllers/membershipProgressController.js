const mongoose = require('mongoose');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipProgramProgress = require('../models/MembershipProgramProgress');
const MembershipBalanceSnapshot = require('../models/MembershipBalanceSnapshot');
const Customer = require('../models/Customer');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');
const { computeMembershipDashboardData } = require('./membershipDashboardController');
const { calculateAssignmentBalance, syncAssignmentBalance } = require('../services/membershipBalanceService');

const ALLOWED_PROGRAM_STATUSES = ['Pending', 'Completed'];

/**
 * Ensures every program included in the membership has an individual
 * `MembershipProgramProgress` row for this assignment using `$setOnInsert`
 * (never creates duplicates and never modifies existing completion records).
 */
async function ensureProgressRecordsForAssignment(assignmentDoc, membershipDoc, actorId = null) {
  if (!assignmentDoc || !membershipDoc) return;
  const included = (membershipDoc.includedPrograms || []).filter((ip) => ip.program);
  if (included.length === 0) return;

  const ops = included.map((ip) => ({
    updateOne: {
      filter: {
        assignment: assignmentDoc._id,
        program: ip.program._id || ip.program,
      },
      update: {
        $setOnInsert: {
          assignment: assignmentDoc._id,
          membership: membershipDoc._id,
          student: assignmentDoc.student?._id || assignmentDoc.student,
          program: ip.program._id || ip.program,
          status: 'Pending',
          completedAt: null,
          completedBy: null,
          updatedBy: actorId || null,
          history: [
            {
              action: 'INITIALIZED',
              previousStatus: null,
              newStatus: 'Pending',
              completedAtSnapshot: null,
              changedAt: new Date(),
              changedBy: actorId || null,
              notes: 'Program tracking initialized',
            },
          ],
        },
      },
      upsert: true,
    },
  }));

  await MembershipProgramProgress.bulkWrite(ops);
}

/**
 * Builds full individual program progress payload for one assigned membership.
 */
async function buildAssignmentProgressPayload(assignmentId) {
  const assignment = await MembershipAssignment.findById(assignmentId)
    .populate('student', 'fullName firstName lastName email phone city source')
    .populate('assignedBy', 'fullName email')
    .lean();

  if (!assignment || !assignment.student) {
    return null;
  }

  const membership = await Membership.findById(assignment.membership)
    .populate('includedPrograms.program', 'title code category level price sessionsCount status')
    .lean();

  if (!membership) {
    return null;
  }

  await ensureProgressRecordsForAssignment(assignment, membership);

  const progressDocs = await MembershipProgramProgress.find({
    assignment: assignment._id,
  })
    .populate('program', 'title code category level price sessionsCount status')
    .populate('completedBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .populate('history.changedBy', 'fullName email')
    .lean();

  const progressByProgramId = new Map(
    progressDocs.filter((d) => d.program).map((d) => [String(d.program._id || d.program), d])
  );

  const programs = [];
  const completedPrograms = [];
  const pendingPrograms = [];
  const completionHistory = [];

  for (const ip of membership.includedPrograms || []) {
    if (!ip.program) continue;
    const pDoc = ip.program;
    const pId = String(pDoc._id);
    const rec = progressByProgramId.get(pId);

    const status = rec?.status === 'Completed' ? 'Completed' : 'Pending';
    const item = {
      _id: rec?._id || null,
      program: pDoc,
      status,
      completedAt: rec?.completedAt || null,
      completedBy: rec?.completedBy || null,
      updatedBy: rec?.updatedBy || null,
      notes: rec?.notes || '',
      history: rec?.history || [],
    };

    programs.push(item);
    if (status === 'Completed') {
      completedPrograms.push(item);
    } else {
      pendingPrograms.push(item);
    }

    for (const h of rec?.history || []) {
      completionHistory.push({
        programId: pDoc._id,
        programTitle: pDoc.title,
        programCode: pDoc.code || '',
        action: h.action,
        previousStatus: h.previousStatus,
        newStatus: h.newStatus,
        completedAtSnapshot: h.completedAtSnapshot,
        changedAt: h.changedAt,
        changedBy: h.changedBy || null,
        notes: h.notes || '',
      });
    }
  }

  completionHistory.sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt));

  const [balance, balanceSnapshots] = await Promise.all([
    calculateAssignmentBalance(assignment._id),
    MembershipBalanceSnapshot.find({ assignment: assignment._id })
      .populate('triggeredByProgram', 'title code')
      .populate('performedBy', 'fullName email')
      .sort({ calculatedAt: -1, createdAt: -1 })
      .limit(25)
      .lean(),
  ]);

  const totalPrograms = balance ? balance.totalPrograms : programs.length;
  const completedCount = balance ? balance.completedPrograms : completedPrograms.length;
  const pendingCount = balance ? balance.remainingPrograms : pendingPrograms.length;
  const progressPercentage = balance
    ? balance.completionPercentage
    : totalPrograms > 0
    ? Math.round((completedCount / totalPrograms) * 100)
    : 0;

  return {
    assignment: {
      _id: assignment._id,
      status: assignment.status,
      assignedDate: assignment.assignedDate,
      expiryDate: assignment.expiryDate,
      assignedBy: assignment.assignedBy || null,
    },
    membership: {
      _id: membership._id,
      membershipCode: membership.membershipCode,
      name: membership.name,
      description: membership.description,
      status: membership.status,
    },
    student: assignment.student,
    totalPrograms,
    completedCount,
    pendingCount,
    remainingPrograms: pendingCount,
    progressPercentage,
    balance,
    balanceSnapshots,
    programs,
    completedPrograms,
    pendingPrograms,
    completionHistory,
  };
}

/**
 * GET /api/v1/memberships/progress
 * Lists all assigned student memberships with individual program progress counts.
 */
exports.listAssignmentProgress = catchAsync(async (req, res) => {
  const {
    search = '',
    membershipId = '',
    completionState = 'all', // 'all' | 'completed' | 'in_progress' | 'pending'
    page = 1,
    limit = 10,
  } = req.query;

  const assignmentFilter = { status: { $ne: 'Archived' } };

  if (membershipId) {
    if (!mongoose.isValidObjectId(membershipId)) {
      throw new AppError('Invalid membershipId filter.', 400);
    }
    assignmentFilter.membership = new mongoose.Types.ObjectId(membershipId);
  }

  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    const [matchingStudents, matchingMemberships] = await Promise.all([
      Customer.find({ $or: [{ fullName: regex }, { email: regex }, { phone: regex }] }).distinct('_id'),
      Membership.find({ $or: [{ name: regex }, { membershipCode: regex }] }).distinct('_id'),
    ]);
    assignmentFilter.$or = [
      { student: { $in: matchingStudents } },
      { membership: { $in: matchingMemberships } },
    ];
  }

  const assignments = await MembershipAssignment.find(assignmentFilter)
    .populate('student', 'fullName email phone')
    .populate({
      path: 'membership',
      select: 'membershipCode name status includedPrograms',
      populate: { path: 'includedPrograms.program', select: 'title code category' },
    })
    .sort({ assignedDate: -1 })
    .lean();

  const validAssignments = assignments.filter((a) => Boolean(a.student) && Boolean(a.membership));
  const assignmentIds = validAssignments.map((a) => a._id);

  const progressRecords = assignmentIds.length
    ? await MembershipProgramProgress.find({ assignment: { $in: assignmentIds } })
        .populate('completedBy', 'fullName email')
        .lean()
    : [];

  const progressMap = new Map(); // `${assignmentId}:${programId}` -> progressRecord
  for (const rec of progressRecords) {
    progressMap.set(`${String(rec.assignment)}:${String(rec.program)}`, rec);
  }

  let rows = validAssignments.map((a) => {
    const m = a.membership;
    const included = (m.includedPrograms || []).filter((ip) => Boolean(ip.program));
    const programsList = included.map((ip) => {
      const prog = ip.program;
      const rec = progressMap.get(`${String(a._id)}:${String(prog._id)}`);
      const status = rec?.status === 'Completed' ? 'Completed' : 'Pending';
      return {
        programId: prog._id,
        title: prog.title,
        code: prog.code || '',
        status,
        completedAt: rec?.completedAt || null,
        completedBy: rec?.completedBy || null,
      };
    });

    const totalPrograms = programsList.length;
    const completedCount = programsList.filter((p) => p.status === 'Completed').length;
    const pendingCount = totalPrograms - completedCount;
    const progressPercentage =
      totalPrograms > 0 ? Math.round((completedCount / totalPrograms) * 100) : 0;

    return {
      assignmentId: a._id,
      assignmentStatus: a.status,
      assignedDate: a.assignedDate,
      expiryDate: a.expiryDate,
      membership: {
        _id: m._id,
        membershipCode: m.membershipCode,
        name: m.name,
        status: m.status,
      },
      student: a.student,
      totalPrograms,
      completedCount,
      pendingCount,
      progressPercentage,
      programs: programsList,
    };
  });

  if (completionState === 'completed') {
    rows = rows.filter((r) => r.totalPrograms > 0 && r.completedCount === r.totalPrograms);
  } else if (completionState === 'in_progress') {
    rows = rows.filter((r) => r.completedCount > 0 && r.completedCount < r.totalPrograms);
  } else if (completionState === 'pending') {
    rows = rows.filter((r) => r.completedCount === 0);
  }

  const total = rows.length;
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const startIndex = (pageNum - 1) * limitNum;
  const paginated = rows.slice(startIndex, startIndex + limitNum);

  return sendResponse(res, 200, 'Membership program progress fetched successfully.', paginated, {
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.max(Math.ceil(total / limitNum), 1),
  });
});

/**
 * GET /api/v1/memberships/assignments/:assignmentId/progress
 * Returns full individual program progress, completed/pending lists, and history.
 */
exports.getAssignmentProgress = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.assignmentId)) {
    return next(new AppError('Invalid assignment ID.', 400));
  }

  const payload = await buildAssignmentProgressPayload(req.params.assignmentId);
  if (!payload) {
    return next(new AppError('Assigned membership record not found.', 404));
  }

  return sendResponse(res, 200, 'Assignment program progress fetched successfully.', payload);
});

/**
 * PATCH /api/v1/memberships/assignments/:assignmentId/programs/:programId/progress
 * Marks ONE specific program inside an assigned membership as 'Completed' or 'Pending'.
 * Business rule: Updating one program NEVER automatically completes other programs.
 */
exports.updateIndividualProgramProgress = catchAsync(async (req, res, next) => {
  const { assignmentId, programId } = req.params;
  if (!mongoose.isValidObjectId(assignmentId) || !mongoose.isValidObjectId(programId)) {
    return next(new AppError('Invalid assignment ID or program ID.', 400));
  }

  const { status, completedAt, notes = '' } = req.body;
  if (!status || !ALLOWED_PROGRAM_STATUSES.includes(status)) {
    return next(
      new AppError(`Invalid status. Allowed values: ${ALLOWED_PROGRAM_STATUSES.join(', ')}`, 400)
    );
  }

  const assignment = await MembershipAssignment.findById(assignmentId);
  if (!assignment) {
    return next(new AppError('Assigned membership record not found.', 404));
  }

  const membership = await Membership.findById(assignment.membership).lean();
  if (!membership) {
    return next(new AppError('Parent membership record not found.', 404));
  }

  const isProgramIncluded = (membership.includedPrograms || []).some(
    (ip) => String(ip.program) === String(programId)
  );
  if (!isProgramIncluded) {
    return next(new AppError('This program is not included in the assigned membership.', 400));
  }

  // Ensure all included programs have initialized tracking rows first (Pending if new)
  await ensureProgressRecordsForAssignment(assignment, membership, req.user?._id);

  const progressDoc = await MembershipProgramProgress.findOne({
    assignment: assignment._id,
    program: new mongoose.Types.ObjectId(programId),
  });

  if (!progressDoc) {
    return next(new AppError('Program progress record could not be resolved.', 404));
  }

  let parsedCompletedAt = null;
  if (status === 'Completed') {
    if (completedAt) {
      const d = new Date(completedAt);
      if (Number.isNaN(d.getTime())) {
        return next(new AppError('Invalid completion date provided.', 400));
      }
      parsedCompletedAt = d;
    } else {
      parsedCompletedAt = new Date();
    }
  }

  const previousStatus = progressDoc.status;
  progressDoc.status = status;
  progressDoc.completedAt = status === 'Completed' ? parsedCompletedAt : null;
  progressDoc.completedBy = status === 'Completed' ? req.user?._id || null : null;
  progressDoc.updatedBy = req.user?._id || null;
  progressDoc.notes = String(notes || '').trim();

  progressDoc.history.push({
    action: status === 'Completed' ? 'MARKED_COMPLETED' : 'MARKED_PENDING',
    previousStatus,
    newStatus: status,
    completedAtSnapshot: progressDoc.completedAt,
    changedAt: new Date(),
    changedBy: req.user?._id || null,
    notes: String(notes || '').trim(),
  });

  await progressDoc.save();

  // Keep legacy array synced on MembershipAssignment for backward compatibility
  const idx = (assignment.programProgress || []).findIndex(
    (pp) => String(pp.program) === String(programId)
  );
  const syncedEntry = {
    program: new mongoose.Types.ObjectId(programId),
    sessionsCompleted: status === 'Completed' ? 1 : 0,
    completed: status === 'Completed',
    completedAt: progressDoc.completedAt,
    updatedBy: req.user?._id || null,
  };
  if (idx >= 0) {
    assignment.programProgress[idx] = syncedEntry;
  } else {
    assignment.programProgress.push(syncedEntry);
  }
  await assignment.save();

  // Automatically recalculate & record balance snapshot for this assignment
  await syncAssignmentBalance(assignment._id, {
    triggerEvent: status === 'Completed' ? 'PROGRAM_COMPLETED' : 'PROGRAM_PENDING',
    triggeredByProgram: programId,
    performedBy: req.user?._id || null,
    notes: String(notes || '').trim() || `Marked ${status}`,
    recordSnapshot: true,
  });

  const [updatedPayload, dashboardData] = await Promise.all([
    buildAssignmentProgressPayload(assignment._id),
    computeMembershipDashboardData({}),
  ]);

  return sendResponse(res, 200, 'Individual program completion updated successfully.', {
    progress: updatedPayload,
    dashboardStats: dashboardData.stats,
  });
});

module.exports.ensureProgressRecordsForAssignment = ensureProgressRecordsForAssignment;
module.exports.buildAssignmentProgressPayload = buildAssignmentProgressPayload;
