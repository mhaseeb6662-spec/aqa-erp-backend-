const mongoose = require('mongoose');
const PackageMembershipAssignment = require('../models/PackageMembershipAssignment');
const { ASSIGNMENT_STATUSES } = require('../models/PackageMembershipAssignment');
const MembershipAssignment = require('../models/MembershipAssignment');
const MembershipPackage = require('../models/MembershipPackage');
const MembershipPackageProgram = require('../models/MembershipPackageProgram');
const Customer = require('../models/Customer');
const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

async function generateUniqueAssignmentId() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `ASG-${suffix}`;
    const exists = await PackageMembershipAssignment.exists({ assignmentId: candidate });
    if (!exists) return candidate;
  }
  return `ASG-${Date.now().toString().slice(-6)}`;
}

async function buildStudentCodeMap(students = []) {
  const emails = Array.from(
    new Set(
      students
        .map((s) => (s?.email ? String(s.email).trim().toLowerCase() : ''))
        .filter(Boolean)
    )
  );
  if (emails.length === 0) return new Map();

  const users = await User.find({ email: { $in: emails } }).select('_id email').lean();
  if (users.length === 0) return new Map();

  const userIdByEmail = new Map();
  const userIds = [];
  for (const u of users) {
    if (u?.email) {
      userIdByEmail.set(String(u.email).toLowerCase(), String(u._id));
      userIds.push(u._id);
    }
  }

  const profiles = await StudentProfile.find({ user: { $in: userIds } })
    .select('user studentCode skillLevel')
    .lean();
  const profileByUserId = new Map();
  for (const p of profiles) {
    if (p?.user) profileByUserId.set(String(p.user), p);
  }

  const codeByEmail = new Map();
  for (const [email, userId] of userIdByEmail.entries()) {
    const profile = profileByUserId.get(userId);
    if (profile?.studentCode) codeByEmail.set(email, profile.studentCode);
  }
  return codeByEmail;
}

function serializeAssignment(doc, codeByEmail = new Map()) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const st = obj.student && typeof obj.student === 'object' ? obj.student : null;
  const pkg = obj.package && typeof obj.package === 'object' ? obj.package : null;
  const assignedByObj = obj.assignedBy && typeof obj.assignedBy === 'object' ? obj.assignedBy : null;
  const email = st?.email ? String(st.email).trim().toLowerCase() : '';
  const studentCode = (email && codeByEmail.get(email)) || '';

  return {
    ...obj,
    studentId: st?._id ? String(st._id) : String(obj.student || ''),
    studentCode,
    studentName:
      st?.fullName ||
      `${st?.firstName || ''} ${st?.lastName || ''}`.trim() ||
      'Unknown Student',
    studentEmail: st?.email || '',
    studentPhone: st?.phone || '',
    membershipId: obj.packageCode || pkg?.packageCode || '',
    packageName: obj.packageName || pkg?.name || '',
    assignedByName:
      assignedByObj?.fullName ||
      `${assignedByObj?.firstName || ''} ${assignedByObj?.lastName || ''}`.trim() ||
      assignedByObj?.email ||
      'Administrator',
  };
}

/**
 * GET /api/v1/memberships/package-assignments
 * Lists package-based membership assignments with search, status/package/student filters & pagination.
 */
