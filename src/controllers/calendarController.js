const CalendarEvent = require('../models/CalendarEvent');
const Lead = require('../models/Lead');
const Customer = require('../models/Customer');
const User = require('../models/User');
const Program = require('../models/Program');
const Branch = require('../models/Branch');
const Vessel = require('../models/Vessel');
const Schedule = require('../models/Schedule');
const Booking = require('../models/Booking');
const Invoice = require('../models/Invoice');
const AppError = require('../utils/appError');
const catchAsync = require('../utils/catchAsync');
const sendResponse = require('../utils/apiResponse');
const { syncCalendarEventToSchedule, removeCalendarEventSchedule, combineDateAndTime } = require('../utils/syncCalendarSchedule');

function addMinutesToTime(timeStr, minutes) {
  if (!timeStr || !timeStr.includes(':')) return '';
  const [h, m] = timeStr.split(':').map(Number);
  const totalMins = (h * 60 + m + Number(minutes)) % (24 * 60);
  const newH = Math.floor(totalMins / 60);
  const newM = totalMins % 60;
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
}

function calculateMinutesDiff(startTime, endTime) {
  if (!startTime || !endTime || !startTime.includes(':') || !endTime.includes(':')) return 60;
  const [h1, m1] = startTime.split(':').map(Number);
  const [h2, m2] = endTime.split(':').map(Number);
  let diff = (h2 * 60 + m2) - (h1 * 60 + m1);
  if (diff < 0) diff += 24 * 60;
  return diff > 0 ? diff : 60;
}

const POPULATE_FIELDS = [
  { path: 'lead', select: 'fullName phone email source stage' },
  { path: 'student', select: 'fullName phone email' },
  { path: 'teacher', select: 'fullName email branch' },
  { path: 'teachers', select: 'fullName email branch' },
  { path: 'program', select: 'title code category level price calendarColor durationWeeks sessionsCount' },
  { path: 'branch', select: 'name code city address' },
  { path: 'boat', select: 'name vesselId registrationNumber vesselType operationalStatus capacity branch' },
  { path: 'vessel', select: 'name vesselId registrationNumber vesselType operationalStatus capacity branch' },
  { path: 'createdBy', select: 'fullName email' },
  { path: 'registrations.lead', select: 'fullName phone email source stage' },
  { path: 'registrations.student', select: 'fullName phone email' },
  { path: 'registrations.invoice', select: 'invoiceNumber totalAmount amountPaid balanceDue status dueDate' },
];

const CATEGORY_COLOR_MAP = {
  'Fishing Essentials': 'blue',
  'Offshore & Deep Sea': 'emerald',
  'Kayak & Boating': 'teal',
  'Junior Angler': 'rose',
  'Spearfishing & Diving': 'purple',
  'Custom Private': 'amber',
};

const getCategoryColor = (category, programColor) => {
  if (programColor) return programColor;
  if (!category) return 'blue';
  return CATEGORY_COLOR_MAP[category] || 'blue';
};

const toDayStart = (value) => {
  if (!value) return new Date();
  const dateStr = String(value).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return new Date(`${dateStr}T00:00:00.000Z`);
  }
  const d = new Date(value);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

const toDayEnd = (value) => {
  if (!value) return new Date();
  const dateStr = String(value).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return new Date(`${dateStr}T23:59:59.999Z`);
  }
  const d = new Date(value);
  d.setUTCHours(23, 59, 59, 999);
  return d;
};

const parseUtcDate = (value) => {
  if (!value) return new Date();
  const dateStr = String(value).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return new Date(`${dateStr}T00:00:00.000Z`);
  }
  return new Date(value);
};

/**
 * Ensures an active official Invoice exists for a student enrolled in a program via Calendar.
 * If one does not exist, it creates a new invoice with 5% VAT and Net 15 Days payment terms.
 */
async function ensureRegistrationInvoice({ eventId, registration, studentId, program, branchId, actorId }) {
  if (!studentId || !program || !program._id) return null;

  // 1. If registration already has an invoice ID, check it
  if (registration && registration.invoice) {
    const invId = registration.invoice._id || registration.invoice;
    const existing = await Invoice.findById(invId).lean();
    if (existing && existing.status !== 'Cancelled') {
      return existing;
    }
  }

  // 2. Check if an active invoice for this student and program already exists
  const existingInv = await Invoice.findOne({
    $or: [{ student: studentId }, { customer: studentId }],
    program: program._id,
    status: { $nin: ['Cancelled'] },
  }).sort({ createdAt: -1 });

  if (existingInv) {
    if (registration) {
      registration.invoice = existingInv._id;
      registration.paymentStatus = existingInv.status === 'Paid' ? 'Paid' : 'Invoiced';
    }
    return existingInv;
  }

  // 3. Resolve student customer record
  const studentDoc = await Customer.findById(studentId);
  if (!studentDoc) return null;

  // Generate unique invoice number: INV-XXXXXX
  let invoiceNumber = '';
  let exists = true;
  while (exists) {
    const randomSuffix = Math.floor(100000 + Math.random() * 900000);
    invoiceNumber = `INV-${randomSuffix}`;
    exists = await Invoice.findOne({ invoiceNumber });
  }

  const unitPrice = Math.max(0, Number(program.price) || 0);
  const taxRate = 5; // standard UAE VAT
  const taxAmount = Math.round(((unitPrice * taxRate) / 100) * 100) / 100;
  const totalAmount = unitPrice + taxAmount;

  const eventTitle = (eventId && (eventId.title || (typeof eventId === 'object' && eventId.title))) || 'Program Enrollment';

  const newInvoice = await Invoice.create({
    invoiceNumber,
    customer: studentDoc._id,
    student: studentDoc._id,
    invoicedBy: actorId || null,
    program: program._id,
    branch: branchId || (eventId && eventId.branch ? (eventId.branch._id || eventId.branch) : null) || studentDoc.branch || null,
    lineItems: [
      {
        item: program.title || 'Academy Program',
        description: `Enrollment in ${program.title} (${eventTitle})`,
        quantity: 1,
        unitPrice,
        amount: unitPrice,
        discount: { type: 'fixed', value: 0, amount: 0 },
        taxRate,
        taxAmount,
        program: program._id,
      },
    ],
    subtotal: unitPrice,
    totalExcludingTax: unitPrice,
    taxRate,
    taxAmount,
    discount: 0,
    roundingAdjustment: 0,
    totalAmount,
    balanceDue: totalAmount,
    amountPaid: 0,
    status: 'Sent',
    issuedDate: new Date(),
    dueDate: new Date(Date.now() + 15 * 86400000), // Net 15 days
    paymentTerms: 'Net 15 Days',
    notes: `Invoice automatically generated for ${program.title} enrollment via Calendar Schedule.`,
    createdBy: actorId || null,
  });

  if (registration) {
    registration.invoice = newInvoice._id;
    registration.paymentStatus = 'Invoiced';
  }

  return newInvoice;
}

