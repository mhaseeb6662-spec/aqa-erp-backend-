const mongoose = require('mongoose');

/**
 * MembershipPackageProgram Relationship Schema (Addition-Only Feature)
 * Foreign-key join table linking MembershipPackage -> existing Program documents
 * read-only, enforcing uniqueness so the same program cannot be added twice.
 */
const membershipPackageProgramSchema = new mongoose.Schema(
  {
    package: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MembershipPackage',
      required: [true, 'Package reference is required'],
    },
    program: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      required: [true, 'Program reference is required'],
    },
    displayOrder: {
      type: Number,
      default: 0,
    },
    addedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    addedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
    collection: 'membership_package_programs',
  }
);

membershipPackageProgramSchema.index({ package: 1, program: 1 }, { unique: true });
membershipPackageProgramSchema.index({ program: 1 });

module.exports = mongoose.model('MembershipPackageProgram', membershipPackageProgramSchema);
