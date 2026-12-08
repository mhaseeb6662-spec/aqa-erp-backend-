const mongoose = require('mongoose');
const MembershipPackage = require('../models/MembershipPackage');
const MembershipPackageProgram = require('../models/MembershipPackageProgram');
const Program = require('../models/Program');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendResponse = require('../utils/apiResponse');

const ALLOWED_STATUSES = ['Active', 'Inactive', 'Draft', 'Archived'];

async function generateUniquePackageCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `PKG-${suffix}`;
    const exists = await MembershipPackage.exists({ packageCode: candidate });
    if (!exists) return candidate;
  }
  return `PKG-${Date.now().toString().slice(-6)}`;
}

/**
 * Validates programIds array:
 *  - Rejects duplicates explicitly (no duplicate program selection).
 *  - Verifies every program ID exists in the existing `Program` collection (read-only).
 */
async function validatePackageProgramIds(rawProgramIds) {
  if (!Array.isArray(rawProgramIds)) {
    throw new AppError('programIds must be an array.', 400);
  }
  if (rawProgramIds.length === 0) {
    throw new AppError('Please select at least one program for the package.', 400);
  }

  const normalized = rawProgramIds.map((item) =>
    String(typeof item === 'object' ? item?._id || item?.program?._id || item?.program || item : item).trim()
  );

  for (const id of normalized) {
    if (!id || !mongoose.isValidObjectId(id)) {
      throw new AppError('One or more selected program IDs are invalid.', 400);
    }
  }

  const uniqueIds = new Set(normalized);
  if (uniqueIds.size !== normalized.length) {
    throw new AppError('Duplicate programs are not allowed in the same package.', 400);
  }

  const existingPrograms = await Program.find({ _id: { $in: normalized } })
    .select('_id')
    .lean();

  if (existingPrograms.length !== normalized.length) {
    throw new AppError('One or more selected programs were not found in Program Management.', 400);
  }

  return normalized.map((id) => new mongoose.Types.ObjectId(id));
}

async function hydratePackageById(packageId) {
  const pkg = await MembershipPackage.findById(packageId)
    .populate('createdBy', 'fullName email')
    .populate('updatedBy', 'fullName email')
    .populate('archivedBy', 'fullName email')
    .populate('revisionHistory.savedBy', 'fullName email')
    .populate('revisionHistory.programIds', 'title code category')
    .lean();

  if (!pkg) return null;

  const links = await MembershipPackageProgram.find({ package: pkg._id })
    .populate({
      path: 'program',
      select: 'title code category level ageGroup durationWeeks durationHours durationMinutes sessionsCount price status branches',
      populate: { path: 'branches', select: 'name code' },
    })
    .sort({ displayOrder: 1, createdAt: 1 })
    .lean();

  const validPrograms = links.filter((l) => Boolean(l.program)).map((l) => ({
    linkId: l._id,
    displayOrder: l.displayOrder,
    addedAt: l.addedAt,
    ...l.program,
  }));

  return {
    ...pkg,
    programs: validPrograms,
    totalPrograms: validPrograms.length,
  };
}

/**
 * GET /api/v1/membership-packages
 * Search, filter, sort, and paginate membership packages.
 */
