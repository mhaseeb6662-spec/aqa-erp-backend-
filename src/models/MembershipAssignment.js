const mongoose = require('mongoose');

/**
 * MembershipAssignment Schema (Addition-Only Module)
 * Links a `Membership` to existing `Customer` (Student) records without
 * modifying any existing `Customer`, `User`, or `StudentProfile` table.
 */
const membershipAssignmentSchema = new mongoose.Schema(
  {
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
    assignedDate: {
      type: Date,
      default: Date.now,
    },
    expiryDate: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: ['Active', 'Completed', 'Expired', 'Suspended', 'Archived'],
      default: 'Active',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    balanceSummary: {
      totalPrograms: { type: Number, default: 0, min: 0 },
      completedPrograms: { type: Number, default: 0, min: 0 },
      remainingPrograms: { type: Number, default: 0, min: 0 },
      completionPercentage: { type: Number, default: 0, min: 0, max: 100 },
      lastCalculatedAt: { type: Date, default: null },
    },
    programProgress: {
      type: [
        {
          program: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Program',
            required: true,
          },
          sessionsCompleted: {
            type: Number,
            default: 0,
            min: 0,
          },
          completed: {
            type: Boolean,
            default: false,
          },
          completedAt: {
            type: Date,
            default: null,
          },
          updatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
          },
        },
      ],
      default: [],
    },
    assignedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'membership_assignments',
  }
);

membershipAssignmentSchema.index({ membership: 1, student: 1 }, { unique: true });
membershipAssignmentSchema.index({ membership: 1, status: 1 });
membershipAssignmentSchema.index({ student: 1, status: 1 });

module.exports = mongoose.model('MembershipAssignment', membershipAssignmentSchema);