/**
 * Helper to enrich calendar events with:
 * 1. Matching Program data and Color Theme
 * 2. Automated Financial / Invoice / Payment calculations
 */
const enrichEventsWithFinancials = async (events) => {
  if (!events || events.length === 0) return [];

  // 1. Fetch all programs to match subject/title if program ref isn't set
  const allPrograms = await Program.find().lean();
  const programMapById = new Map();
  const programMapByTitle = new Map();
  const programMapByCategory = new Map();

  allPrograms.forEach((p) => {
    programMapById.set(String(p._id), p);
    if (p.title) programMapByTitle.set(p.title.trim().toLowerCase(), p);
    if (p.code) programMapByTitle.set(p.code.trim().toLowerCase(), p);
    if (p.category) {
      if (!programMapByCategory.has(p.category.trim().toLowerCase())) {
        programMapByCategory.set(p.category.trim().toLowerCase(), p);
      }
    }
  });

  // 2. Collect all student/customer/lead IDs and invoice IDs
  const studentIds = new Set();
  const leadIds = new Set();
  const invoiceIds = new Set();

  events.forEach((ev) => {
    if (ev.student) studentIds.add(String(ev.student._id || ev.student));
    if (ev.lead) leadIds.add(String(ev.lead._id || ev.lead));
    if (Array.isArray(ev.registrations)) {
      ev.registrations.forEach((r) => {
        if (r.student) studentIds.add(String(r.student._id || r.student));
        if (r.lead) leadIds.add(String(r.lead._id || r.lead));
        if (r.invoice) invoiceIds.add(String(r.invoice._id || r.invoice));
      });
    }
  });

  // Query Invoices for all involved students / customers / linked registrations
  const invoiceQuery = [];
  if (studentIds.size > 0) {
    const sIdList = Array.from(studentIds);
    invoiceQuery.push({ student: { $in: sIdList } });
    invoiceQuery.push({ customer: { $in: sIdList } });
  }
  if (invoiceIds.size > 0) {
    invoiceQuery.push({ _id: { $in: Array.from(invoiceIds) } });
  }

  let invoices = [];
  if (invoiceQuery.length > 0) {
    invoices = await Invoice.find({ $or: invoiceQuery })
      .select('invoiceNumber student customer booking program totalAmount amountPaid balanceDue status dueDate createdAt')
      .lean();
  }

  // Map invoices by ID and by student
  const invoiceById = new Map();
  const invoicesByStudent = new Map();
  invoices.forEach((inv) => {
    invoiceById.set(String(inv._id), inv);
    if (inv.student) {
      const sKey = String(inv.student);
      if (!invoicesByStudent.has(sKey)) invoicesByStudent.set(sKey, []);
      invoicesByStudent.get(sKey).push(inv);
    }
    if (inv.customer) {
      const cKey = String(inv.customer);
      if (!invoicesByStudent.has(cKey)) invoicesByStudent.set(cKey, []);
      if (!invoicesByStudent.get(cKey).some((i) => String(i._id) === String(inv._id))) {
        invoicesByStudent.get(cKey).push(inv);
      }
    }
  });

  // 3. Process each event
  const enriched = await Promise.all(
    events.map(async (eventObj) => {
      const ev = eventObj.toObject ? eventObj.toObject() : { ...eventObj };

      // Resolve Program
      let matchedProgram = null;
      if (ev.program) {
        matchedProgram =
          typeof ev.program === 'object' && ev.program._id
            ? programMapById.get(String(ev.program._id)) || ev.program
            : programMapById.get(String(ev.program));
      }

      if (!matchedProgram && ev.title) {
        const cleanTitle = String(ev.title).toLowerCase().trim();
        matchedProgram = programMapByTitle.get(cleanTitle);
        if (!matchedProgram) {
          matchedProgram = allPrograms.find((p) => {
            const pTitle = (p.title || '').toLowerCase().trim();
            if (!pTitle) return false;
            const pBase = pTitle.replace(/\s*program\s*/gi, '').trim();
            const evBase = cleanTitle.replace(/\s*(day\s*\d+|session\s*\d+|\(.*\))\s*/gi, '').trim();
            return cleanTitle.includes(pTitle) || (pBase && cleanTitle.includes(pBase)) || (evBase && pTitle.includes(evBase));
          });
        }
      }

      const programCategory = matchedProgram?.category || 'Fishing Essentials';
      const resolvedColor = (ev.calendarColor || matchedProgram?.calendarColor || '').toLowerCase().trim();
      const baseColor = resolvedColor || getCategoryColor(programCategory, matchedProgram?.calendarColor);
      const calendarColor = baseColor || 'blue';

      ev.calendarColor = calendarColor;
      if (matchedProgram && !ev.program) {
        ev.program = matchedProgram._id;
      }

      ev.programDetails = {
        _id: matchedProgram?._id || null,
        title: matchedProgram?.title || ev.title || 'Academy Program',
        code: matchedProgram?.code || 'PROG',
        category: programCategory,
        level: matchedProgram?.level || 'All Levels',
        calendarColor,
        price: matchedProgram?.price || 0,
        durationWeeks: matchedProgram?.durationWeeks || 4,
        sessionsCount: matchedProgram?.sessionsCount || 8,
      };

      // Calculate duration in hours
      let durationMinutes = 120; // default 2 hours
      if (ev.startTime && ev.endTime) {
        const [sh, sm] = ev.startTime.split(':').map(Number);
        const [eh, em] = ev.endTime.split(':').map(Number);
        if (!isNaN(sh) && !isNaN(eh)) {
          durationMinutes = eh * 60 + (em || 0) - (sh * 60 + (sm || 0));
          if (durationMinutes <= 0) durationMinutes = 120;
        }
      }
      const durationHours = Math.round((durationMinutes / 60) * 10) / 10;
      ev.duration = `${durationHours}h`;

      // Process Registrations & Automated Invoice / Payment Status
      const regs = Array.isArray(ev.registrations) ? ev.registrations : [];
      let paidCount = 0;
      let partiallyPaidCount = 0;
      let overdueCount = 0;
      let invoicedCount = 0;
      let pendingCount = 0;
      let totalCollected = 0;
      let totalOutstanding = 0;

      const enrichedRegistrations = await Promise.all(
        regs.map(async (reg) => {
          const regObj = { ...reg };
          const sId = reg.student?._id ? String(reg.student._id) : reg.student ? String(reg.student) : null;
          let regInvoice = null;

          if (reg.invoice) {
            const invId = String(reg.invoice._id || reg.invoice);
            regInvoice = invoiceById.get(invId) || (typeof reg.invoice === 'object' && reg.invoice._id ? reg.invoice : null);
          }

          if (!regInvoice && sId && invoicesByStudent.has(sId)) {
            const candidateInvoices = invoicesByStudent.get(sId);
            // Find exact invoice for this program or recent invoice
            if (matchedProgram) {
              regInvoice = candidateInvoices.find((inv) => String(inv.program) === String(matchedProgram._id));
            }
            if (!regInvoice && candidateInvoices.length > 0) {
              regInvoice = candidateInvoices[0];
            }
          }

          // Auto-generate missing program invoice for enrolled student on a priced program
          if (!regInvoice && reg.kind === 'enrolled' && sId && matchedProgram && Number(matchedProgram.price) > 0) {
            try {
              regInvoice = await ensureRegistrationInvoice({
                eventId: ev,
                registration: regObj,
                studentId: sId,
                program: matchedProgram,
                branchId: ev.branch,
                actorId: ev.createdBy,
              });
              if (regInvoice) {
                invoiceById.set(String(regInvoice._id), regInvoice);
                const sKey = String(sId);
                if (!invoicesByStudent.has(sKey)) invoicesByStudent.set(sKey, []);
                invoicesByStudent.get(sKey).push(regInvoice);

                if (reg._id && !ev.isScheduleModel) {
                  CalendarEvent.updateOne(
                    { _id: ev._id, 'registrations._id': reg._id },
                    {
                      $set: {
                        'registrations.$.invoice': regInvoice._id,
                        'registrations.$.paymentStatus': regInvoice.status === 'Paid' ? 'Paid' : 'Invoiced',
                      },
                    }
                  ).exec().catch(() => {});
                }
              }
            } catch (e) {
              console.error('[enrichEventsWithFinancials] Error creating missing invoice:', e.message);
            }
          }

          // Automated Payment Calculation
          let autoPaymentStatus = 'Pending';
          const now = new Date();

          if (regInvoice) {
            regObj.invoice = {
              _id: regInvoice._id,
              invoiceNumber: regInvoice.invoiceNumber,
              totalAmount: regInvoice.totalAmount,
              amountPaid: regInvoice.amountPaid,
              balanceDue: regInvoice.balanceDue,
              status: regInvoice.status,
              dueDate: regInvoice.dueDate,
            };
            totalCollected += regInvoice.amountPaid || 0;
            totalOutstanding += regInvoice.balanceDue || 0;

            if (regInvoice.status === 'Refunded') {
              autoPaymentStatus = 'Refunded';
            } else if (regInvoice.status === 'Partially Refunded') {
              autoPaymentStatus = 'Partially Refunded';
            } else if (regInvoice.status === 'Paid' || regInvoice.balanceDue <= 0) {
              autoPaymentStatus = 'Paid';
            } else if (regInvoice.status === 'Partially Paid' || (regInvoice.amountPaid > 0 && regInvoice.balanceDue > 0)) {
              autoPaymentStatus = 'Partially Paid';
            } else if (regInvoice.status === 'Overdue' || (regInvoice.dueDate && new Date(regInvoice.dueDate) < now && regInvoice.balanceDue > 0)) {
              autoPaymentStatus = 'Overdue';
            } else if (regInvoice.status === 'Cancelled') {
              autoPaymentStatus = 'Cancelled';
            } else {
              autoPaymentStatus = 'Invoiced';
            }
          } else if (reg.paymentStatus === 'Paid') {
            autoPaymentStatus = 'Paid';
          } else {
            autoPaymentStatus = 'Pending';
          }

          regObj.autoPaymentStatus = autoPaymentStatus;

          if (autoPaymentStatus === 'Paid') paidCount++;
          else if (autoPaymentStatus === 'Partially Paid') partiallyPaidCount++;
          else if (autoPaymentStatus === 'Overdue') overdueCount++;
          else if (autoPaymentStatus === 'Invoiced') invoicedCount++;
          else pendingCount++;

          return regObj;
        })
      );

      ev.registrations = enrichedRegistrations;
      const totalRegs = enrichedRegistrations.length;

      // Determine overall session financial status
      let aggregateStatus = 'PENDING';
      let statusLabel = 'PENDING';

      if (totalRegs === 0) {
        aggregateStatus = 'SCHEDULED';
        statusLabel = 'NO STUDENTS';
      } else if (overdueCount > 0) {
        aggregateStatus = 'OVERDUE';
        statusLabel = overdueCount === totalRegs ? 'OVERDUE' : `${overdueCount}/${totalRegs} OVERDUE`;
      } else if (paidCount === totalRegs && totalRegs > 0) {
        aggregateStatus = 'PAID';
        statusLabel = totalRegs > 1 ? `PAID (${totalRegs}/${totalRegs})` : 'PAID';
      } else if (partiallyPaidCount > 0 || (paidCount > 0 && paidCount < totalRegs)) {
        aggregateStatus = 'PARTIALLY PAID';
        statusLabel = `${paidCount}/${totalRegs} PAID`;
      } else if (invoicedCount > 0) {
        aggregateStatus = 'INVOICED';
        statusLabel = 'INVOICED';
      } else {
        aggregateStatus = 'PENDING';
        statusLabel = 'PENDING';
      }

      ev.financialSummary = {
        aggregateStatus,
        statusLabel,
        totalRegistrations: totalRegs,
        paidCount,
        partiallyPaidCount,
        overdueCount,
        invoicedCount,
        pendingCount,
        totalCollected,
        totalOutstanding,
      };

      return ev;
    })
  );

  return enriched;
};

