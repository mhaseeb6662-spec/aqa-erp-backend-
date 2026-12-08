const mongoose = require('mongoose');
const Membership = require('../models/Membership');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipBalanceSnapshot = require('../models/MembershipBalanceSnapshot');
const Customer = require('../models/Customer');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');
const {
  calculateAssignmentBalance,
  syncAssignmentBalance,
  computeBalancesForAssignments,
} = require('../services/membershipBalanceService');

/**
 * GET /api/v1/memberships/balances
 * Lists calculated remaining membership balances per student assignment.
 */
exports.listMembershipBalances = catchAsync(async (req, res) => {
  const {
    search = '',
    membershipId = '',
    studentId = '',
    page = 1,
    limit = 10,
  } = req.query;

  const filter = { status: { $ne: 'Archived' } };

  if (membershipId) {
    if (!mongoose.isValidObjectId(membershipId)) {
      throw new AppError('Invalid membershipId filter.', 400);
    }
    filter.membership = new mongoose.Types.ObjectId(membershipId);
  }

  if (studentId) {
    if (!mongoose.isValidObjectId(studentId)) {
      throw new AppError('Invalid studentId filter.', 400);
    }
    filter.student = new mongoose.Types.ObjectId(studentId);
  }

  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    const [matchingStudents, matchingMemberships] = await Promise.all([
      Customer.find({ $or: [{ fullName: regex }, { email: regex }, { phone: regex }] }).distinct('_id'),
      Membership.find({ $or: [{ name: regex }, { membershipCode: regex }] }).distinct('_id'),
    ]);
    filter.$or = [
      { student: { $in: matchingStudents } },
      { membership: { $in: matchingMemberships } },
    ];
  }

  const assignments = await MembershipAssignment.find(filter)
    .populate('student', 'fullName email phone')
    .populate('membership', 'membershipCode name status')
    .sort({ assignedDate: -1 })
    .lean();

  const validAssignments = assignments.filter((a) => Boolean(a.student) && Boolean(a.membership));
  const balanceMap = await computeBalancesForAssignments(validAssignments);

  const allRows = validAssignments.map((a) => {
    const bal = balanceMap.get(String(a._id)) || {
      totalPrograms: 0,
      completedPrograms: 0,
      remainingPrograms: 0,
      completionPercentage: 0,
    };
    return {
      assignmentId: a._id,
      assignmentStatus: a.status,
      assignedDate: a.assignedDate,
      expiryDate: a.expiryDate,
      student: a.student,
      membership: a.membership,
      ...bal,
    };
  });

  const total = allRows.length;
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const start = (pageNum - 1) * limitNum;
  const paginated = allRows.slice(start, start + limitNum);

  return sendResponse(res, 200, 'Membership balances calculated successfully.', paginated, {
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.max(Math.ceil(total / limitNum), 1),
  });
});

/**
 * GET /api/v1/memberships/:id/balances
 * Returns calculated balances for all students assigned to one membership.
 */
exports.getBalancesForMembership = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid membership ID.', 400));
  }

  const assignments = await MembershipAssignment.find({ membership: req.params.id })
    .populate('student', 'fullName email phone')
    .sort({ assignedDate: -1 })
    .lean();

  const validAssignments = assignments.filter((a) => Boolean(a.student));
  const balanceMap = await computeBalancesForAssignments(validAssignments);

  const items = validAssignments.map((a) => ({
    assignmentId: a._id,
    student: a.student,
    status: a.status,
    assignedDate: a.assignedDate,
    ...(balanceMap.get(String(a._id)) || {
      totalPrograms: 0,
      completedPrograms: 0,
      remainingPrograms: 0,
      completionPercentage: 0,
    }),
  }));

  return sendResponse(res, 200, 'Membership student balances fetched successfully.', items);
});

/**
 * GET /api/v1/memberships/assignments/:assignmentId/balance
 * Returns live calculated balance plus historical balance snapshots for an assignment.
 */
exports.getAssignmentBalance = catchAsync(async (req, res, next) => {
  const { assignmentId } = req.params;
  if (!mongoose.isValidObjectId(assignmentId)) {
    return next(new AppError('Invalid assignment ID.', 400));
  }

  const balance = await calculateAssignmentBalance(assignmentId);
  if (!balance) {
    return next(new AppError('Membership assignment not found.', 404));
  }

  const snapshots = await MembershipBalanceSnapshot.find({ assignment: assignmentId })
    .populate('triggeredByProgram', 'title code')
    .populate('performedBy', 'fullName email')
    .sort({ calculatedAt: -1, createdAt: -1 })
    .limit(50)
    .lean();

  return sendResponse(res, 200, 'Assignment balance calculated successfully.', {
    balance,
    snapshots,
  });
});

/**
 * POST /api/v1/memberships/assignments/:assignmentId/balance/recalculate
 * Forces live recalculation and stores a historical snapshot.
 */
exports.recalculateAssignmentBalance = catchAsync(async (req, res, next) => {
  const { assignmentId } = req.params;
  if (!mongoose.isValidObjectId(assignmentId)) {
    return next(new AppError('Invalid assignment ID.', 400));
  }

  const balance = await syncAssignmentBalance(assignmentId, {
    triggerEvent: 'MANUAL_RECALC',
    performedBy: req.user?._id || null,
    notes: req.body?.notes || 'Recalculated by administrator',
    recordSnapshot: true,
  });

  if (!balance) {
    return next(new AppError('Membership assignment not found.', 404));
  }

  return sendResponse(res, 200, 'Membership balance recalculated successfully.', balance);
});