exports.getPackages = catchAsync(async (req, res) => {
  const {
    search = '',
    status = '',
    programId = '',
    sortBy = 'createdAt',
    sortOrder = 'desc',
    page = 1,
    limit = 10,
    includeArchived = 'false',
  } = req.query;

  const filter = {};

  if (status && status !== 'all') {
    if (!ALLOWED_STATUSES.includes(status)) {
      throw new AppError(`Invalid status filter. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400);
    }
    filter.status = status;
  } else if (includeArchived !== 'true') {
    filter.status = { $ne: 'Archived' };
    filter.isArchived = { $ne: true };
  }

  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    filter.$or = [
      { packageCode: regex },
      { name: regex },
      { description: regex },
    ];
  }

  if (programId) {
    if (!mongoose.isValidObjectId(programId)) {
      throw new AppError('Invalid programId filter.', 400);
    }
    const matchingPkgIds = await MembershipPackageProgram.find({
      program: new mongoose.Types.ObjectId(programId),
    }).distinct('package');
    filter._id = { $in: matchingPkgIds };
  }

  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const skip = (pageNum - 1) * limitNum;

  const allowedSortFields = {
    createdAt: 'createdAt',
    name: 'name',
    packageCode: 'packageCode',
    status: 'status',
  };
  const sortField = allowedSortFields[sortBy] || 'createdAt';
  const sortDir = sortOrder === 'asc' ? 1 : -1;

  const [packages, total] = await Promise.all([
    MembershipPackage.find(filter)
      .populate('createdBy', 'fullName email')
      .sort({ [sortField]: sortDir, _id: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    MembershipPackage.countDocuments(filter),
  ]);

  const pkgIds = packages.map((p) => p._id);
  const links = pkgIds.length
    ? await MembershipPackageProgram.find({ package: { $in: pkgIds } })
        .populate('program', 'title code category level sessionsCount price status')
        .sort({ displayOrder: 1, createdAt: 1 })
        .lean()
    : [];

  const programsByPkg = new Map();
  for (const link of links) {
    if (!link.program) continue;
    const key = String(link.package);
    if (!programsByPkg.has(key)) programsByPkg.set(key, []);
    programsByPkg.get(key).push({
      linkId: link._id,
      displayOrder: link.displayOrder,
      ...link.program,
    });
  }

  const enriched = packages.map((p) => {
    const progs = programsByPkg.get(String(p._id)) || [];
    return {
      ...p,
      programs: progs,
      totalPrograms: progs.length,
    };
  });

  return sendResponse(res, 200, 'Membership packages fetched successfully.', enriched, {
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.max(Math.ceil(total / limitNum), 1),
  });
});

/**
 * GET /api/v1/membership-packages/:id
 * Fetch full details for a single package.
 */
exports.getPackageById = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid package ID.', 400));
  }

  const pkg = await hydratePackageById(req.params.id);
  if (!pkg) {
    return next(new AppError('Membership package not found.', 404));
  }

  return sendResponse(res, 200, 'Membership package fetched successfully.', pkg);
});

/**
 * POST /api/v1/membership-packages
 * Create a new multi-program package.
 */
exports.createPackage = catchAsync(async (req, res, next) => {
  const {
    packageCode,
    name,
    description = '',
    status = 'Active',
    programIds = [],
  } = req.body;

  if (!name || !String(name).trim()) {
    return next(new AppError('Package name is required.', 400));
  }

  if (!ALLOWED_STATUSES.includes(status)) {
    return next(new AppError(`Invalid status. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400));
  }

  let resolvedCode = packageCode ? String(packageCode).trim().toUpperCase() : '';
  if (resolvedCode) {
    const duplicate = await MembershipPackage.exists({ packageCode: resolvedCode });
    if (duplicate) {
      return next(new AppError(`Package ID "${resolvedCode}" already exists.`, 400));
    }
  } else {
    resolvedCode = await generateUniquePackageCode();
  }

  const validatedProgramIds = await validatePackageProgramIds(programIds);

  const pkg = await MembershipPackage.create({
    packageCode: resolvedCode,
    name: String(name).trim(),
    description: String(description || '').trim(),
    status,
    version: 1,
    isArchived: status === 'Archived',
    archivedAt: status === 'Archived' ? new Date() : null,
    archivedBy: status === 'Archived' ? req.user?._id : null,
    createdBy: req.user?._id || null,
    updatedBy: req.user?._id || null,
  });

  const linkDocs = validatedProgramIds.map((progId, index) => ({
    package: pkg._id,
    program: progId,
    displayOrder: index,
    addedBy: req.user?._id || null,
  }));
  await MembershipPackageProgram.insertMany(linkDocs);

  const hydrated = await hydratePackageById(pkg._id);
  return sendResponse(res, 201, 'Membership package created successfully.', hydrated);
});

/**
 * PUT / PATCH /api/v1/membership-packages/:id
 * Edit a package while preserving previous state in revisionHistory (no silent overwrite of history).
 */
