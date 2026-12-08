const mongoose = require('mongoose');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipProgramProgress = require('../models/MembershipProgramProgress');
const MembershipBalanceSnapshot = require('../models/MembershipBalanceSnapshot');
const { computeBalancesForAssignments, syncAssignmentBalance } = require('../services/membershipBalanceService');
const Program = require('../models/Program');
const Customer = require('../models/Customer');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ALLOWED_STATUSES = ['Active', 'Inactive', 'Draft', 'Archived'];

/**
 * Generates a unique human-readable Membership ID (e.g. MEM-1042).
 */
async function generateUniqueMembershipCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `MEM-${suffix}`;
    const exists = await Membership.exists({ membershipCode: candidate });
    if (!exists) return candidate;
  }
  return `MEM-${Date.now().toString().slice(-6)}`;
}

/**
 * Normalizes includedPrograms from either [programId] or [{ program, sessionsIncluded, notes }]
 * and verifies all referenced programs exist via read-only lookup.
 */
async function normalizeAndValidatePrograms(rawPrograms) {
  if (rawPrograms === undefined) return undefined;
  if (!Array.isArray(rawPrograms)) {
    throw new AppError('includedPrograms must be an array.', 400);
  }

  const dedupedMap = new Map();
  for (const entry of rawPrograms) {
    const programId = typeof entry === 'string' ? entry : entry?.program?._id || entry?.program || entry?._id;
    if (!programId || !mongoose.isValidObjectId(programId)) {
      throw new AppError('One or more included program IDs are invalid.', 400);
    }
    const key = String(programId);
    const sessionsIncluded = Math.max(1, Number(typeof entry === 'object' ? entry?.sessionsIncluded : 1) || 1);
    const notes = typeof entry === 'object' && entry?.notes ? String(entry.notes).trim() : '';
    dedupedMap.set(key, {
      program: new mongoose.Types.ObjectId(key),
      sessionsIncluded,
      notes,
    });
  }

  const programIds = Array.from(dedupedMap.keys());
  if (programIds.length > 0) {
    const existingCount = await Program.countDocuments({ _id: { $in: programIds } });
    if (existingCount !== programIds.length) {
      throw new AppError('One or more selected programs were not found.', 400);
    }
  }

  return Array.from(dedupedMap.values());
}

/**
 * Validates student IDs against existing Customer records (read-only) and syncs
 * MembershipAssignment records inside the new `membership_assignments` collection.
 */
async function syncStudentAssignments(membershipDoc, rawStudentIds, actorId, mode = 'replace') {
  if (rawStudentIds === undefined) return;
  if (!Array.isArray(rawStudentIds)) {
    throw new AppError('assignedStudentIds must be an array.', 400);
  }

  const uniqueIds = Array.from(
    new Set(rawStudentIds.map((id) => String(typeof id === 'object' ? id?._id || id?.student || id : id)).filter(Boolean))
  );

  for (const id of uniqueIds) {
    if (!mongoose.isValidObjectId(id)) {
      throw new AppError('One or more selected student IDs are invalid.', 400);
    }
  }

  if (uniqueIds.length > 0) {
    const foundCount = await Customer.countDocuments({ _id: { $in: uniqueIds } });
    if (foundCount !== uniqueIds.length) {
      throw new AppError('One or more selected students do not exist.', 400);
    }
  }

  const now = new Date();
  const durationDays = Math.max(1, Number(membershipDoc.durationDays) || 365);
  const expiryDate = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);

  if (mode === 'replace') {
    const removedIds = await MembershipAssignment.find({
      membership: membershipDoc._id,
      student: { $nin: uniqueIds },
    }).distinct('_id');
    if (removedIds.length > 0) {
      await Promise.all([
        MembershipProgramProgress.deleteMany({ assignment: { $in: removedIds } }),
        MembershipBalanceSnapshot.deleteMany({ assignment: { $in: removedIds } }),
      ]);
    }
    await MembershipAssignment.deleteMany({
      membership: membershipDoc._id,
      student: { $nin: uniqueIds },
    });
  }

  if (uniqueIds.length > 0) {
    const ops = uniqueIds.map((studentId) => ({
      updateOne: {
        filter: { membership: membershipDoc._id, student: new mongoose.Types.ObjectId(studentId) },
        update: {
          $setOnInsert: {
            membership: membershipDoc._id,
            student: new mongoose.Types.ObjectId(studentId),
            assignedDate: now,
            expiryDate,
            assignedBy: actorId || null,
          },
          $set: {
            status: membershipDoc.status === 'Archived' ? 'Archived' : 'Active',
          },
        },
        upsert: true,
      },
    }));
    await MembershipAssignment.bulkWrite(ops);

    const syncedAssignments = await MembershipAssignment.find({
      membership: membershipDoc._id,
      student: { $in: uniqueIds.map((id) => new mongoose.Types.ObjectId(id)) },
    }).select('_id').lean();

    for (const sa of syncedAssignments) {
      await syncAssignmentBalance(sa._id, {
        triggerEvent: 'PACKAGE_SYNC',
        performedBy: actorId || null,
        notes: 'Membership assignment synced',
        recordSnapshot: true,
      });
    }
  }
}