exports.listPackageAssignments = catchAsync(async (req, res) => {
  const {
    search = '',
    status = 'all',
    packageId = '',
    studentId = '',
    page = 1,
    limit = 15,
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 15));
  const skip = (pageNum - 1) * limitNum;

  const query = {};
  if (status && status !== 'all') {
    if (!ASSIGNMENT_STATUSES.includes(status)) {
      throw new AppError(`Invalid status filter. Allowed: ${ASSIGNMENT_STATUSES.join(', ')}`, 400);
    }
    query.status = status;
  }
  if (packageId) {
    if (!mongoose.isValidObjectId(packageId)) throw new AppError('Invalid packageId filter.', 400);
    query.package = packageId;
  }
  if (studentId) {
    if (!mongoose.isValidObjectId(studentId)) throw new AppError('Invalid studentId filter.', 400);
    query.student = studentId;
  }

  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    const matchedStudents = await Customer.find({
      $or: [
        { fullName: regex },
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { phone: regex },
      ],
    })
      .select('_id')
      .lean();
    const matchedIds = matchedStudents.map((s) => s._id);
    const or = [
      { assignmentId: regex },
      { packageCode: regex },
      { packageName: regex },
      { notes: regex },
    ];
    if (matchedIds.length > 0) or.push({ student: { $in: matchedIds } });
    query.$or = or;
  }

  const [assignments, total, summaryAgg] = await Promise.all([
    PackageMembershipAssignment.find(query)
      .populate('student', 'fullName firstName lastName email phone')
      .populate('package', 'packageCode name description status version')
      .populate('includedPrograms.program', 'title code category status price duration')
      .populate('assignedBy', 'fullName firstName lastName email')
      .sort({ assignmentDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    PackageMembershipAssignment.countDocuments(query),
    PackageMembershipAssignment.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const codeByEmail = await buildStudentCodeMap(assignments.map((a) => a.student));
  const serialized = assignments.map((a) => serializeAssignment(a, codeByEmail));

  const statusCounts = { Active: 0, Completed: 0, Expired: 0, Suspended: 0, Archived: 0 };
  let totalAll = 0;
  for (const row of summaryAgg) {
    if (row?._id && Object.prototype.hasOwnProperty.call(statusCounts, row._id)) {
      statusCounts[row._id] = row.count;
    }
    totalAll += row?.count || 0;
  }

  sendResponse(
    res,
    200,
    'Membership assignments retrieved successfully',
    {
      assignments: serialized,
      summary: { total: totalAll, ...statusCounts },
    },
    {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    }
  );
});

/**
 * GET /api/v1/memberships/package-assignments/:id
 */
exports.getPackageAssignmentById = catchAsync(async (req, res) => {
  const { id } = req.params;
  const query = mongoose.isValidObjectId(id)
    ? { _id: id }
    : { assignmentId: String(id).trim().toUpperCase() };

  const assignment = await PackageMembershipAssignment.findOne(query)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('package', 'packageCode name description status version')
    .populate('includedPrograms.program', 'title code category status price duration')
    .populate('assignedBy', 'fullName firstName lastName email')
    .lean();

  if (!assignment) {
    throw new AppError('Membership assignment not found.', 404);
  }

  const codeByEmail = await buildStudentCodeMap([assignment.student]);

  sendResponse(res, 200, 'Membership assignment details retrieved successfully', {
    assignment: serializeAssignment(assignment, codeByEmail),
  });
});

/**
 * POST /api/v1/memberships/package-assignments
 * Assigns an existing MembershipPackage to an existing student.
 * Does NOT generate invoices, payments, or enrollments.
 * Does NOT enforce unapproved duplicate-package blocking unless confirmed later.
 */
exports.assignPackageToStudent = catchAsync(async (req, res) => {
  const { studentId, packageId, assignmentDate, status = 'Active', notes = '' } = req.body;

  if (!studentId || !mongoose.isValidObjectId(studentId)) {
    throw new AppError('Invalid student ID. Please select a valid existing student.', 400);
  }
  if (!packageId || !mongoose.isValidObjectId(packageId)) {
    throw new AppError('Invalid membership package ID. Please select a valid package.', 400);
  }
  if (!ASSIGNMENT_STATUSES.includes(status)) {
    throw new AppError(`Invalid membership status. Allowed: ${ASSIGNMENT_STATUSES.join(', ')}`, 400);
  }

  const [student, pkg] = await Promise.all([
    Customer.findById(studentId).select('fullName firstName lastName email phone').lean(),
    MembershipPackage.findById(packageId).lean(),
  ]);

  if (!student) {
    throw new AppError('Selected student record was not found.', 404);
  }
  if (!pkg) {
    throw new AppError('Selected membership package was not found.', 404);
  }
  if (pkg.isArchived || pkg.status === 'Archived') {
    throw new AppError('Cannot assign an archived membership package.', 400);
  }

  let parsedAssignmentDate = new Date();
  if (assignmentDate !== undefined && assignmentDate !== null && assignmentDate !== '') {
    parsedAssignmentDate = new Date(assignmentDate);
    if (Number.isNaN(parsedAssignmentDate.getTime())) {
      throw new AppError('Invalid assignment date.', 400);
    }
  }

  const packageLinks = await MembershipPackageProgram.find({ package: pkg._id })
    .populate('program', 'title code category status price duration')
    .sort({ displayOrder: 1, createdAt: 1 })
    .lean();

  const includedPrograms = packageLinks
    .filter((link) => link.program)
    .map((link) => ({
      program: link.program._id,
      title: link.program.title || '',
      code: link.program.code || '',
      category: link.program.category || '',
    }));

  const assignmentId = await generateUniqueAssignmentId();

  const created = await PackageMembershipAssignment.create({
    assignmentId,
    student: student._id,
    package: pkg._id,
    packageCode: pkg.packageCode,
    packageName: pkg.name,
    packageDescription: pkg.description || '',
    packageVersion: pkg.version || 1,
    includedPrograms,
    totalPrograms: includedPrograms.length,
    assignmentDate: parsedAssignmentDate,
    assignedBy: req.user._id,
    status,
    notes: String(notes || '').trim(),
  });

  const populated = await PackageMembershipAssignment.findById(created._id)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('package', 'packageCode name description status version')
    .populate('includedPrograms.program', 'title code category status price duration')
    .populate('assignedBy', 'fullName firstName lastName email')
    .lean();

  const codeByEmail = await buildStudentCodeMap([student]);

  sendResponse(res, 201, 'Membership package assigned to student successfully', {
    assignment: serializeAssignment(populated, codeByEmail),
  });
});

/**
 * PATCH /api/v1/memberships/package-assignments/:id/status
 */
exports.updatePackageAssignmentStatus = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { status, notes } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid assignment ID.', 400);
  }
  if (!status || !ASSIGNMENT_STATUSES.includes(status)) {
    throw new AppError(`Invalid status. Allowed: ${ASSIGNMENT_STATUSES.join(', ')}`, 400);
  }

  const assignment = await PackageMembershipAssignment.findById(id);
  if (!assignment) {
    throw new AppError('Membership assignment not found.', 404);
  }

  assignment.status = status;
  if (notes !== undefined) assignment.notes = String(notes || '').trim();
  await assignment.save();

  const populated = await PackageMembershipAssignment.findById(assignment._id)
    .populate('student', 'fullName firstName lastName email phone')
    .populate('package', 'packageCode name description status version')
    .populate('includedPrograms.program', 'title code category status price duration')
    .populate('assignedBy', 'fullName firstName lastName email')
    .lean();

  const codeByEmail = await buildStudentCodeMap([populated?.student]);

  sendResponse(res, 200, 'Membership assignment status updated successfully', {
    assignment: serializeAssignment(populated, codeByEmail),
  });
});

