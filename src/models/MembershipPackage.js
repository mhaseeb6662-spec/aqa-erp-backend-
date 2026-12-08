const mongoose = require('mongoose');

/**
 * MembershipPackage Schema (Addition-Only Feature)
 * Stores multi-program package metadata without altering existing Program tables
 * and without inventing prices, discounts, validity, or tax rules.
 */
const packageRevisionSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    packageCode: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    status: { type: String, default: 'Active' },
    programIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Program' }],
    savedAt: { type: Date, default: Date.now },
    savedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false }
);

const membershipPackageSchema = new mongoose.Schema(
  {
    packageCode: {
      type: String,
      required: [true, 'Package ID is required'],
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    name: {
      type: String,
      required: [true, 'Package name is required'],
      trim: true,
      maxlength: 150,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 2000,
    },
    status: {
      type: String,
      enum: ['Active', 'Inactive', 'Draft', 'Archived'],
      default: 'Active',
    },
    version: {
      type: Number,
      default: 1,
      min: 1,
    },
    revisionHistory: {
      type: [packageRevisionSchema],
      default: [],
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
    collection: 'membership_packages',
  }
);

membershipPackageSchema.index({ status: 1, isArchived: 1, createdAt: -1 });
membershipPackageSchema.index({ name: 'text', description: 'text', packageCode: 'text' });

module.exports = mongoose.model('MembershipPackage', membershipPackageSchema);
