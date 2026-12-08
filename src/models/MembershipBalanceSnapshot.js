const mongoose = require('mongoose');

/**
 * MembershipBalanceSnapshot Schema (Addition-Only Feature)
 * Maintains immutable historical audit records of calculated remaining
 * membership program balances per assigned student membership.
 * Completely independent of Student Financial Balance / Credit Wallet / Invoices.
 */
const membershipBalanceSnapshotSchema = new mongoose.Schema(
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
    totalPrograms: {
      type: Number,
      required: true,
      min: 0,
    },
    completedPrograms: {
      type: Number,
      required: true,
      min: 0,
    },
    remainingPrograms: {
      type: Number,
      required: true,
      min: 0,
    },
    completionPercentage: {
      type: Number,
      required: true,
      min: 0,
      max: 100,
    },
    triggerEvent: {
      type: String,
      enum: [
        'INITIALIZED',
        'PROGRAM_COMPLETED',
        'PROGRAM_PENDING',
        'PACKAGE_SYNC',
        'MANUAL_RECALC',
      ],
      default: 'MANUAL_RECALC',
    },
    triggeredByProgram: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      default: null,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    calculatedAt: {
      type: Date,
      default: Date.now,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
  },
  {
    timestamps: true,
    collection: 'membership_balance_snapshots',
  }
);

membershipBalanceSnapshotSchema.index({ assignment: 1, calculatedAt: -1 });
membershipBalanceSnapshotSchema.index({ membership: 1, student: 1, calculatedAt: -1 });

module.exports = mongoose.model('MembershipBalanceSnapshot', membershipBalanceSnapshotSchema);