/**
 * GET /api/v1/memberships/student-info/:studentId
 * Separate read-only Membership Information view using existing student data,
 * without modifying or replacing existing Student Profile or Enrollment workflows.
 */
exports.getStudentMembershipInformation = catchAsync(async (req, res) => {
  const { studentId } = req.params;
  if (!mongoose.isValidObjectId(studentId)) {
    throw new AppError('Invalid student ID.', 400);
  }

  const student = await Customer.findById(studentId)
    .select('fullName firstName lastName email phone gender country createdAt')
    .lean();
  if (!student) {
    throw new AppError('Student record not found.', 404);
  }

  const [packageAssignments, directMemberships, codeByEmail] = await Promise.all([
    PackageMembershipAssignment.find({ student: studentId })
      .populate('student', 'fullName firstName lastName email phone')
      .populate('package', 'packageCode name description status version')
      .populate('includedPrograms.program', 'title code category status price duration')
      .populate('assignedBy', 'fullName firstName lastName email')
      .sort({ assignmentDate: -1, createdAt: -1 })
      .lean(),
    MembershipAssignment.find({ student: studentId })
      .populate('membership', 'membershipCode name status totalPrograms')
      .populate('assignedBy', 'fullName firstName lastName email')
      .sort({ assignedDate: -1, createdAt: -1 })
      .lean(),
    buildStudentCodeMap([student]),
  ]);

  const studentCode = (student.email && codeByEmail.get(String(student.email).toLowerCase())) || '';
  const serializedPkgAssignments = packageAssignments.map((a) =>
    serializeAssignment(a, codeByEmail)
  );

  sendResponse(res, 200, 'Student membership information retrieved successfully', {
    student: {
      ...student,
      studentId: String(student._id),
      studentCode,
    },
    packageAssignments: serializedPkgAssignments,
    directMemberships,
    summary: {
      totalPackageAssignments: serializedPkgAssignments.length,
      activePackageAssignments: serializedPkgAssignments.filter((a) => a.status === 'Active').length,
      totalDirectMemberships: directMemberships.length,
    },
  });
});
