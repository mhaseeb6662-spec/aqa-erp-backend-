const mongoose = require('mongoose');

/**
 * Membership Package / Plan Schema (Addition-Only Module)
 * References existing `Program` and `User` collections read-only.
 */
const includedProgramSchema = new mongoose.Schema(
  {
    program: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      required: [true, 'Program reference is required'],
    },
    sessionsIncluded: {
      type: Number,
      default: 1,
      min: [1, 'Sessions included must be at least 1'],
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
  },
  { _id: false }
);

const membershipSchema = new mongoose.Schema(
  {
    membershipCode: {
      type: String,
      required: [true, 'Membership ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    name: {
      type: String,
      required: [true, 'Membership name is required'],
      trim: true,
      maxlength: 150,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 2000,
    },
    includedPrograms: {
      type: [includedProgramSchema],
      default: [],
    },
    package: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MembershipPackage',
      default: null,
    },
    price: {
      type: Number,
      default: 0,
      min: [0, 'Membership price cannot be negative'],
    },
    durationDays: {
      type: Number,
      default: 365,
      min: [1, 'Validity duration must be at least 1 day'],
    },
    status: {
      type: String,
      enum: ['Active', 'Inactive', 'Draft', 'Archived'],
      default: 'Active',
    },
    isArchived: {
      type: Boolean,
      default: false,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    archivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'memberships',
  }
);

membershipSchema.index({ status: 1, isArchived: 1, createdAt: -1 });
membershipSchema.index({ 'includedPrograms.program': 1 });
membershipSchema.index({ name: 'text', description: 'text', membershipCode: 'text' });

module.exports = mongoose.model('Membership', membershipSchema);