/**
 * GET /api/v1/calendar?start=YYYY-MM-DD&end=YYYY-MM-DD&teacher=&subject=&location=&type=&eventType=&publishedStatus=&capacity=
 * Powers the calendar view (month/week/day/list).
 */
exports.getCalendarEvents = catchAsync(async (req, res, next) => {
  const { start, end, teacher, staff, type, eventType, status, publishedStatus, location, subject, capacity } = req.query;

  const filter = {};

  if (start || end) {
    filter.date = {};
    if (start) filter.date.$gte = toDayStart(start);
    if (end) filter.date.$lte = toDayEnd(end);
  }

  const userId = req.user?._id || req.user?.id;
  const roleSlug = req.user?.role?.slug || (typeof req.user?.role === 'string' ? req.user.role : '');
  const isCoach = roleSlug === 'coach' || roleSlug === 'instructor' || roleSlug === 'head-coach';

  const staffQuery = isCoach ? String(userId) : (teacher || staff);
  if (staffQuery) {
    const teacherIds = String(staffQuery).split(',').map((s) => s.trim()).filter(Boolean);
    if (teacherIds.length) {
      filter.$or = [
        { teacher: teacherIds.length > 1 ? { $in: teacherIds } : teacherIds[0] },
        { teachers: teacherIds.length > 1 ? { $in: teacherIds } : teacherIds[0] },
      ];
    }
  }

  if (location) {
    const locations = String(location).split(',').map((s) => s.trim()).filter(Boolean);
    if (locations.length) filter.location = locations.length > 1 ? { $in: locations } : locations[0];
  }

  if (subject) {
    const subjects = String(subject).split(',').map((s) => s.trim()).filter(Boolean);
    if (subjects.length) filter.subject = subjects.length > 1 ? { $in: subjects } : subjects[0];
  }

  if (type) filter.type = type;
  if (eventType) filter.eventType = eventType;
  if (status) filter.status = status;
  if (publishedStatus) filter.publishedStatus = publishedStatus;

  if (capacity) {
    if (capacity === 'limited') filter.seatType = 'limited';
    else if (capacity === 'unlimited') filter.seatType = 'unlimited';
  }

  const rawEvents = await CalendarEvent.find(filter)
    .populate(POPULATE_FIELDS)
    .sort({ date: 1, startTime: 1 });

  // Also query active Schedule sessions in date range to ensure full calendar coverage
  const scheduleFilter = {};
  if (start || end) {
    scheduleFilter.startTime = {};
    if (start) scheduleFilter.startTime.$gte = toDayStart(start);
    if (end) scheduleFilter.startTime.$lte = toDayEnd(end);
  }
  if (isCoach) {
    scheduleFilter.$or = [
      { instructor: userId },
      { captain: userId },
      { assistantCoach: userId },
      { supportStaff: userId },
    ];
  } else if (staffQuery) {
    const teacherIds = String(staffQuery).split(',').map((s) => s.trim()).filter(Boolean);
    if (teacherIds.length) {
      scheduleFilter.$or = [
        { instructor: teacherIds.length > 1 ? { $in: teacherIds } : teacherIds[0] },
        { assistantCoach: teacherIds.length > 1 ? { $in: teacherIds } : teacherIds[0] },
        { supportStaff: teacherIds.length > 1 ? { $in: teacherIds } : teacherIds[0] },
      ];
    }
  }

  const rawSchedules = await Schedule.find(scheduleFilter)
    .populate('program branch instructor student participants booking')
    .sort({ startTime: 1 })
    .lean();

  // Deduplicate schedules that are already represented as CalendarEvents
  const existingEventIds = new Set(rawEvents.map((e) => String(e._id)));
  const standaloneSchedules = rawSchedules.filter(
    (sch) => !sch.calendarEvent || !existingEventIds.has(String(sch.calendarEvent))
  );

  const convertedSchedules = standaloneSchedules.map((sch) => {
    const sDate = new Date(sch.startTime);
    const eDate = sch.endTime ? new Date(sch.endTime) : new Date(sDate.getTime() + 2 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const startStr = `${pad(sDate.getHours())}:${pad(sDate.getMinutes())}`;
    const endStr = `${pad(eDate.getHours())}:${pad(eDate.getMinutes())}`;

    const initialRegs = [];
    if (sch.student) {
      initialRegs.push({
        _id: sch.student._id || sch.student,
        kind: 'enrolled',
        student: sch.student,
        attendance: sch.attendance?.toLowerCase() || 'pending',
        paymentStatus: 'No Invoice',
      });
    }
    if (Array.isArray(sch.participants)) {
      sch.participants.forEach((p) => {
        initialRegs.push({
          _id: p._id || p,
          kind: 'enrolled',
          student: p,
          attendance: 'pending',
          paymentStatus: 'No Invoice',
        });
      });
    }

    return {
      _id: sch._id,
      type: sch.sessionType ? sch.sessionType.toLowerCase() : 'class',
      eventType: 'one-time',
      subject: sch.program?.category || sch.program?.title || 'Fishing Essentials',
      title: sch.title,
      program: sch.program,
      branch: sch.branch,
      date: sDate,
      startTime: startStr,
      endTime: endStr,
      teacher: sch.instructor || null,
      teachers: sch.instructor ? [sch.instructor] : [],
      location: sch.location || sch.branch?.name || '',
      seatType: 'limited',
      capacity: sch.maxCapacity || 10,
      status: sch.status === 'Completed' ? 'completed' : sch.status === 'Cancelled' ? 'cancelled' : 'scheduled',
      registrations: initialRegs,
      isScheduleModel: true,
    };
  });

  const combinedRaw = [...rawEvents, ...convertedSchedules];

  // Enrich with Program colors and automated Financial calculations
  const events = await enrichEventsWithFinancials(combinedRaw);

  return sendResponse(res, 200, 'Calendar events fetched successfully.', events);
});

/**
 * GET /api/v1/calendar/teachers
 */
exports.getTeacherOptions = catchAsync(async (req, res) => {
  const teachers = await User.find({ status: 'active' })
    .populate('role', 'name slug')
    .select('fullName email role branch')
    .sort({ fullName: 1 });

  return sendResponse(res, 200, 'Teacher options fetched successfully.', teachers);
});

/**
 * GET /api/v1/calendar/locations
 */
exports.getLocationOptions = catchAsync(async (req, res) => {
  const Branch = require('../models/Branch');
  const activeBranches = await Branch.find({ isActive: true }).select('name').sort({ name: 1 });
  const locations = activeBranches.map((b) => b.name);

  return sendResponse(res, 200, 'Location options fetched successfully.', locations);
});

/**
 * GET /api/v1/calendar/subjects
 */

/**
 * GET /api/v1/calendar/:id
 */
exports.getCalendarEvent = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  let event = await CalendarEvent.findById(id).populate(POPULATE_FIELDS);

  if (!event) {
    const sch = await Schedule.findById(id)
      .populate('program branch instructor student participants booking')
      .lean();
    if (!sch) return next(new AppError('Calendar event not found.', 404));

    const sDate = new Date(sch.startTime);
    const eDate = sch.endTime ? new Date(sch.endTime) : new Date(sDate.getTime() + 2 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const startStr = `${pad(sDate.getHours())}:${pad(sDate.getMinutes())}`;
    const endStr = `${pad(eDate.getHours())}:${pad(eDate.getMinutes())}`;

    const initialRegs = [];
    if (sch.student) {
      initialRegs.push({
        _id: sch.student._id || sch.student,
        kind: 'enrolled',
        student: sch.student,
        attendance: sch.attendance?.toLowerCase() || 'pending',
        paymentStatus: 'No Invoice',
      });
    }
    if (Array.isArray(sch.participants)) {
      sch.participants.forEach((p) => {
        initialRegs.push({
          _id: p._id || p,
          kind: 'enrolled',
          student: p,
          attendance: 'pending',
          paymentStatus: 'No Invoice',
        });
      });
    }

    event = {
      _id: sch._id,
      type: sch.sessionType ? sch.sessionType.toLowerCase() : 'class',
      eventType: 'one-time',
      subject: sch.program?.category || sch.program?.title || 'Fishing Essentials',
      title: sch.title,
      program: sch.program,
      branch: sch.branch,
      date: sDate,
      startTime: startStr,
      endTime: endStr,
      teacher: sch.instructor || null,
      teachers: sch.instructor ? [sch.instructor] : [],
      location: sch.location || sch.branch?.name || '',
      seatType: 'limited',
      capacity: sch.maxCapacity || 10,
      status: sch.status === 'Completed' ? 'completed' : sch.status === 'Cancelled' ? 'cancelled' : 'scheduled',
      registrations: initialRegs,
      isScheduleModel: true,
    };
  }

  const [enriched] = await enrichEventsWithFinancials([event]);
  return sendResponse(res, 200, 'Calendar event fetched successfully.', enriched || event);
});

