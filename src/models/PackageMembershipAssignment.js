const mongoose = require('mongoose');

const ASSIGNMENT_STATUSES = ['Active', 'Completed', 'Expired', 'Suspended', 'Archived'];

/**
 * PackageMembershipAssignment Schema (Strict Addition-Only Feature)
 * Links existing `MembershipPackage` records to existing `Customer` (Student) records,
 * preserving existing Student, Enrollment, Billing, and Invoice workflows untouched.
 */
const includedProgramSnapshotSchema = new mongoose.Schema(
  {
    program: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      required: true,
    },
    title: {
      type: String,
      trim: true,
      default: '',
    },
    code: {
      type: String,
      trim: true,
      default: '',
    },
    category: {
      type: String,
      trim: true,
      default: '',
    },
  },
  { _id: false }
);

const packageMembershipAssignmentSchema = new mongoose.Schema(
  {
    assignmentId: {
      type: String,
      required: [true, 'Assignment ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Student reference is required'],
    },
    package: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MembershipPackage',
      required: [true, 'Membership package reference is required'],
    },
    packageCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    packageName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 150,
    },
    packageDescription: {
      type: String,
      trim: true,
      default: '',
      maxlength: 2000,
    },
    packageVersion: {
      type: Number,
      default: 1,
      min: 1,
    },
    includedPrograms: {
      type: [includedProgramSnapshotSchema],
      default: [],
    },
    totalPrograms: {
      type: Number,
      default: 0,
      min: 0,
    },
    assignmentDate: {
      type: Date,
      default: Date.now,
    },
    assignedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    status: {
      type: String,
      enum: ASSIGNMENT_STATUSES,
      default: 'Active',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
    },
  },
  {
    timestamps: true,
    collection: 'package_membership_assignments',
  }
);

packageMembershipAssignmentSchema.index({ student: 1, assignmentDate: -1 });
packageMembershipAssignmentSchema.index({ package: 1, status: 1 });
packageMembershipAssignmentSchema.index({ status: 1, assignmentDate: -1 });

module.exports = mongoose.model(
  'PackageMembershipAssignment',
  packageMembershipAssignmentSchema
);
module.exports.ASSIGNMENT_STATUSES = ASSIGNMENT_STATUSES;