/**
 * Hydrates membership documents with populated programs and assigned students.
 */
async function hydrateMembershipById(membershipId) {
  const membership = await Membership.findById(membershipId)
    .populate('includedPrograms.program', 'title code category level price sessionsCount durationWeeks status')
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .populate('archivedBy', 'fullName email')
    .lean();

  if (!membership) return null;

  const assignments = await MembershipAssignment.find({ membership: membership._id })
    .populate('student', 'fullName firstName lastName email phone city source convertedAt')
    .populate('assignedBy', 'fullName email')
    .sort({ assignedDate: -1 })
    .lean();

  const validAssignments = assignments.filter((a) => a.student);
  const balanceMap = await computeBalancesForAssignments(validAssignments);
  const assignmentsWithBalances = validAssignments.map((a) => ({
    ...a,
    balance: balanceMap.get(String(a._id)) || {
      totalPrograms: membership.includedPrograms?.length || 0,
      completedPrograms: 0,
      remainingPrograms: membership.includedPrograms?.length || 0,
      completionPercentage: 0,
    },
  }));

  return {
    ...membership,
    totalPrograms: membership.includedPrograms?.length || 0,
    assignedStudents: assignmentsWithBalances,
    assignedStudentsCount: assignmentsWithBalances.length,
  };
}

/**
 * GET /api/v1/memberships
 * Lists memberships with search, filters, sorting, and pagination.
 */