/**
 * POST /api/v1/calendar
 */
exports.createCalendarEvent = catchAsync(async (req, res, next) => {
  const {
    type = 'class',
    eventType = 'one-time',
    subject = '',
    durationMinutes,
    title,
    program,
    branch,
    classDescription = '',
    internalNotes = '',
    date,
    startTime,
    endTime,
    lead,
    student,
    teacher,
    teachers = [],
    isOnline = false,
    location = '',
    seatType = 'unlimited',
    capacity = null,
    publishedStatus = 'published',
    notes = '',
    calendarColor = '',
    venue = 'Classroom',
    boat = null,
    vessel = null,
    transportationRequired = false,
    transportation = false,
  } = req.body;

  if (!date) return next(new AppError('Date is required.', 400));
  if (!startTime) return next(new AppError('Start time is required.', 400));

  let validatedBranchId = null;
  let branchName = '';
  if (branch) {
    const Branch = require('../models/Branch');
    const branchDoc = await Branch.findById(branch);
    if (!branchDoc || !branchDoc.isActive) {
      return next(new AppError('Invalid or inactive branch selected.', 400));
    }
    validatedBranchId = branchDoc._id;
    branchName = branchDoc.name;
  }

  const normalizedVenue = String(venue || 'Classroom').toLowerCase() === 'boat' ? 'Boat' : 'Classroom';
  let selectedBoatId = null;

  if (normalizedVenue === 'Boat') {
    selectedBoatId = boat || vessel || req.body.boat || req.body.vessel || null;
    if (!selectedBoatId) {
      return next(new AppError('Please select a Boat for this boat session.', 400));
    }
    const boatDoc = await Vessel.findById(selectedBoatId);
    if (!boatDoc) {
      return next(new AppError('Selected boat not found.', 404));
    }
    if (['Maintenance', 'Out of Service', 'Unavailable'].includes(boatDoc.operationalStatus)) {
      return next(new AppError(`Boat "${boatDoc.name}" is currently ${boatDoc.operationalStatus} and cannot be assigned.`, 400));
    }
  }

  let programDoc = null;
  if (program) {
    programDoc = await Program.findById(program);
    if (programDoc && programDoc.status === 'inactive') {
      return next(new AppError('This program is archived and cannot be used for new events.', 400));
    }
  }

  // Determine duration and end time
  const defaultDuration = programDoc ? (programDoc.durationHours || 0) * 60 + (programDoc.durationMinutes || 0) : 60;
  let finalDuration = durationMinutes ? Number(durationMinutes) : (defaultDuration || 60);
  let finalEndTime = endTime;

  if (!finalEndTime && startTime && finalDuration) {
    finalEndTime = addMinutesToTime(startTime, finalDuration);
  } else if (startTime && finalEndTime && !durationMinutes) {
    finalDuration = calculateMinutesDiff(startTime, finalEndTime);
  }

  let autoTitle = title;
  let leadDoc = null;
  let studentDoc = null;

  if (lead) {
    leadDoc = await Lead.findById(lead);
    if (!autoTitle && leadDoc) autoTitle = `Demo class — ${leadDoc.fullName}`;
  }
  if (student) {
    studentDoc = await Customer.findById(student);
    if (!autoTitle && studentDoc) autoTitle = `Class — ${studentDoc.fullName}`;
  }

  if (!autoTitle) {
    autoTitle = programDoc ? `${programDoc.title} Session` : 'New Event';
  }

  const assignedTeachers = Array.isArray(teachers) ? teachers.filter(Boolean) : [];
  const primaryTeacher = teacher || assignedTeachers[0] || null;
  if (primaryTeacher && !assignedTeachers.includes(primaryTeacher)) {
    assignedTeachers.unshift(primaryTeacher);
  }

  let teacherDoc = null;
  if (primaryTeacher) {
    teacherDoc = await User.findById(primaryTeacher);
  }

  const initialRegistrations = [];
  if (lead) initialRegistrations.push({ kind: 'trial', lead, student: null });
  else if (student) initialRegistrations.push({ kind: 'enrolled', lead: null, student });

  if (normalizedVenue === 'Boat' && selectedBoatId) {
    const eventDate = parseUtcDate(date);
    const eventStart = startTime;
    const eventEnd = finalEndTime || (startTime && finalDuration ? addMinutesToTime(startTime, finalDuration) : '');

    if (eventDate && eventStart && eventEnd) {
      const overlap = await CalendarEvent.findOne({
        date: eventDate,
        status: { $ne: 'cancelled' },
        venue: 'Boat',
        $or: [{ boat: selectedBoatId }, { vessel: selectedBoatId }],
        startTime: { $lt: eventEnd },
        endTime: { $gt: eventStart },
      });

      if (overlap) {
        const boatDoc = await Vessel.findById(selectedBoatId);
        return next(new AppError(`Boat "${boatDoc?.name || 'Selected Boat'}" is already assigned to overlapping event "${overlap.title}" (${overlap.startTime} - ${overlap.endTime}).`, 400));
      }
    }
  }

  const isTrans = Boolean(transportationRequired || transportation || req.body.transportationRequired || req.body.transportation);
  const resolvedEventColor = calendarColor || programDoc?.calendarColor || '';

  const event = await CalendarEvent.create({
    type,
    eventType,
    durationMinutes: finalDuration,
    title: autoTitle,
    program: program || null,
    calendarColor: resolvedEventColor,
    branch: validatedBranchId,
    venue: normalizedVenue,
    boat: normalizedVenue === 'Boat' ? selectedBoatId : null,
    vessel: normalizedVenue === 'Boat' ? selectedBoatId : null,
    transportationRequired: isTrans,
    transportation: isTrans,
    classDescription,
    internalNotes,
    date: parseUtcDate(date),
    startTime,
    endTime: finalEndTime || '',
    lead: lead || null,
    student: student || null,
    teacher: primaryTeacher,
    teachers: assignedTeachers,
    isOnline: Boolean(isOnline),
    location: isOnline ? '' : location || branchName || teacherDoc?.branch || '',
    seatType,
    capacity: seatType === 'limited' ? Number(capacity) || 10 : null,
    publishedStatus,
    notes: notes || internalNotes || '',
    registrations: initialRegistrations,
    createdBy: req.user._id,
  });

  await event.populate(POPULATE_FIELDS);
  await syncCalendarEventToSchedule(event);
  const [enriched] = await enrichEventsWithFinancials([event]);

  return sendResponse(res, 201, 'Added to the calendar.', enriched || event);
});

