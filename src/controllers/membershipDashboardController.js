const mongoose = require('mongoose');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipProgramProgress = require('../models/MembershipProgramProgress');
const CalendarEvent = require('../models/CalendarEvent');
const { computeBalancesForAssignments } = require('../services/membershipBalanceService');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ALLOWED_STATUSES = ['Active', 'Inactive', 'Draft', 'Archived'];

/**
 * Computes live, deduplicated Membership Dashboard statistics, overview rows,
 * and chart datasets directly from MongoDB records without dummy data.
 */
async function computeMembershipDashboardData(query = {}) {
  const {
    search = '',
    status = 'all',
    programId = '',
    startDate = '',
    endDate = '',
  } = query;

  const filter = {};

  if (status && status !== 'all' && status !== 'all_including_archived') {
    if (!ALLOWED_STATUSES.includes(status)) {
      throw new AppError(`Invalid status filter. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400);
    }
    filter.status = status;
  } else if (status !== 'all_including_archived') {
    filter.status = { $ne: 'Archived' };
    filter.isArchived = { $ne: true };
  }

  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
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

  if (startDate || endDate) {
    const dateRange = {};
    if (startDate) {
      const start = new Date(startDate);
      if (Number.isNaN(start.getTime())) {
        throw new AppError('Invalid startDate filter.', 400);
      }
      start.setUTCHours(0, 0, 0, 0);
      dateRange.$gte = start;
    }
    if (endDate) {
      const end = new Date(endDate);
      if (Number.isNaN(end.getTime())) {
        throw new AppError('Invalid endDate filter.', 400);
      }
      end.setUTCHours(23, 59, 59, 999);
      dateRange.$lte = end;
    }
    filter.createdAt = dateRange;
  }

  const memberships = await Membership.find(filter)
    .populate('includedPrograms.program', 'title code category price sessionsCount status')
    .sort({ createdAt: -1 })
    .lean();

  const membershipIds = memberships.map((m) => m._id);

  // Fetch non-archived assignments for filtered memberships
  const assignmentFilter = { membership: { $in: membershipIds } };
  if (status !== 'Archived' && status !== 'all_including_archived') {
    assignmentFilter.status = { $ne: 'Archived' };
  }

  const rawAssignments = membershipIds.length
    ? await MembershipAssignment.find(assignmentFilter)
        .populate('student', '_id fullName email phone')
        .lean()
    : [];

  const validAssignments = rawAssignments.filter((a) => Boolean(a.student));
  const validAssignmentIds = validAssignments.map((a) => a._id);

  // Authoritative individual completion tracking rows
  const dedicatedProgressDocs = validAssignmentIds.length
    ? await MembershipProgramProgress.find({ assignment: { $in: validAssignmentIds } })
        .select('assignment program status')
        .lean()
    : [];
  const dedicatedProgressMap = new Map();
  for (const dp of dedicatedProgressDocs) {
    dedicatedProgressMap.set(`${String(dp.assignment)}:${String(dp.program)}`, dp.status);
  }

  // Deduplicate student IDs and collect all program IDs for calendar attendance cross-check
  const uniqueStudentIds = new Set();
  const uniqueIncludedProgramIds = new Set();
  const assignmentsByMembership = new Map();

  for (const a of validAssignments) {
    const mKey = String(a.membership);
    if (!assignmentsByMembership.has(mKey)) assignmentsByMembership.set(mKey, []);
    assignmentsByMembership.get(mKey).push(a);
    uniqueStudentIds.add(String(a.student._id));
  }

  for (const m of memberships) {
    for (const ip of m.includedPrograms || []) {
      if (ip.program?._id) {
        uniqueIncludedProgramIds.add(String(ip.program._id));
      }
    }
  }

  // Read-only CalendarEvent attendance check (deduplicated per student + program + event)
  const attendedEventIdsByStudentProgram = new Map();
  if (uniqueStudentIds.size > 0 && uniqueIncludedProgramIds.size > 0) {
    const studentObjectIds = Array.from(uniqueStudentIds).map((id) => new mongoose.Types.ObjectId(id));
    const programObjectIds = Array.from(uniqueIncludedProgramIds).map((id) => new mongoose.Types.ObjectId(id));

    const attendedEvents = await CalendarEvent.find({
      program: { $in: programObjectIds },
      status: { $ne: 'cancelled' },
      registrations: {
        $elemMatch: {
          student: { $in: studentObjectIds },
          attendance: 'present',
        },
      },
    })
      .select('_id program registrations')
      .lean();

    for (const ev of attendedEvents) {
      if (!ev.program) continue;
      const pKey = String(ev.program);
      for (const reg of ev.registrations || []) {
        if (!reg.student || reg.attendance !== 'present') continue;
        const sKey = String(reg.student);
        if (!uniqueStudentIds.has(sKey)) continue;
        const pairKey = `${sKey}:${pKey}`;
        if (!attendedEventIdsByStudentProgram.has(pairKey)) {
          attendedEventIdsByStudentProgram.set(pairKey, new Set());
        }
        attendedEventIdsByStudentProgram.get(pairKey).add(String(ev._id));
      }
    }
  }

  // Per-program aggregate trackers (deduplicated by student+program so zero double counting)
  const programAnalyticsMap = new Map(); // pId -> { programId, title, code, membershipIds: Set, completedStudents: Set, assignedStudents: Set }
  const uniqueCompletedProgramIds = new Set();
  const statusCounts = { Active: 0, Draft: 0, Inactive: 0, Archived: 0 };

  let assignedPackagesCount = 0;
  const overview = [];

  for (const m of memberships) {
    if (statusCounts[m.status] !== undefined) {
      statusCounts[m.status] += 1;
    }

    const mId = String(m._id);
    const mPrograms = (m.includedPrograms || []).filter((ip) => Boolean(ip.program));
    const mAssignments = assignmentsByMembership.get(mId) || [];

    if (mAssignments.length > 0) {
      assignedPackagesCount += 1;
    }

    const mCompletedProgramIds = new Set();

    for (const ip of mPrograms) {
      const pDoc = ip.program;
      const pId = String(pDoc._id);
      const requiredSessions = Math.max(1, Number(ip.sessionsIncluded) || 1);

      if (!programAnalyticsMap.has(pId)) {
        programAnalyticsMap.set(pId, {
          programId: pId,
          title: pDoc.title,
          code: pDoc.code || '',
          membershipIds: new Set(),
          assignedStudents: new Set(),
          completedStudents: new Set(),
        });
      }
      const pAgg = programAnalyticsMap.get(pId);
      pAgg.membershipIds.add(mId);

      let programCompletedInMembership = false;

      for (const assignment of mAssignments) {
        const sId = String(assignment.student._id);
        pAgg.assignedStudents.add(sId);

        const dedicatedStatus = dedicatedProgressMap.get(`${String(assignment._id)}:${pId}`);
        let isCompletedForStudent = false;
        if (dedicatedStatus !== undefined) {
          isCompletedForStudent = dedicatedStatus === 'Completed';
        } else {
          const explicitEntry = (assignment.programProgress || []).find(
            (pp) => String(pp.program) === pId
          );
          const attendedSet = attendedEventIdsByStudentProgram.get(`${sId}:${pId}`);
          const calendarAttendedCount = attendedSet ? attendedSet.size : 0;
          const effectiveSessions = Math.max(
            Number(explicitEntry?.sessionsCompleted) || 0,
            calendarAttendedCount
          );

          isCompletedForStudent =
            Boolean(explicitEntry?.completed) ||
            assignment.status === 'Completed' ||
            effectiveSessions >= requiredSessions;
        }

        if (isCompletedForStudent) {
          programCompletedInMembership = true;
          pAgg.completedStudents.add(sId);
        }
      }

      if (programCompletedInMembership) {
        mCompletedProgramIds.add(pId);
        uniqueCompletedProgramIds.add(pId);
      }
    }

    const totalProgramsCount = mPrograms.length;
    const completedProgramsCount = mCompletedProgramIds.size;
    const remainingProgramsCount = Math.max(0, totalProgramsCount - completedProgramsCount);
    const completionRate =
      totalProgramsCount > 0
        ? Math.round((completedProgramsCount / totalProgramsCount) * 100)
        : 0;

    overview.push({
      _id: m._id,
      membershipCode: m.membershipCode,
      name: m.name,
      status: m.status,
      price: m.price || 0,
      durationDays: m.durationDays || 365,
      totalPrograms: totalProgramsCount,
      assignedStudents: mAssignments.length,
      completedPrograms: completedProgramsCount,
      remainingPrograms: remainingProgramsCount,
      completionRate,
      createdAt: m.createdAt,
    });
  }

  const totalMemberships = memberships.length;
  const totalAssignedMemberships = validAssignments.length;
  const availableMemberships = statusCounts.Active;
  const totalStudentsWithMemberships = uniqueStudentIds.size;
  const totalProgramsIncluded = uniqueIncludedProgramIds.size;
  const completedPrograms = uniqueCompletedProgramIds.size;
  const remainingPrograms = Math.max(0, totalProgramsIncluded - completedPrograms);

  const stats = {
    totalMemberships,
    totalAssignedMemberships,
    assignedPackagesCount,
    availableMemberships,
    totalStudentsWithMemberships,
    totalProgramsIncluded,
    completedPrograms,
    remainingPrograms,
    overallCompletionRate:
      totalProgramsIncluded > 0
        ? Math.round((completedPrograms / totalProgramsIncluded) * 100)
        : 0,
  };

  // Chart 1: Membership Distribution by Status
  const membershipDistribution = ALLOWED_STATUSES.map((st) => ({
    status: st,
    count: statusCounts[st] || 0,
    percentage: totalMemberships > 0 ? Math.round(((statusCounts[st] || 0) / totalMemberships) * 100) : 0,
  }));

  // Chart 2: Membership Assignment Chart (Assigned Students per Membership)
  const membershipAssignments = [...overview]
    .sort((a, b) => b.assignedStudents - a.assignedStudents)
    .map((row) => ({
      membershipId: row._id,
      membershipCode: row.membershipCode,
      name: row.name,
      assignedStudents: row.assignedStudents,
      status: row.status,
    }));

  // Chart 3: Program Completion Chart (Unique students completed vs unique students enrolled per Program)
  const programCompletion = Array.from(programAnalyticsMap.values()).map((pAgg) => {
    const enrolledCount = pAgg.assignedStudents.size;
    const completedCount = pAgg.completedStudents.size;
    const remainingCount = Math.max(0, enrolledCount - completedCount);
    const completionRate = enrolledCount > 0 ? Math.round((completedCount / enrolledCount) * 100) : 0;
    return {
      programId: pAgg.programId,
      title: pAgg.title,
      code: pAgg.code,
      membershipsCount: pAgg.membershipIds.size,
      assignedStudentsCount: enrolledCount,
      completedCount,
      remainingCount,
      completionRate,
    };
  });

  // Chart 4: Completed vs Remaining Programs Chart
  const completedVsRemaining = {
    summary: {
      totalProgramsIncluded,
      completedPrograms,
      remainingPrograms,
      completionPercentage: stats.overallCompletionRate,
    },
    byMembership: overview.map((row) => ({
      membershipId: row._id,
      membershipCode: row.membershipCode,
      name: row.name,
      totalPrograms: row.totalPrograms,
      completedPrograms: row.completedPrograms,
      remainingPrograms: row.remainingPrograms,
      completionRate: row.completionRate,
    })),
  };

  const membershipMapById = new Map(memberships.map((m) => [String(m._id), m]));
  const balanceByAssignmentMap = await computeBalancesForAssignments(validAssignments);
  const studentBalances = validAssignments.map((a) => {
    const m = membershipMapById.get(String(a.membership));
    const bal = balanceByAssignmentMap.get(String(a._id)) || {
      totalPrograms: 0,
      completedPrograms: 0,
      remainingPrograms: 0,
      completionPercentage: 0,
    };
    return {
      assignmentId: a._id,
      student: a.student,
      membership: m
        ? { _id: m._id, membershipCode: m.membershipCode, name: m.name, status: m.status }
        : null,
      assignedDate: a.assignedDate,
      assignmentStatus: a.status,
      ...bal,
    };
  });

  return {
    stats,
    overview,
    studentBalances,
    charts: {
      membershipDistribution,
      membershipAssignments,
      programCompletion,
      completedVsRemaining,
    },
  };
}

/**
 * GET /api/v1/memberships/dashboard
 * Unified endpoint returning stats, overview table, and all 4 chart datasets.
 */
exports.getDashboard = catchAsync(async (req, res) => {
  const data = await computeMembershipDashboardData(req.query);
  return sendResponse(res, 200, 'Membership dashboard data fetched successfully.', data);
});

/**
 * GET /api/v1/memberships/dashboard/stats
 * Separate endpoint for Membership Statistics KPIs.
 */
exports.getDashboardStats = catchAsync(async (req, res) => {
  const { stats } = await computeMembershipDashboardData(req.query);
  return sendResponse(res, 200, 'Membership statistics fetched successfully.', stats);
});

/**
 * GET /api/v1/memberships/dashboard/overview
 * Separate endpoint for Membership Overview table rows.
 */
exports.getDashboardOverview = catchAsync(async (req, res) => {
  const { overview } = await computeMembershipDashboardData(req.query);
  return sendResponse(res, 200, 'Membership overview fetched successfully.', overview);
});

/**
 * GET /api/v1/memberships/dashboard/charts
 * Separate endpoint for Membership Dashboard chart datasets.
 */
exports.getDashboardCharts = catchAsync(async (req, res) => {
  const { charts } = await computeMembershipDashboardData(req.query);
  return sendResponse(res, 200, 'Membership charts fetched successfully.', charts);
});

module.exports.computeMembershipDashboardData = computeMembershipDashboardData;