exports.updatePackage = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid package ID.', 400));
  }

  const pkg = await MembershipPackage.findById(req.params.id);
  if (!pkg) {
    return next(new AppError('Membership package not found.', 404));
  }

  const {
    packageCode,
    name,
    description,
    status,
    programIds,
  } = req.body;

  // Capture historical snapshot before applying updates
  const currentLinks = await MembershipPackageProgram.find({ package: pkg._id })
    .sort({ displayOrder: 1 })
    .lean();
  pkg.revisionHistory.push({
    version: pkg.version || 1,
    packageCode: pkg.packageCode,
    name: pkg.name,
    description: pkg.description,
    status: pkg.status,
    programIds: currentLinks.map((l) => l.program),
    savedAt: new Date(),
    savedBy: req.user?._id || null,
  });

  if (packageCode !== undefined) {
    const cleanCode = String(packageCode).trim().toUpperCase();
    if (!cleanCode) {
      return next(new AppError('Package ID cannot be empty.', 400));
    }
    if (cleanCode !== pkg.packageCode) {
      const duplicate = await MembershipPackage.exists({
        packageCode: cleanCode,
        _id: { $ne: pkg._id },
      });
      if (duplicate) {
        return next(new AppError(`Package ID "${cleanCode}" already exists.`, 400));
      }
      pkg.packageCode = cleanCode;
    }
  }

  if (name !== undefined) {
    if (!String(name).trim()) {
      return next(new AppError('Package name cannot be empty.', 400));
    }
    pkg.name = String(name).trim();
  }

  if (description !== undefined) {
    pkg.description = String(description || '').trim();
  }

  if (status !== undefined) {
    if (!ALLOWED_STATUSES.includes(status)) {
      return next(new AppError(`Invalid status. Allowed: ${ALLOWED_STATUSES.join(', ')}`, 400));
    }
    pkg.status = status;
    if (status === 'Archived') {
      pkg.isArchived = true;
      pkg.archivedAt = pkg.archivedAt || new Date();
      pkg.archivedBy = pkg.archivedBy || req.user?._id || null;
    } else {
      pkg.isArchived = false;
      pkg.archivedAt = null;
      pkg.archivedBy = null;
    }
  }

  if (programIds !== undefined) {
    const validatedProgramIds = await validatePackageProgramIds(programIds);
    await MembershipPackageProgram.deleteMany({ package: pkg._id });
    const linkDocs = validatedProgramIds.map((progId, index) => ({
      package: pkg._id,
      program: progId,
      displayOrder: index,
      addedBy: req.user?._id || null,
    }));
    await MembershipPackageProgram.insertMany(linkDocs);
  }

  pkg.version = (pkg.version || 1) + 1;
  pkg.updatedBy = req.user?._id || null;
  await pkg.save();

  const hydrated = await hydratePackageById(pkg._id);
  return sendResponse(res, 200, 'Membership package updated successfully.', hydrated);
});

/**
 * DELETE /api/v1/membership-packages/:id
 * Soft-archives by default, or deletes permanently when ?permanent=true.
 */
exports.deleteOrArchivePackage = catchAsync(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return next(new AppError('Invalid package ID.', 400));
  }

  const pkg = await MembershipPackage.findById(req.params.id);
  if (!pkg) {
    return next(new AppError('Membership package not found.', 404));
  }

  if (req.query.permanent === 'true') {
    await MembershipPackageProgram.deleteMany({ package: pkg._id });
    await MembershipPackage.findByIdAndDelete(pkg._id);
    return sendResponse(res, 200, 'Membership package permanently deleted.', {
      _id: pkg._id,
      packageCode: pkg.packageCode,
      deleted: true,
    });
  }

  pkg.status = 'Archived';
  pkg.isArchived = true;
  pkg.archivedAt = new Date();
  pkg.archivedBy = req.user?._id || null;
  pkg.updatedBy = req.user?._id || null;
  await pkg.save();

  const hydrated = await hydratePackageById(pkg._id);
  return sendResponse(res, 200, 'Membership package archived successfully.', hydrated);
});