/**
 * PATCH /api/v1/calendar/:id
 */
exports.updateCalendarEvent = catchAsync(async (req, res, next) => {
  const disallowed = ['createdBy', 'registrations'];
  disallowed.forEach((field) => delete req.body[field]);

  if (req.body.date) {
    req.body.date = parseUtcDate(req.body.date);
  }

  if (req.body.startTime && req.body.durationMinutes && !req.body.endTime) {
    req.body.endTime = addMinutesToTime(req.body.startTime, Number(req.body.durationMinutes));
  } else if (req.body.startTime && req.body.endTime && !req.body.durationMinutes) {
    req.body.durationMinutes = calculateMinutesDiff(req.body.startTime, req.body.endTime);
  }

  if (req.body.teachers && Array.isArray(req.body.teachers)) {
    req.body.teacher = req.body.teachers[0] || req.body.teacher || null;
  } else if (req.body.teacher) {
    req.body.teachers = [req.body.teacher];
  }

  if (req.body.isOnline) {
    req.body.location = '';
  }

  if (req.body.seatType === 'unlimited') {
    req.body.capacity = null;
  }

  if (req.body.internalNotes) {
    req.body.notes = req.body.internalNotes;
  }

  const existingEvent = await CalendarEvent.findById(req.params.id);
  if (!existingEvent) {
    const existingSchedule = await Schedule.findById(req.params.id);
    if (!existingSchedule) return next(new AppError('Calendar event not found.', 404));

    const scheduleStatusMap = {
      scheduled: 'Scheduled',
      completed: 'Completed',
      cancelled: 'Cancelled',
      no_show: 'No Show',
    };

    const updateFields = {};
    if (req.body.title) updateFields.title = req.body.title;
    if (req.body.capacity) updateFields.maxCapacity = Number(req.body.capacity);
    if (req.body.teacher) updateFields.instructor = req.body.teacher;
    if (req.body.teachers && req.body.teachers.length > 0) {
      updateFields.instructor = req.body.teachers[0];
      if (req.body.teachers.length > 1) updateFields.assistantCoach = req.body.teachers[1];
      if (req.body.teachers.length > 2) updateFields.supportStaff = req.body.teachers.slice(2);
    }
    if (req.body.program) updateFields.program = req.body.program;
    if (req.body.branch) updateFields.branch = req.body.branch;
    if (req.body.location) updateFields.location = req.body.location;
    if (req.body.notes || req.body.internalNotes) updateFields.notes = req.body.notes || req.body.internalNotes;
    if (req.body.status) {
      updateFields.status = scheduleStatusMap[req.body.status] || 'Scheduled';
    }
    if (req.body.boat || req.body.vessel) updateFields.vessel = req.body.boat || req.body.vessel;

    if (req.body.date || req.body.startTime || req.body.endTime) {
      const baseDate = req.body.date ? parseUtcDate(req.body.date) : existingSchedule.startTime;
      const sTime = req.body.startTime || '09:00';
      const eTime = req.body.endTime || '10:00';
      updateFields.startTime = combineDateAndTime(baseDate, sTime);
      updateFields.endTime = combineDateAndTime(baseDate, eTime);
    }

    const updatedSch = await Schedule.findByIdAndUpdate(req.params.id, updateFields, { new: true })
      .populate('program branch instructor student participants booking');

    if (existingSchedule.calendarEvent) {
      await CalendarEvent.findByIdAndUpdate(existingSchedule.calendarEvent, req.body);
    }

    return sendResponse(res, 200, 'Calendar event updated.', updatedSch);
  }

  if (req.body.venue !== undefined) {
    const normVenue = String(req.body.venue).toLowerCase() === 'boat' ? 'Boat' : 'Classroom';
    req.body.venue = normVenue;

    if (normVenue === 'Boat') {
      const bId = req.body.boat || req.body.vessel || existingEvent.boat || existingEvent.vessel;
      if (!bId) {
        return next(new AppError('Please select a Boat for this boat session.', 400));
      }
      const boatDoc = await Vessel.findById(bId);
      if (!boatDoc) {
        return next(new AppError('Selected boat not found.', 404));
      }
      if (['Maintenance', 'Out of Service', 'Unavailable'].includes(boatDoc.operationalStatus)) {
        return next(new AppError(`Boat "${boatDoc.name}" is currently ${boatDoc.operationalStatus} and cannot be assigned.`, 400));
      }

      const eventDate = req.body.date ? parseUtcDate(req.body.date) : existingEvent.date;
      const eventStart = req.body.startTime || existingEvent.startTime;
      const eventEnd = req.body.endTime || existingEvent.endTime;

      if (eventDate && eventStart && eventEnd) {
        const overlap = await CalendarEvent.findOne({
          _id: { $ne: req.params.id },
          date: eventDate,
          status: { $ne: 'cancelled' },
          venue: 'Boat',
          $or: [{ boat: bId }, { vessel: bId }],
          startTime: { $lt: eventEnd },
          endTime: { $gt: eventStart },
        });

        if (overlap) {
          return next(new AppError(`Boat "${boatDoc.name}" is already assigned to overlapping event "${overlap.title}" (${overlap.startTime} - ${overlap.endTime}).`, 400));
        }
      }
      req.body.boat = bId;
      req.body.vessel = bId;
    } else {
      req.body.boat = null;
      req.body.vessel = null;
    }
  }

  if (req.body.transportationRequired !== undefined || req.body.transportation !== undefined) {
    const transVal = Boolean(req.body.transportationRequired || req.body.transportation);
    req.body.transportationRequired = transVal;
    req.body.transportation = transVal;
  }

  if (req.body.program && String(req.body.program) !== String(existingEvent.program)) {
    const programDoc = await Program.findById(req.body.program);
    if (programDoc && programDoc.status === 'inactive') {
      return next(new AppError('This program is archived and cannot be used for events.', 400));
    }
    if (!req.body.calendarColor && programDoc?.calendarColor) {
      req.body.calendarColor = programDoc.calendarColor;
    }
  }

  if (req.body.branch !== undefined) {
    if (req.body.branch) {
      const Branch = require('../models/Branch');
      const branchDoc = await Branch.findById(req.body.branch);
      if (!branchDoc || !branchDoc.isActive) {
        return next(new AppError('Invalid or inactive branch selected.', 400));
      }
      req.body.branch = branchDoc._id;
      if (!req.body.location) req.body.location = branchDoc.name;
    } else {
      req.body.branch = null;
    }
  }

  const event = await CalendarEvent.findByIdAndUpdate(req.params.id, req.body, {
    new: true,
    runValidators: true,
  }).populate(POPULATE_FIELDS);

  if (!event) return next(new AppError('Calendar event not found.', 404));

  await syncCalendarEventToSchedule(event);
  const [enriched] = await enrichEventsWithFinancials([event]);
  return sendResponse(res, 200, 'Calendar event updated.', enriched || event);
});

