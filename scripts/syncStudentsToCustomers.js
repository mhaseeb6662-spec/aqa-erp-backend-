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

  // Check how many customers already exist
  const existingCustomers = await Customer.find().lean();
  console.log(`Existing Customer records in DB: ${existingCustomers.length}`);

  const existingPhoneSet = new Set(existingCustomers.map(c => (c.phone || '').trim()).filter(Boolean));
  const existingEmailSet = new Set(existingCustomers.map(c => (c.email || '').trim().toLowerCase()).filter(Boolean));
  const existingNameSet = new Set(existingCustomers.map(c => (c.fullName || '').trim().toLowerCase()).filter(Boolean));

  const customerDocs = [];
  let skipped = 0;

  for (const s of students) {
    const p = profileByUserMap.get(String(s._id)) || profileByCodeMap.get(String(s.studentCode));
    const parent = p?.parentUser ? parentMap.get(String(p.parentUser)) : null;

    let fullName = s.fullName;
    if (!fullName && p?.firstName) {
      fullName = `${p.firstName} ${p.lastName || ''}`.trim();
    }
    if (!fullName) fullName = 'Student';

    const phone = s.phone || p?.emergencyContact?.phone || parent?.phone || 'N/A';
    const email = s.email || parent?.email || '';
    const parentFullName = parent?.fullName || p?.emergencyContact?.name || '';
    const parentPhone = parent?.phone || p?.emergencyContact?.phone || '';
    const parentEmail = parent?.email || '';
    const studentCode = s.studentCode || p?.studentCode || '';

    let gender = p?.gender || 'Prefer not to say';
    if (!['Male', 'Female', 'Other', 'Prefer not to say'].includes(gender)) {
      gender = 'Prefer not to say';
    }

    // Skip if already in Customer collection
    if (existingCustomers.length > 0) {
      const normEmail = email.trim().toLowerCase();
      const normName = fullName.trim().toLowerCase();
      if ((normEmail && existingEmailSet.has(normEmail)) || (existingNameSet.has(normName) && existingPhoneSet.has(phone.trim()))) {
        skipped++;
        continue;
      }
    }

    customerDocs.push({
      fullName: fullName.trim(),
      phone: phone.trim() || 'N/A',
      email: email.trim().toLowerCase(),
      dateOfBirth: p?.dateOfBirth || null,
      gender,
      parentFullName: parentFullName.trim(),
      parentEmail: parentEmail.trim().toLowerCase(),
      parentPhone: parentPhone.trim(),
      parentRelationship: p?.emergencyContact?.relationship || 'Guardian',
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

  console.log(`Prepared ${customerDocs.length} customer records to insert (${skipped} skipped).`);

  if (customerDocs.length > 0) {
    // Insert in batches of 500
    const batchSize = 500;
    for (let i = 0; i < customerDocs.length; i += batchSize) {
      const batch = customerDocs.slice(i, i + batchSize);
      await Customer.insertMany(batch, { ordered: false });
      console.log(`Inserted batch ${Math.floor(i / batchSize) + 1} / ${Math.ceil(customerDocs.length / batchSize)}`);
    }
  }

  const finalCount = await Customer.countDocuments();
  console.log(`Sync complete! Total customers in DB now: ${finalCount}`);
  process.exit(0);
}

sync().catch(err => {
  console.error('Sync failed:', err);
  process.exit(1);
});
