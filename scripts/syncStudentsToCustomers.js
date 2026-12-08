require('dotenv').config();
const mongoose = require('mongoose');

async function sync() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error('MONGO_URI is missing!');
    process.exit(1);
  }

  await mongoose.connect(mongoUri);
  console.log('Connected to MongoDB.');

  const User = require('../src/models/User');
  const StudentProfile = require('../src/models/StudentProfile');
  const Customer = require('../src/models/Customer');

  console.log('Fetching students from User collection...');
  const students = await User.find({ isStudent: true }).lean();
  console.log(`Found ${students.length} student users.`);

  console.log('Fetching profiles...');
  const profiles = await StudentProfile.find().lean();
  const profileByUserMap = new Map();
  const profileByCodeMap = new Map();
  for (const p of profiles) {
    if (p.user) profileByUserMap.set(String(p.user), p);
    if (p.studentCode) profileByCodeMap.set(String(p.studentCode), p);
  }

  console.log('Fetching parent users...');
  const parentIds = profiles.map(p => p.parentUser).filter(Boolean);
  const parents = await User.find({ _id: { $in: parentIds } }).lean();
  const parentMap = new Map(parents.map(p => [String(p._id), p]));

  // Existing customer check
  const existingCustomers = await Customer.find().lean();
  console.log(`Existing Customer records in DB: ${existingCustomers.length}`);
  const existingNames = new Set(existingCustomers.map(c => (c.fullName || '').trim().toLowerCase()));
  const existingPhones = new Set(existingCustomers.map(c => (c.phone || '').trim()));

  let insertedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  const validGenders = ['Male', 'Female', 'Other', 'Prefer not to say'];
  const validRelationships = ['Father', 'Mother', 'Guardian', 'Other'];

  const toInsert = [];

  for (const s of students) {
    const p = profileByUserMap.get(String(s._id)) || profileByCodeMap.get(String(s.studentCode));
    const parent = p?.parentUser ? parentMap.get(String(p.parentUser)) : null;

    let fullName = s.fullName;
    if (!fullName && p?.firstName) {
      fullName = `${p.firstName} ${p.lastName || ''}`.trim();
    }
    if (!fullName) fullName = 'Student';
    fullName = fullName.trim().substring(0, 120);

    const phone = (s.phone || p?.emergencyContact?.phone || parent?.phone || 'N/A').trim();
    const email = (s.email || parent?.email || '').trim().toLowerCase();

    // Check if already in Customer
    const normName = fullName.toLowerCase();
    if (existingNames.has(normName) && (existingPhones.has(phone) || existingCustomers.some(c => c.email && c.email === email))) {
      skippedCount++;
      continue;
    }

    // Normalize gender
    let gender = 'Prefer not to say';
    if (p?.gender) {
      const g = p.gender.trim();
      const gLow = g.toLowerCase();
      if (validGenders.includes(g)) gender = g;
      else if (gLow.startsWith('m') || gLow === 'boy') gender = 'Male';
      else if (gLow.startsWith('f') || gLow === 'girl') gender = 'Female';
    }

    // Normalize parent relationship
    let parentRelationship = 'Guardian';
    if (p?.emergencyContact?.relationship) {
      const relLow = p.emergencyContact.relationship.toLowerCase();
      if (relLow.includes('father') || relLow.includes('dad')) parentRelationship = 'Father';
      else if (relLow.includes('mother') || relLow.includes('mom')) parentRelationship = 'Mother';
      else if (relLow.includes('guard')) parentRelationship = 'Guardian';
      else parentRelationship = 'Other';
    }

    const parentFullName = (parent?.fullName || p?.emergencyContact?.name || '').trim();
    const parentPhone = (parent?.phone || p?.emergencyContact?.phone || '').trim();
    const parentEmail = (parent?.email || '').trim().toLowerCase();
    const studentCode = s.studentCode || p?.studentCode || '';

    toInsert.push({
      fullName,
      phone: phone || 'N/A',
      email: email || '',
      dateOfBirth: p?.dateOfBirth || null,
      gender,
      parentFullName,
      parentEmail,
      parentPhone,
      parentRelationship,
      branch: p?.primaryBranch || s.branch || null,
      source: 'Migrated',
      conversionNote: studentCode ? `Student Code: ${studentCode}` : '',
      notes: studentCode ? `Migrated Student Profile. Student Code: ${studentCode}` : 'Migrated Student Profile',
      convertedAt: s.createdAt || p?.createdAt || new Date(),
      createdAt: s.createdAt || p?.createdAt || new Date(),
      updatedAt: s.updatedAt || new Date(),
      hasBehaviouralNeeds: Boolean(p?.hasBehaviouralNeeds),
      socialMediaConsent: p?.socialMediaConsent !== false,
    });
  }

  console.log(`Total records prepared to insert: ${toInsert.length} (${skippedCount} already existed)`);

  const batchSize = 100;
  for (let i = 0; i < toInsert.length; i += batchSize) {
    const chunk = toInsert.slice(i, i + batchSize);
    try {
      await Customer.insertMany(chunk, { ordered: false });
      insertedCount += chunk.length;
    } catch (chunkErr) {
      // If any failed in chunk, fallback to single inserts for this chunk
      for (const doc of chunk) {
        try {
          await Customer.create(doc);
          insertedCount++;
        } catch (singleErr) {
          errorCount++;
        }
      }
    }
    if ((i + batchSize) % 500 === 0 || i + batchSize >= toInsert.length) {
      console.log(`Progress: ${Math.min(i + batchSize, toInsert.length)} / ${toInsert.length} processed.`);
    }
  }

  const finalTotal = await Customer.countDocuments();
  console.log(`\n========================================`);
  console.log(`SYNC RESULTS:`);
  console.log(`Successfully Inserted: ${insertedCount}`);
  console.log(`Already Existed (Skipped): ${skippedCount}`);
  console.log(`Errors: ${errorCount}`);
  console.log(`Total Customers in Database: ${finalTotal}`);
  console.log(`========================================\n`);

  process.exit(0);
}

sync().catch(err => {
  console.error('Fatal sync failure:', err);
  process.exit(1);
});