/**
 * PATCH /api/v1/calendar/:id/status
 */
exports.updateCalendarEventStatus = catchAsync(async (req, res, next) => {
  const { status } = req.body;
  if (!['scheduled', 'completed', 'cancelled', 'no_show'].includes(status)) {
    return next(new AppError('Invalid status.', 400));
  }

  let event = await CalendarEvent.findByIdAndUpdate(req.params.id, { status }, { new: true }).populate(
    POPULATE_FIELDS
  );

  if (event) {
    await syncCalendarEventToSchedule(event);
    return sendResponse(res, 200, 'Calendar event status updated.', event);
  }

  const scheduleStatusMap = {
    scheduled: 'Scheduled',
    completed: 'Completed',
    cancelled: 'Cancelled',
    no_show: 'No Show',
  };

  const schedule = await Schedule.findByIdAndUpdate(
    req.params.id,
    { status: scheduleStatusMap[status] || 'Scheduled' },
    { new: true }
  ).populate('program branch instructor student participants booking');

  if (schedule) {
    if (schedule.calendarEvent) {
      await CalendarEvent.findByIdAndUpdate(schedule.calendarEvent, { status });
    }
    return sendResponse(res, 200, 'Calendar event status updated.', schedule);
  }

  return next(new AppError('Calendar event not found.', 404));
});