exports.getMemberships = catchAsync(async (req, res) => {
  const {
    search = '',
    status = '',
    programId = '',
    studentId = '',
    sortBy = 'createdAt',
    sortOrder = 'desc',
    page = 1,
    limit = 10,
    includeArchived = 'false',
  } = req.query;

  const filter = {};

  if (status && status !== 'all') {
    if (!ALLOWED_STATUSES.includes(status)) {
      throw new AppError(`Invalid status filter. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400);
    }
    filter.status = status;
  } else if (includeArchived !== 'true') {
    filter.status = { $ne: 'Archived' };
    filter.isArchived = { $ne: true };
  }

  if (search && search.trim()) {
    const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { membershipCode: regex },
      { name: regex },
      { description: regex },
    ];
  }

  if (programId) {
    if (!mongoose.isValidObjectId(programId)) {
      throw new AppError('Invalid programId filter.', 400);
    }
    filter['includedPrograms.program'] = new mongoose.Types.ObjectId(programId);
  }

  if (studentId) {
    if (!mongoose.isValidObjectId(studentId)) {
      throw new AppError('Invalid studentId filter.', 400);
    }
    const assignedMembershipIds = await MembershipAssignment.find({
      student: new mongoose.Types.ObjectId(studentId),
    }).distinct('membership');
    filter._id = { $in: assignedMembershipIds };
  }

  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const skip = (pageNum - 1) * limitNum;

  const allowedSortFields = {
    createdAt: 'createdAt',
    name: 'name',
    membershipCode: 'membershipCode',
    price: 'price',
    status: 'status',
  };
  const sortField = allowedSortFields[sortBy] || 'createdAt';
  const sortDir = sortOrder === 'asc' ? 1 : -1;

  const [memberships, total, statusAgg] = await Promise.all([
    Membership.find(filter)
      .populate('includedPrograms.program', 'title code category price sessionsCount status')
      .populate('createdBy', 'fullName email')
      .sort({ [sortField]: sortDir, _id: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    Membership.countDocuments(filter),
    Membership.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const membershipIds = memberships.map((m) => m._id);
  const assignments = membershipIds.length
    ? await MembershipAssignment.find({ membership: { $in: membershipIds } })
        .populate('student', 'fullName email phone')
        .sort({ assignedDate: -1 })
        .lean()
    : [];

  const assignmentsByMembership = new Map();
  for (const a of assignments) {
    if (!a.student) continue;
    const key = String(a.membership);
    if (!assignmentsByMembership.has(key)) assignmentsByMembership.set(key, []);
    assignmentsByMembership.get(key).push(a);
  }

  const enriched = memberships.map((m) => {
    const list = assignmentsByMembership.get(String(m._id)) || [];
    return {
      ...m,
      totalPrograms: m.includedPrograms?.length || 0,
      assignedStudentsCount: list.length,
      assignedStudents: list,
    };
  });

  const statusCounts = { Active: 0, Draft: 0, Inactive: 0, Archived: 0 };
  for (const row of statusAgg) {
    if (statusCounts[row._id] !== undefined) statusCounts[row._id] = row.count;
  }

  return sendResponse(res, 200, 'Memberships fetched successfully.', enriched, {
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.max(Math.ceil(total / limitNum), 1),
    summary: {
      totalNonArchived: statusCounts.Active + statusCounts.Draft + statusCounts.Inactive,
      ...statusCounts,
    },
  });
});

/**
 * GET /api/v1/memberships/:id
 * Returns full details for a single membership including populated programs and assigned students.
 */
exports.getMembershipById = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid membership ID.', 400));
  }

  const membership = await hydrateMembershipById(req.params.id);
  if (!membership) {
    return next(new AppError('Membership not found.', 404));
  }

  return sendResponse(res, 200, 'Membership fetched successfully.', membership);
});

/**
 * POST /api/v1/memberships
 * Creates a new Membership and optionally assigns students.
 */
exports.createMembership = catchAsync(async (req, res, next) => {
  const {
    membershipCode,
    name,
    description = '',
    includedPrograms = [],
    assignedStudentIds = [],
    status = 'Active',
    price = 0,
    durationDays = 365,
  } = req.body;

  if (!name || !String(name).trim()) {
    return next(new AppError('Membership name is required.', 400));
  }

  if (!ALLOWED_STATUSES.includes(status)) {
    return next(new AppError(`Invalid status. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400));
  }

  let resolvedCode = membershipCode ? String(membershipCode).trim().toUpperCase() : '';
  if (resolvedCode) {
    const duplicate = await Membership.exists({ membershipCode: resolvedCode });
    if (duplicate) {
      return next(new AppError(`Membership ID "${resolvedCode}" already exists.`, 400));
    }
  } else {
    resolvedCode = await generateUniqueMembershipCode();
  }

  const normalizedPrograms = await normalizeAndValidatePrograms(includedPrograms);

  const membership = await Membership.create({
    membershipCode: resolvedCode,
    name: String(name).trim(),
    description: String(description || '').trim(),
    includedPrograms: normalizedPrograms || [],
    price: Math.max(0, Number(price) || 0),
    durationDays: Math.max(1, Number(durationDays) || 365),
    status,
    isArchived: status === 'Archived',
    archivedAt: status === 'Archived' ? new Date() : null,
    archivedBy: status === 'Archived' ? req.user?._id : null,
    createdBy: req.user?._id || null,
    updatedBy: req.user?._id || null,
  });

  if (Array.isArray(assignedStudentIds) && assignedStudentIds.length > 0) {
    await syncStudentAssignments(membership, assignedStudentIds, req.user?._id, 'replace');
  }

  const hydrated = await hydrateMembershipById(membership._id);
  return sendResponse(res, 201, 'Membership created successfully.', hydrated);
});

/**
 * PUT / PATCH /api/v1/memberships/:id
 * Updates Membership metadata, included programs, status, and optionally assigned students.
 */
