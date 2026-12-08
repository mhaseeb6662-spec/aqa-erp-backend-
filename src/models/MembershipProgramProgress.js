const mongoose = require('mongoose');

/**
 * MembershipProgramProgress Schema (Addition-Only Feature)
 * Tracks completion of each individual program inside a student's assigned membership.
 * Uses existing ERP status convention: 'Pending' | 'Completed'.
 * Enforces unique `{ assignment, program }` to prevent duplicate completion records
 * and preserves full audit history.
 */
const completionHistoryEntrySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['INITIALIZED', 'MARKED_COMPLETED', 'MARKED_PENDING'],
      required: true,
    },
    previousStatus: {
      type: String,
      enum: ['Pending', 'Completed', null],
      default: null,
    },
    newStatus: {
      type: String,
      enum: ['Pending', 'Completed'],
      required: true,
    },
    completedAtSnapshot: {
      type: Date,
      default: null,
    },
    changedAt: {
      type: Date,
      default: Date.now,
    },
    changedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
  },
  { _id: false }
);

const membershipProgramProgressSchema = new mongoose.Schema(
  {
    assignment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MembershipAssignment',
      required: [true, 'Membership assignment reference is required'],
    },
    membership: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Membership',
      required: [true, 'Membership reference is required'],
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Student reference is required'],
    },
    program: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      required: [true, 'Program reference is required'],
    },
    status: {
      type: String,
      enum: ['Pending', 'Completed'],
      default: 'Pending',
    },
    completedAt: {
      type: Date,
      default: null,
    },
    completedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    history: {
      type: [completionHistoryEntrySchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: 'membership_program_progress',
  }
);

// Prevent duplicate completion records for the same program in the same assignment
membershipProgramProgressSchema.index({ assignment: 1, program: 1 }, { unique: true });
membershipProgramProgressSchema.index({ membership: 1, program: 1 });
membershipProgramProgressSchema.index({ student: 1, status: 1 });
membershipProgramProgressSchema.index({ assignment: 1, status: 1 });

module.exports = mongoose.model('MembershipProgramProgress', membershipProgramProgressSchema);