/**
 * DELETE /api/v1/calendar/:id
 */
exports.deleteCalendarEvent = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  // 1. Try finding and deleting from CalendarEvent
  const event = await CalendarEvent.findByIdAndDelete(id);
  if (event) {
    await removeCalendarEventSchedule(id);
    return sendResponse(res, 200, 'Calendar event removed.');
  }

  // 2. Try finding and deleting from Schedule
  const schedule = await Schedule.findByIdAndDelete(id);
  if (schedule) {
    if (schedule.calendarEvent) {
      await CalendarEvent.findByIdAndDelete(schedule.calendarEvent);
    }
    return sendResponse(res, 200, 'Calendar event removed.');
  }

  // 3. Check if any Schedule references this id as calendarEvent
  const schByCal = await Schedule.findOneAndDelete({ calendarEvent: id });
  if (schByCal) {
    return sendResponse(res, 200, 'Calendar event removed.');
  }

  return next(new AppError('Calendar event not found.', 404));
});

/**
 * POST /api/v1/calendar/:id/registrations
 */
exports.addRegistration = catchAsync(async (req, res, next) => {
  const { kind, studentId, leadId } = req.body;

  if (!['enrolled', 'trial', 'waitlist'].includes(kind)) {
    return next(new AppError('kind must be "enrolled", "trial" or "waitlist".', 400));
  }
  if (!studentId && !leadId) return next(new AppError('Select a student or a lead to add.', 400));
  if (studentId && leadId) return next(new AppError('Select only one of student or lead.', 400));

  let event = await CalendarEvent.findById(req.params.id);
  if (!event) {
    const sch = await Schedule.findById(req.params.id);
    if (!sch) return next(new AppError('Calendar event not found.', 404));

    if (studentId) {
      if (!Array.isArray(sch.participants)) sch.participants = [];
      const alreadyOn =
        (sch.student && String(sch.student) === String(studentId)) ||
        sch.participants.some((p) => String(p) === String(studentId));
      if (alreadyOn) return next(new AppError('This person is already on this event.', 400));
      sch.participants.push(studentId);
      if (!sch.student) sch.student = studentId;
      await sch.save();
    }
    return sendResponse(res, 201, 'Added to the event.', sch);
  }

  if (event.seatType === 'limited' && event.capacity && event.registrations.length >= event.capacity) {
    return next(new AppError(`Event capacity reached (${event.capacity} seats max).`, 400));
  }

  if (studentId) {
    const studentDoc = await Customer.findById(studentId);
    if (!studentDoc) return next(new AppError('Student not found.', 404));
  }
  if (leadId) {
    const leadDoc = await Lead.findById(leadId);
    if (!leadDoc) return next(new AppError('Lead not found.', 404));
  }

  const alreadyOn = event.registrations.some(
    (r) =>
      (studentId && r.student && String(r.student) === String(studentId)) ||
      (leadId && r.lead && String(r.lead) === String(leadId))
  );
  if (alreadyOn) return next(new AppError('This person is already on this event.', 400));

  // Resolve Program for invoice generation
  let programDoc = null;
  if (event.program) {
    programDoc = await Program.findById(event.program);
  }
  if (!programDoc && event.title) {
    const cleanTitle = String(event.title).toLowerCase().trim();
    const allPrograms = await Program.find().lean();
    programDoc = allPrograms.find((p) => {
      const pTitle = (p.title || '').toLowerCase().trim();
      if (!pTitle) return false;
      const pBase = pTitle.replace(/\s*program\s*/gi, '').trim();
      const evBase = cleanTitle.replace(/\s*(day\s*\d+|session\s*\d+|\(.*\))\s*/gi, '').trim();
      return cleanTitle.includes(pTitle) || (pBase && cleanTitle.includes(pBase)) || (evBase && pTitle.includes(evBase));
    });
    if (programDoc) {
      event.program = programDoc._id;
    }
  }

  const newReg = {
    kind,
    student: studentId || null,
    lead: leadId || null,
    attendance: 'pending',
    paymentStatus: 'No Invoice',
    invoice: null,
  };

  if (kind === 'enrolled' && studentId && programDoc && Number(programDoc.price) > 0) {
    try {
      const genInvoice = await ensureRegistrationInvoice({
        eventId: event,
        registration: newReg,
        studentId,
        program: programDoc,
        branchId: event.branch,
        actorId: req.user?._id || req.user?.id,
      });
      if (genInvoice) {
        newReg.invoice = genInvoice._id;
        newReg.paymentStatus = genInvoice.status === 'Paid' ? 'Paid' : 'Invoiced';
      }
    } catch (invErr) {
      console.error('[addRegistration] Failed to auto-generate invoice:', invErr.message);
    }
  }

  event.registrations.push(newReg);
  await event.save();
  await event.populate(POPULATE_FIELDS);
  await syncCalendarEventToSchedule(event);

  const [enriched] = await enrichEventsWithFinancials([event]);
  return sendResponse(res, 201, 'Added to the event.', enriched || event);
});