exports.updateMembership = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid membership ID.', 400));
  }

  const membership = await Membership.findById(req.params.id);
  if (!membership) {
    return next(new AppError('Membership not found.', 404));
  }

  const {
    membershipCode,
    name,
    description,
    includedPrograms,
    assignedStudentIds,
    status,
    price,
    durationDays,
  } = req.body;

  if (membershipCode !== undefined) {
    const cleanCode = String(membershipCode).trim().toUpperCase();
    if (!cleanCode) {
      return next(new AppError('Membership ID cannot be empty.', 400));
    }
    if (cleanCode !== membership.membershipCode) {
      const duplicate = await Membership.exists({
        membershipCode: cleanCode,
        _id: { $ne: membership._id },
      });
      if (duplicate) {
        return next(new AppError(`Membership ID "${cleanCode}" already exists.`, 400));
      }
      membership.membershipCode = cleanCode;
    }
  }

  if (name !== undefined) {
    if (!String(name).trim()) {
      return next(new AppError('Membership name cannot be empty.', 400));
    }
    membership.name = String(name).trim();
  }

  if (description !== undefined) {
    membership.description = String(description || '').trim();
  }

  if (includedPrograms !== undefined) {
    membership.includedPrograms = await normalizeAndValidatePrograms(includedPrograms);
  }

  if (price !== undefined) {
    membership.price = Math.max(0, Number(price) || 0);
  }

  if (durationDays !== undefined) {
    membership.durationDays = Math.max(1, Number(durationDays) || 365);
  }

  if (status !== undefined) {
    if (!ALLOWED_STATUSES.includes(status)) {
      return next(new AppError(`Invalid status. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400));
    }
    membership.status = status;
    if (status === 'Archived') {
      membership.isArchived = true;
      membership.archivedAt = membership.archivedAt || new Date();
      membership.archivedBy = membership.archivedBy || req.user?._id || null;
    } else {
      membership.isArchived = false;
      membership.archivedAt = null;
      membership.archivedBy = null;
    }
  }

  membership.updatedBy = req.user?._id || null;
  await membership.save();

  if (assignedStudentIds !== undefined) {
    await syncStudentAssignments(membership, assignedStudentIds, req.user?._id, 'replace');
  }

  const hydrated = await hydrateMembershipById(membership._id);
  return sendResponse(res, 200, 'Membership updated successfully.', hydrated);
});

/**
 * POST /api/v1/memberships/:id/students
 * Assigns additional students to an existing membership without replacing existing assignments.
 */
exports.assignStudentsToMembership = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid membership ID.', 400));
  }

  const membership = await Membership.findById(req.params.id);
  if (!membership) {
    return next(new AppError('Membership not found.', 404));
  }

  const { studentIds = [] } = req.body;
  if (!Array.isArray(studentIds) || studentIds.length === 0) {
    return next(new AppError('Please provide at least one student to assign.', 400));
  }

  await syncStudentAssignments(membership, studentIds, req.user?._id, 'append');
  const hydrated = await hydrateMembershipById(membership._id);
  return sendResponse(res, 200, 'Students assigned to membership successfully.', hydrated);
});

/**
 * DELETE /api/v1/memberships/:id/students/:studentId
 * Removes a student assignment from this membership only (does NOT touch Customer record).
 */
exports.unassignStudentFromMembership = catchAsync(async (req, res, next) => {
  const { id, studentId } = req.params;
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(studentId)) {
    return next(new AppError('Invalid membership or student ID.', 400));
  }

  const deleted = await MembershipAssignment.findOneAndDelete({
    membership: id,
    student: studentId,
  });

  if (!deleted) {
    return next(new AppError('Student assignment not found for this membership.', 404));
  }

  await Promise.all([
    MembershipProgramProgress.deleteMany({ assignment: deleted._id }),
    MembershipBalanceSnapshot.deleteMany({ assignment: deleted._id }),
  ]);

  const hydrated = await hydrateMembershipById(id);
  return sendResponse(res, 200, 'Student unassigned from membership successfully.', hydrated);
});

/**
 * DELETE /api/v1/memberships/:id
 * Archives by default, or permanently deletes only when ?permanent=true.
 */
exports.deleteOrArchiveMembership = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid membership ID.', 400));
  }

  const membership = await Membership.findById(req.params.id);
  if (!membership) {
    return next(new AppError('Membership not found.', 404));
  }

  const isPermanent = req.query.permanent === 'true';

  if (isPermanent) {
    await MembershipBalanceSnapshot.deleteMany({ membership: membership._id });
    await MembershipProgramProgress.deleteMany({ membership: membership._id });
    await MembershipAssignment.deleteMany({ membership: membership._id });
    await Membership.findByIdAndDelete(membership._id);
    return sendResponse(res, 200, 'Membership permanently deleted.', {
      _id: membership._id,
      membershipCode: membership.membershipCode,
      deleted: true,
    });
  }

  membership.status = 'Archived';
  membership.isArchived = true;
  membership.archivedAt = new Date();
  membership.archivedBy = req.user?._id || null;
  membership.updatedBy = req.user?._id || null;
  await membership.save();

  await MembershipAssignment.updateMany(
    { membership: membership._id },
    { $set: { status: 'Archived' } }
  );

  const hydrated = await hydrateMembershipById(membership._id);
  return sendResponse(res, 200, 'Membership archived successfully.', hydrated);
});

/**
 * PATCH /api/v1/memberships/:id/students/:studentId/programs/:programId
 * Updates program completion status / sessions completed for an assigned student under this membership.
 */
exports.updateStudentProgramProgress = catchAsync(async (req, res, next) => {
  const { id, studentId, programId } = req.params;
  if (
    !mongoose.isValidObjectId(id) ||
    !mongoose.isValidObjectId(studentId) ||
    !mongoose.isValidObjectId(programId)
  ) {
    return next(new AppError('Invalid membership, student, or program ID.', 400));
  }

  const membership = await Membership.findById(id).lean();
  if (!membership) {
    return next(new AppError('Membership not found.', 404));
  }

  const includedEntry = (membership.includedPrograms || []).find(
    (ip) => String(ip.program) === String(programId)
  );
  if (!includedEntry) {
    return next(new AppError('This program is not included in the membership.', 400));
  }

  const assignment = await MembershipAssignment.findOne({
    membership: id,
    student: studentId,
  });
  if (!assignment) {
    return next(new AppError('Student is not assigned to this membership.', 404));
  }

  const requiredSessions = Math.max(1, Number(includedEntry.sessionsIncluded) || 1);
  const { completed, sessionsCompleted } = req.body;

  let existingIndex = (assignment.programProgress || []).findIndex(
    (pp) => String(pp.program) === String(programId)
  );

  let nextSessions =
    sessionsCompleted !== undefined
      ? Math.max(0, Number(sessionsCompleted) || 0)
      : existingIndex >= 0
      ? assignment.programProgress[existingIndex].sessionsCompleted || 0
      : 0;

  let nextCompleted =
    completed !== undefined
      ? Boolean(completed)
      : nextSessions >= requiredSessions;

  if (completed === true && sessionsCompleted === undefined && nextSessions < requiredSessions) {
    nextSessions = requiredSessions;
  } else if (completed === false && sessionsCompleted === undefined) {
    nextSessions = 0;
  }

  const entryPayload = {
    program: new mongoose.Types.ObjectId(programId),
    sessionsCompleted: nextSessions,
    completed: nextCompleted,
    completedAt: nextCompleted ? new Date() : null,
    updatedBy: req.user?._id || null,
  };

  if (existingIndex >= 0) {
    assignment.programProgress[existingIndex] = entryPayload;
  } else {
    assignment.programProgress.push(entryPayload);
  }

  await assignment.save();

  // Keep dedicated MembershipProgramProgress table synchronized for this single program only
  const existingProgressDoc = await MembershipProgramProgress.findOne({
    assignment: assignment._id,
    program: new mongoose.Types.ObjectId(programId),
  });
  const nextStatus = nextCompleted ? 'Completed' : 'Pending';
  if (existingProgressDoc) {
    const prev = existingProgressDoc.status;
    existingProgressDoc.status = nextStatus;
    existingProgressDoc.completedAt = nextCompleted ? entryPayload.completedAt : null;
    existingProgressDoc.completedBy = nextCompleted ? req.user?._id || null : null;
    existingProgressDoc.updatedBy = req.user?._id || null;
    existingProgressDoc.history.push({
      action: nextCompleted ? 'MARKED_COMPLETED' : 'MARKED_PENDING',
      previousStatus: prev,
      newStatus: nextStatus,
      completedAtSnapshot: existingProgressDoc.completedAt,
      changedAt: new Date(),
      changedBy: req.user?._id || null,
      notes: 'Updated from membership details',
    });
    await existingProgressDoc.save();
  } else {
    await MembershipProgramProgress.create({
      assignment: assignment._id,
      membership: assignment.membership,
      student: assignment.student,
      program: new mongoose.Types.ObjectId(programId),
      status: nextStatus,
      completedAt: nextCompleted ? entryPayload.completedAt : null,
      completedBy: nextCompleted ? req.user?._id || null : null,
      updatedBy: req.user?._id || null,
      history: [
        {
          action: nextCompleted ? 'MARKED_COMPLETED' : 'MARKED_PENDING',
          previousStatus: null,
          newStatus: nextStatus,
          completedAtSnapshot: nextCompleted ? entryPayload.completedAt : null,
          changedAt: new Date(),
          changedBy: req.user?._id || null,
          notes: 'Updated from membership details',
        },
      ],
    });
  }

  await syncAssignmentBalance(assignment._id, {
    triggerEvent: nextCompleted ? 'PROGRAM_COMPLETED' : 'PROGRAM_PENDING',
    triggeredByProgram: programId,
    performedBy: req.user?._id || null,
    notes: `Toggled ${nextStatus} from membership details`,
    recordSnapshot: true,
  });

  const hydrated = await hydrateMembershipById(id);
  return sendResponse(res, 200, 'Program progress updated successfully.', hydrated);
});