/**
 * DELETE /api/v1/calendar/:id/registrations/:regId
 */
exports.removeRegistration = catchAsync(async (req, res, next) => {
  let event = await CalendarEvent.findById(req.params.id);
  if (!event) {
    const sch = await Schedule.findById(req.params.id);
    if (!sch) return next(new AppError('Calendar event not found.', 404));

    if (sch.student && String(sch.student) === String(req.params.regId)) {
      sch.student = null;
    }
    if (Array.isArray(sch.participants)) {
      sch.participants = sch.participants.filter((p) => String(p) !== String(req.params.regId));
    }
    await sch.save();
    return sendResponse(res, 200, 'Removed from the event.', sch);
  }

  const registration = event.registrations.id(req.params.regId);
  if (!registration) return next(new AppError('Registration not found.', 404));

  registration.deleteOne();
  await event.save();
  await event.populate(POPULATE_FIELDS);
  await syncCalendarEventToSchedule(event);

  return sendResponse(res, 200, 'Removed from the event.', event);
});

/**
 * PATCH /api/v1/calendar/:id/registrations/:regId/attendance
 */
exports.updateRegistrationAttendance = catchAsync(async (req, res, next) => {
  const { attendance } = req.body;
  if (!['pending', 'present', 'absent'].includes(attendance)) {
    return next(new AppError('Invalid attendance value.', 400));
  }

  let event = await CalendarEvent.findById(req.params.id);
  if (!event) {
    const sch = await Schedule.findById(req.params.id);
    if (!sch) return next(new AppError('Calendar event not found.', 404));

    const attMap = { pending: 'Pending', present: 'Present', absent: 'Absent' };
    sch.attendance = attMap[attendance] || 'Pending';
    await sch.save();
    return sendResponse(res, 200, 'Attendance updated.', sch);
  }

  const registration = event.registrations.id(req.params.regId);
  if (!registration) return next(new AppError('Registration not found.', 404));

  registration.attendance = attendance;
  await event.save();
  await event.populate(POPULATE_FIELDS);
  await syncCalendarEventToSchedule(event);

  return sendResponse(res, 200, 'Attendance updated.', event);
});

/**
 * PATCH /api/v1/calendar/:id/registrations/:regId/payment-status
 */
exports.updateRegistrationPaymentStatus = catchAsync(async (req, res, next) => {
  const { paymentStatus } = req.body;
  if (!['Paid', 'Invoice Generated', 'No Invoice'].includes(paymentStatus)) {
    return next(new AppError('Invalid payment status value.', 400));
  }

  let event = await CalendarEvent.findById(req.params.id);
  if (!event) {
    const sch = await Schedule.findById(req.params.id);
    if (!sch) return next(new AppError('Calendar event not found.', 404));
    return sendResponse(res, 200, 'Payment status updated.', sch);
  }

  const registration = event.registrations.id(req.params.regId);
  if (!registration) return next(new AppError('Registration not found.', 404));

  registration.paymentStatus = paymentStatus;
  await event.save();
  await event.populate(POPULATE_FIELDS);

  return sendResponse(res, 200, 'Payment status updated.', event);
});

/**
 * POST /api/v1/calendar/quick-student
 * Creates a quick student (Customer) directly from the calendar drawer
 */
exports.quickCreateStudent = catchAsync(async (req, res, next) => {
  const { fullName, phone, email, notes } = req.body;
  if (!fullName) return next(new AppError('Student name is required.', 400));

  const cleanPhone = phone ? phone.trim() : `+1${Date.now().toString().slice(-9)}`;
  
  const student = await Customer.create({
    fullName: fullName.trim(),
    phone: cleanPhone,
    email: email ? email.trim() : '',
    notes: notes || 'Quick added via Calendar',
    status: 'active',
  });

  return sendResponse(res, 201, 'Student created successfully.', student);
});

/**
 * POST /api/v1/calendar/:id/registrations/:regId/invoice
 * Manually generate or re-link program invoice for a student registration
 */
exports.generateRegistrationInvoice = catchAsync(async (req, res, next) => {
  const { id, regId } = req.params;
  const event = await CalendarEvent.findById(id).populate(POPULATE_FIELDS);
  if (!event) return next(new AppError('Calendar event not found.', 404));

  const reg = event.registrations.id(regId);
  if (!reg) return next(new AppError('Registration not found.', 404));
  if (!reg.student) return next(new AppError('Registration has no student associated.', 400));

  let programDoc = event.program;
  if (!programDoc && event.title) {
    const cleanTitle = String(event.title).toLowerCase().trim();
    const allPrograms = await Program.find().lean();
    programDoc = allPrograms.find((p) => {
      const pTitle = (p.title || '').toLowerCase().trim();
      if (!pTitle) return false;
      const pBase = pTitle.replace(/\s*program\s*/gi, '').trim();
      const evBase = cleanTitle.replace(/\s*(day\s*\d+|session\s*\d+|\(.*\))\s*/gi, '').trim();
      return cleanTitle.includes(pTitle) || (pBase && cleanTitle.includes(pBase)) || (evBase && pTitle.includes(evBase));
    });
    if (programDoc) {
      event.program = programDoc._id;
    }
  }

  if (!programDoc) {
    return next(new AppError('No program is associated with this calendar event.', 400));
  }

  const invoice = await ensureRegistrationInvoice({
    eventId: event,
    registration: reg,
    studentId: reg.student._id || reg.student,
    program: programDoc,
    branchId: event.branch,
    actorId: req.user?._id || req.user?.id,
  });

  if (invoice) {
    reg.invoice = invoice._id;
    reg.paymentStatus = invoice.status === 'Paid' ? 'Paid' : 'Invoiced';
    await event.save();
    await event.populate(POPULATE_FIELDS);
  }

  const [enriched] = await enrichEventsWithFinancials([event]);
  return sendResponse(res, 200, 'Invoice generated and linked successfully.', {
    event: enriched || event,
    invoice,
  });
});
