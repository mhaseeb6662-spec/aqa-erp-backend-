const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const PaymentTransaction = require('../models/PaymentTransaction');
const Refund = require('../models/Refund');
const Lead = require('../models/Lead');
const Booking = require('../models/Booking');
const Schedule = require('../models/Schedule');
const Program = require('../models/Program');
const Branch = require('../models/Branch');
const User = require('../models/User');
const Vessel = require('../models/Vessel');
const Equipment = require('../models/Equipment');
const Incident = require('../models/Incident');
const Activity = require('../models/Activity');
const CoachCertification = require('../models/CoachCertification');
const ProgressNote = require('../models/ProgressNote');
const SessionReport = require('../models/SessionReport');
const KpiDefinition = require('../models/KpiDefinition');
const ManagementAlert = require('../models/ManagementAlert');
const Customer = require('../models/Customer');
const StudentProfile = require('../models/StudentProfile');
const ParentProfile = require('../models/ParentProfile');
const sendResponse = require('../utils/apiResponse');
const AppError = require('../utils/appError');
const { PIPELINE_STAGE_CONFIG } = require('../config/crm.constants');

// -------------------------------------------------------------
// Helper: Parse Date Ranges & Comparison Periods
// -------------------------------------------------------------
const parseDateFilters = (query) => {
  const now = new Date();
  let currentStart = null;
  let currentEnd = null;
  let prevStart = null;
  let prevEnd = null;

  const range = query.range || 'all';

  if (range === 'today') {
    currentStart = new Date(now);
    currentStart.setHours(0, 0, 0, 0);
    currentEnd = new Date(now);
    currentEnd.setHours(23, 59, 59, 999);

    prevStart = new Date(now);
    prevStart.setDate(prevStart.getDate() - 1);
    prevStart.setHours(0, 0, 0, 0);
    prevEnd = new Date(now);
    prevEnd.setDate(prevEnd.getDate() - 1);
    prevEnd.setHours(23, 59, 59, 999);
  } else if (range === 'yesterday') {
    currentStart = new Date(now);
    currentStart.setDate(currentStart.getDate() - 1);
    currentStart.setHours(0, 0, 0, 0);
    currentEnd = new Date(now);
    currentEnd.setDate(currentEnd.getDate() - 1);
    currentEnd.setHours(23, 59, 59, 999);

    prevStart = new Date(now);
    prevStart.setDate(prevStart.getDate() - 2);
    prevStart.setHours(0, 0, 0, 0);
    prevEnd = new Date(now);
    prevEnd.setDate(prevEnd.getDate() - 2);
    prevEnd.setHours(23, 59, 59, 999);
  } else if (range === 'this_week') {
    currentStart = new Date(now);
    const day = currentStart.getDay();
    currentStart.setDate(currentStart.getDate() - day);
    currentStart.setHours(0, 0, 0, 0);
    currentEnd = new Date(now);
    currentEnd.setHours(23, 59, 59, 999);

    prevStart = new Date(currentStart);
    prevStart.setDate(prevStart.getDate() - 7);
    prevEnd = new Date(currentStart);
    prevEnd.setMilliseconds(-1);
  } else if (range === 'last_week') {
    const day = now.getDay();
    currentEnd = new Date(now);
    currentEnd.setDate(currentEnd.getDate() - day - 1);
    currentEnd.setHours(23, 59, 59, 999);
    currentStart = new Date(currentEnd);
    currentStart.setDate(currentStart.getDate() - 6);
    currentStart.setHours(0, 0, 0, 0);

    prevStart = new Date(currentStart);
    prevStart.setDate(prevStart.getDate() - 7);
    prevEnd = new Date(currentStart);
    prevEnd.setMilliseconds(-1);
  } else if (range === 'this_month') {
    currentStart = new Date(now.getFullYear(), now.getMonth(), 1);
    currentEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    prevEnd = new Date(now.getFullYear(), now.getMonth() - 1, 0, 23, 59, 59, 999);
  } else if (range === 'last_month') {
    currentStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    currentEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);

    prevStart = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    prevEnd = new Date(now.getFullYear(), now.getMonth() - 1, 0, 23, 59, 59, 999);
  } else if (range === 'this_quarter' || range === 'quarter' || range === '90d') {
    currentStart = new Date(now);
    currentStart.setDate(currentStart.getDate() - 90);
    currentStart.setHours(0, 0, 0, 0);
    currentEnd = new Date(now);
    currentEnd.setHours(23, 59, 59, 999);

    prevStart = new Date(currentStart);
    prevStart.setDate(prevStart.getDate() - 90);
    prevEnd = new Date(currentStart);
    prevEnd.setMilliseconds(-1);
  } else if (range === 'this_year' || range === 'year') {
    currentStart = new Date(now.getFullYear(), 0, 1);
    currentEnd = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);

    prevStart = new Date(now.getFullYear() - 1, 0, 1);
    prevEnd = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999);
  } else if (range === '7d') {
    currentStart = new Date(now);
    currentStart.setDate(currentStart.getDate() - 7);
    currentStart.setHours(0, 0, 0, 0);
    currentEnd = new Date(now);
    currentEnd.setHours(23, 59, 59, 999);

    prevStart = new Date(currentStart);
    prevStart.setDate(prevStart.getDate() - 7);
    prevEnd = new Date(currentStart);
    prevEnd.setMilliseconds(-1);
  } else if (range === '30d') {
    currentStart = new Date(now);
    currentStart.setDate(currentStart.getDate() - 30);
    currentStart.setHours(0, 0, 0, 0);
    currentEnd = new Date(now);
    currentEnd.setHours(23, 59, 59, 999);

    prevStart = new Date(currentStart);
    prevStart.setDate(prevStart.getDate() - 30);
    prevEnd = new Date(currentStart);
    prevEnd.setMilliseconds(-1);
  } else if (
    (range === 'custom' || !query.range || range === 'all') &&
    (query.startDate || query.endDate || query.specificDate || query.month || query.year)
  ) {
    // UAE is UTC+4. Ensure accurate boundaries for calendar dates, months, years, or custom ranges.
    const toUaeDayStart = (dateStr) => {
      const [y, m, d] = String(dateStr).split('-').map((n) => parseInt(n, 10));
      const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
      dt.setUTCHours(dt.getUTCHours() - 4);
      return dt;
    };
    const toUaeDayEnd = (dateStr) => {
      const [y, m, d] = String(dateStr).split('-').map((n) => parseInt(n, 10));
      const dt = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999));
      dt.setUTCHours(dt.getUTCHours() - 4);
      return dt;
    };

    if (query.specificDate && /^\d{4}-\d{2}-\d{2}$/.test(String(query.specificDate).trim())) {
      const s = String(query.specificDate).trim();
      currentStart = toUaeDayStart(s);
      currentEnd = toUaeDayEnd(s);
    } else if (query.month && /^\d{4}-\d{2}$/.test(String(query.month).trim())) {
      const [y, m] = String(query.month).trim().split('-').map((n) => parseInt(n, 10));
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      currentStart = toUaeDayStart(`${y}-${String(m).padStart(2, '0')}-01`);
      currentEnd = toUaeDayEnd(`${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`);
    } else if (query.year && /^\d{4}$/.test(String(query.year).trim())) {
      const y = String(query.year).trim();
      currentStart = toUaeDayStart(`${y}-01-01`);
      currentEnd = toUaeDayEnd(`${y}-12-31`);
    } else {
      if (query.startDate) currentStart = toUaeDayStart(query.startDate);
      if (query.endDate) currentEnd = toUaeDayEnd(query.endDate);
    }

    if (currentStart && currentEnd) {
      const diffMs = currentEnd.getTime() - currentStart.getTime();
      prevEnd = new Date(currentStart.getTime() - 1);
      prevStart = new Date(prevEnd.getTime() - diffMs);
    }
  } else {
    // 'all' or 'all_time' or default: no date bounding
    currentStart = null;
    currentEnd = null;
    prevStart = null;
    prevEnd = null;
  }

  return {
    range,
    current: { start: currentStart, end: currentEnd },
    previous: { start: prevStart, end: prevEnd },
  };
};

const toValidObjectId = (val) => {
  if (!val) return null;
  const s = String(val).trim();
  return mongoose.isValidObjectId(s) ? new mongoose.Types.ObjectId(s) : null;
};

const parseProgramIdsParam = (query = {}) => {
  const raw = query.programIds !== undefined && query.programIds !== '' ? query.programIds : query.programId;
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  return Array.from(
    new Set(arr.map((id) => String(id).trim()).filter((id) => mongoose.isValidObjectId(id)))
  ).map((id) => new mongoose.Types.ObjectId(id));
};

const buildDateBound = (current = {}, field = 'createdAt') => {
  if (!current?.start && !current?.end) return null;
  const expr = {};
  if (current.start) expr.$gte = current.start;
  if (current.end) expr.$lte = current.end;
  if (field === 'issuedDate') {
    return {
      $or: [
        { issuedDate: expr },
        { issuedDate: null, createdAt: expr },
        { issuedDate: { $exists: false }, createdAt: expr },
      ],
    };
  }
  if (field === 'paidAt') {
    return {
      $or: [
        { paidAt: expr },
        { paidAt: null, createdAt: expr },
        { paidAt: { $exists: false }, createdAt: expr },
      ],
    };
  }
  return { [field]: expr };
};

const calcPercentChange = (current, previous) => {
  if (!previous || previous === 0) {
    return current > 0 ? 100 : 0;
  }
  return Math.round(((current - previous) / previous) * 100);
};

// -------------------------------------------------------------
// 1. GET /api/v1/management/overview
// -------------------------------------------------------------
exports.getExecutiveOverview = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);
    const branchObjId = toValidObjectId(req.query.branchId);
    const branchFilter = branchObjId ? { branch: branchObjId } : {};

    const curDateMatch = (dates.current.start && dates.current.end) ? { createdAt: { $gte: dates.current.start, $lte: dates.current.end } } : {};
    const prevDateMatch = (dates.previous.start && dates.previous.end) ? { createdAt: { $gte: dates.previous.start, $lte: dates.previous.end } } : {};
    const curSessionMatch = (dates.current.start && dates.current.end) ? { startTime: { $gte: dates.current.start, $lte: dates.current.end } } : {};
    const prevSessionMatch = (dates.previous.start && dates.previous.end) ? { startTime: { $gte: dates.previous.start, $lte: dates.previous.end } } : {};
    const curWonMatch = { stage: 'won', ...((dates.current.start && dates.current.end) ? { $or: [{ convertedAt: { $gte: dates.current.start, $lte: dates.current.end } }, { createdAt: { $gte: dates.current.start, $lte: dates.current.end } }] } : {}) };
    const prevWonMatch = { stage: 'won', ...((dates.previous.start && dates.previous.end) ? { $or: [{ convertedAt: { $gte: dates.previous.start, $lte: dates.previous.end } }, { createdAt: { $gte: dates.previous.start, $lte: dates.previous.end } }] } : {}) };

    // Parallel aggregate queries for Current & Previous period
    const [
      curPaidAgg,
      prevPaidAgg,
      curInvoicedAgg,
      prevInvoicedAgg,
      curRefundsAgg,
      prevRefundsAgg,
      curLeads,
      prevLeads,
      curWonLeads,
      prevWonLeads,
      curBookings,
      prevBookings,
      curSessions,
      prevSessions,
      curCompletedSessions,
      allVessels,
      lowStockEquipment,
      pendingIncidents,
      alerts
    ] = await Promise.all([
      // Paid revenue
      PaymentTransaction.aggregate([
        { $match: { status: { $in: ['Completed', 'Partially Refunded', 'Refunded'] }, ...curDateMatch } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      PaymentTransaction.aggregate([
        { $match: { status: { $in: ['Completed', 'Partially Refunded', 'Refunded'] }, ...prevDateMatch } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      // Invoiced amount & outstanding
      Invoice.aggregate([
        { $match: { ...branchFilter, ...curDateMatch } },
        { $group: { _id: null, total: { $sum: '$totalAmount' }, balance: { $sum: '$balanceDue' } } },
      ]),
      Invoice.aggregate([
        { $match: { ...branchFilter, ...prevDateMatch } },
        { $group: { _id: null, total: { $sum: '$totalAmount' }, balance: { $sum: '$balanceDue' } } },
      ]),
      // Refunds
      Refund.aggregate([
        { $match: { status: 'Processed', ...curDateMatch } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Refund.aggregate([
        { $match: { status: 'Processed', ...prevDateMatch } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      // Leads
      Lead.countDocuments(curDateMatch),
      Lead.countDocuments(prevDateMatch),
      // Won Leads
      Lead.countDocuments(curWonMatch),
      Lead.countDocuments(prevWonMatch),
      // Bookings
      Booking.countDocuments({ ...branchFilter, ...curDateMatch }),
      Booking.countDocuments({ ...branchFilter, ...prevDateMatch }),
      // Sessions
      Schedule.countDocuments({ ...branchFilter, ...curSessionMatch }),
      Schedule.countDocuments({ ...branchFilter, ...prevSessionMatch }),
      Schedule.countDocuments({ ...branchFilter, status: 'Completed', ...curSessionMatch }),
      // Fleet & Inventory & Safety
      Vessel.find().select('operationalStatus').lean(),
      Equipment.countDocuments({ availableQuantity: { $lt: 5 }, status: 'Active' }),
      Incident.countDocuments({ status: { $in: ['Open', 'Under Investigation'] } }),
      ManagementAlert.find({ status: { $in: ['New', 'Acknowledged'] } }).sort({ createdAt: -1 }).limit(5).lean()
    ]);

    const currentCash = curPaidAgg[0]?.total || 0;
    const prevCash = prevPaidAgg[0]?.total || 0;

    const currentInvoiced = curInvoicedAgg[0]?.total || 0;
    const prevInvoiced = prevInvoicedAgg[0]?.total || 0;

    const currentRefund = curRefundsAgg[0]?.total || 0;
    const prevRefund = prevRefundsAgg[0]?.total || 0;

    const netRevenue = Math.max(0, currentInvoiced - currentRefund);
    const prevNetRevenue = Math.max(0, prevInvoiced - prevRefund);

    const outstandingBalance = curInvoicedAgg[0]?.balance || 0;
    const prevOutstanding = prevInvoicedAgg[0]?.balance || 0;

    const curConvRate = curLeads > 0 ? Math.round((curWonLeads / curLeads) * 100) : 0;
    const prevConvRate = prevLeads > 0 ? Math.round((prevWonLeads / prevLeads) * 100) : 0;

    const totalVessels = allVessels.length;
    const readyVessels = allVessels.filter((v) => v.operationalStatus === 'Available').length;
    const maintenanceVessels = allVessels.filter((v) => v.operationalStatus === 'Maintenance').length;
    const fleetReadyRate = totalVessels > 0 ? Math.round((readyVessels / totalVessels) * 100) : 100;

    const sessionDeliveryRate = curSessions > 0 ? Math.round((curCompletedSessions / curSessions) * 100) : 0;

    res.status(200).json({
      success: true,
      data: {
        period: dates.range,
        dateRange: { start: dates.current.start, end: dates.current.end },
        lastRefreshed: new Date().toISOString(),
        kpiCards: {
          revenue: {
            title: 'Gross Revenue Invoiced',
            value: currentInvoiced,
            unit: 'AED',
            prevValue: prevInvoiced,
            changePercent: calcPercentChange(currentInvoiced, prevInvoiced),
            dataQuality: 'Live',
            kpiId: 'KPI-REV-01',
          },
          cashCollected: {
            title: 'Cash Collected',
            value: currentCash,
            unit: 'AED',
            prevValue: prevCash,
            changePercent: calcPercentChange(currentCash, prevCash),
            dataQuality: 'Live',
            kpiId: 'KPI-CASH-01',
          },
          netRevenue: {
            title: 'Net Revenue',
            value: netRevenue,
            unit: 'AED',
            prevValue: prevNetRevenue,
            changePercent: calcPercentChange(netRevenue, prevNetRevenue),
            dataQuality: 'Live',
            kpiId: 'KPI-NETREV-01',
          },
          outstanding: {
            title: 'Outstanding Receivables',
            value: outstandingBalance,
            unit: 'AED',
            prevValue: prevOutstanding,
            changePercent: calcPercentChange(outstandingBalance, prevOutstanding),
            dataQuality: 'Live',
            kpiId: 'KPI-OUT-01',
          },
          leads: {
            title: 'New Inbound Leads',
            value: curLeads,
            unit: 'Count',
            prevValue: prevLeads,
            changePercent: calcPercentChange(curLeads, prevLeads),
            dataQuality: 'Live',
            kpiId: 'KPI-LEAD-01',
          },
          conversionRate: {
            title: 'Lead Conversion Rate',
            value: curConvRate,
            unit: '%',
            prevValue: prevConvRate,
            changePercent: curConvRate - prevConvRate,
            dataQuality: 'Live',
            kpiId: 'KPI-CONV-01',
          },
          bookings: {
            title: 'Program Bookings',
            value: curBookings,
            unit: 'Count',
            prevValue: prevBookings,
            changePercent: calcPercentChange(curBookings, prevBookings),
            dataQuality: 'Live',
            kpiId: 'KPI-BOOK-01',
          },
          sessions: {
            title: 'Sessions & Trips',
            value: curSessions,
            unit: 'Count',
            prevValue: prevSessions,
            changePercent: calcPercentChange(curSessions, prevSessions),
            dataQuality: 'Live',
            kpiId: 'KPI-SESS-01',
          },
          fleetReadiness: {
            title: 'Fleet Operational Readiness',
            value: fleetReadyRate,
            unit: '%',
            details: `${readyVessels} of ${totalVessels} boats ready (${maintenanceVessels} in maintenance)`,
            dataQuality: totalVessels > 0 ? 'Live' : 'No Data',
            kpiId: 'KPI-FLEET-01',
          },
          inventoryAlerts: {
            title: 'Low Stock Gear Alerts',
            value: lowStockEquipment,
            unit: 'Items',
            dataQuality: 'Live',
            kpiId: 'KPI-EQUIP-01',
          },
          openIncidents: {
            title: 'Open Safety Incidents',
            value: pendingIncidents,
            unit: 'Cases',
            dataQuality: 'Live',
            kpiId: 'KPI-SAFE-01',
          },
          deliveryRate: {
            title: 'Session Completion Rate',
            value: sessionDeliveryRate,
            unit: '%',
            dataQuality: 'Live',
            kpiId: 'KPI-DELV-01',
          },
        },
        alerts,
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 2. GET /api/v1/management/revenue
// -------------------------------------------------------------
exports.getRevenueAnalytics = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);
    const branchObjId = toValidObjectId(req.query.branchId);
    const branchFilter = branchObjId ? { branch: branchObjId } : {};
    const selectedProgIds = parseProgramIdsParam(req.query);
    const selectedProgSet = new Set(selectedProgIds.map(String));

    const invDateClause = buildDateBound(dates.current, 'issuedDate');
    const payDateClause = buildDateBound(dates.current, 'paidAt');
    const refDateClause = buildDateBound(dates.current, 'createdAt');

    const baseInvMatch = {
      status: { $ne: 'Cancelled' },
      ...branchFilter,
      ...(invDateClause || {}),
      ...(selectedProgIds.length > 0
        ? {
            $or: [
              { program: { $in: selectedProgIds } },
              { 'lineItems.program': { $in: selectedProgIds } },
            ],
          }
        : {}),
    };

    const invoices = await Invoice.find(baseInvMatch)
      .populate('customer', 'fullName email')
      .populate('student', 'fullName email studentCode')
      .populate('program', 'title code')
      .populate('lineItems.program', 'title code')
      .populate('branch', 'name')
      .sort({ issuedDate: -1, createdAt: -1 })
      .lean();

    const invoiceIds = invoices.map((inv) => inv._id);
    const paymentMatch = {
      ...(payDateClause || {}),
      ...(selectedProgIds.length > 0 || branchObjId ? { invoice: { $in: invoiceIds } } : {}),
    };
    const refundMatch = {
      ...(refDateClause || {}),
      ...(selectedProgIds.length > 0 || branchObjId ? { invoice: { $in: invoiceIds } } : {}),
    };

    const [payments, refunds, allPrograms] = await Promise.all([
      PaymentTransaction.find(paymentMatch)
        .populate('customer', 'fullName email')
        .populate('invoice', 'invoiceNumber totalAmount program branch')
        .sort({ paidAt: -1, createdAt: -1 })
        .lean(),
      Refund.find(refundMatch)
        .populate('invoice', 'invoiceNumber totalAmount program branch')
        .sort({ processedAt: -1, createdAt: -1 })
        .lean(),
      Program.find({ status: { $ne: 'archived' } }).select('title code').lean(),
    ]);

    // Attribute revenue by branch, program (including lineItems[].program), and monthly trend accurately
    const branchBucketMap = new Map();
    const progBucketMap = new Map();
    const seenInvProg = new Set();
    const monthlyBucketMap = new Map();
    const progTitleMap = new Map(allPrograms.map((p) => [String(p._id), p.title]));

    const addProgramAttr = (progIdStr, title, invIdStr, revDelta, paidDelta) => {
      if (selectedProgSet.size > 0 && progIdStr && !selectedProgSet.has(progIdStr)) {
        return;
      }
      const key = progIdStr || '__UNASSIGNED__';
      if (!progBucketMap.has(key)) {
        progBucketMap.set(key, {
          programId: progIdStr || null,
          programTitle: title || progTitleMap.get(progIdStr) || 'Custom / General Invoice',
          totalRevenue: 0,
          totalPaid: 0,
          bookingsCount: 0,
        });
      }
      const b = progBucketMap.get(key);
      b.totalRevenue += Number(revDelta) || 0;
      b.totalPaid += Number(paidDelta) || 0;
      const pair = `${key}:${invIdStr}`;
      if (!seenInvProg.has(pair)) {
        seenInvProg.add(pair);
        b.bookingsCount += 1;
      }
    };

    let totalInvoiced = 0;
    let totalDiscounted = 0;
    let outstandingDues = 0;

    for (const inv of invoices) {
      const invIdStr = String(inv._id);
      const grossAmt = Math.max(0, Number(inv.totalAmount) || 0);
      const refundedAmt = Math.max(0, Number(inv.amountRefunded) || 0);
      const netInvAmt = Math.max(0, grossAmt - refundedAmt);
      const paidAmt = Math.max(0, Number(inv.amountPaid) || 0);
      const discAmt = Math.max(0, Number(inv.discount) || 0);
      const dueAmt = Math.max(0, Number(inv.balanceDue) || 0);

      // Compute program breakdown fraction if multi-program invoice + program filter active
      const progItems = (inv.lineItems || []).filter((li) => li.program);
      let invEffectiveShare = 1;
      if (selectedProgSet.size > 0) {
        if (progItems.length > 0) {
          const allItemsSum = progItems.reduce(
            (s, li) => s + (Number(li.amount) || Number(li.unitPrice || 0) * Number(li.quantity || 1)),
            0
          );
          const matchedItemsSum = progItems
            .filter((li) => selectedProgSet.has(String(li.program?._id || li.program)))
            .reduce(
              (s, li) => s + (Number(li.amount) || Number(li.unitPrice || 0) * Number(li.quantity || 1)),
              0
            );
          invEffectiveShare = allItemsSum > 0 ? matchedItemsSum / allItemsSum : 1;
        } else {
          const topProgId = inv.program?._id ? String(inv.program._id) : inv.program ? String(inv.program) : '';
          invEffectiveShare = selectedProgSet.has(topProgId) ? 1 : 0;
        }
      }

      const scaledInvoiced = Math.round(grossAmt * invEffectiveShare * 100) / 100;
      const scaledPaid = Math.round(paidAmt * invEffectiveShare * 100) / 100;
      totalInvoiced += scaledInvoiced;
      totalDiscounted += Math.round(discAmt * invEffectiveShare * 100) / 100;
      outstandingDues += Math.round(dueAmt * invEffectiveShare * 100) / 100;

      // Branch aggregation
      const brId = inv.branch?._id ? String(inv.branch._id) : inv.branch ? String(inv.branch) : '__UNASSIGNED__';
      const brName = inv.branch?.name || 'Unassigned';
      if (!branchBucketMap.has(brId)) {
        branchBucketMap.set(brId, {
          branchId: inv.branch?._id || null,
          branchName: brName,
          totalRevenue: 0,
          totalCollected: 0,
          invoiceCount: 0,
        });
      }
      const brB = branchBucketMap.get(brId);
      brB.totalRevenue += scaledInvoiced;
      brB.totalCollected += scaledPaid;
      brB.invoiceCount += 1;

      // Monthly trend bucket (by issuedDate || createdAt)
      const invDate = new Date(inv.issuedDate || inv.createdAt);
      const monthKey = `${invDate.getUTCFullYear()}-${String(invDate.getUTCMonth() + 1).padStart(2, '0')}`;
      if (!monthlyBucketMap.has(monthKey)) {
        monthlyBucketMap.set(monthKey, { _id: monthKey, revenue: 0, collected: 0, count: 0 });
      }
      const mB = monthlyBucketMap.get(monthKey);
      mB.revenue += scaledInvoiced;
      mB.collected += scaledPaid;
      mB.count += 1;

      // Program attribution (prefer item-level programs, fallback to top-level invoice.program)
      if (progItems.length > 0) {
        const itemsSum = progItems.reduce(
          (s, li) => s + (Number(li.amount) || Number(li.unitPrice || 0) * Number(li.quantity || 1)),
          0
        );
        for (const li of progItems) {
          const pObj = li.program;
          const pIdStr = String(pObj?._id || pObj);
          const pTitle = pObj?.title || progTitleMap.get(pIdStr) || 'Program';
          const itemAmt = Number(li.amount) || Number(li.unitPrice || 0) * Number(li.quantity || 1);
          const share = itemsSum > 0 ? itemAmt / itemsSum : 1 / progItems.length;
          addProgramAttr(pIdStr, pTitle, invIdStr, grossAmt * share, paidAmt * share);
        }
      } else if (inv.program) {
        const pIdStr = String(inv.program?._id || inv.program);
        const pTitle = inv.program?.title || progTitleMap.get(pIdStr) || 'Program';
        addProgramAttr(pIdStr, pTitle, invIdStr, netInvAmt, paidAmt);
      } else {
        addProgramAttr(null, 'Custom Booking', invIdStr, grossAmt, paidAmt);
      }
    }

    const totalCollected = payments
      .filter((p) => p.status === 'Completed')
      .reduce((acc, p) => acc + (p.amount || 0), 0);
    const totalRefunded = refunds
      .filter((r) => r.status === 'Processed')
      .reduce((acc, r) => acc + (r.amount || 0), 0);

    const netRevenue = Math.max(0, totalInvoiced - totalRefunded - totalDiscounted);
    const avgBookingValue = invoices.length > 0 ? Math.round(totalInvoiced / invoices.length) : 0;
    const collectionRate = totalInvoiced > 0 ? Math.round((totalCollected / totalInvoiced) * 100) : 0;

    // Group payments by paymentMethod
    const methodMap = new Map();
    for (const p of payments) {
      if (p.status !== 'Completed') continue;
      const m = p.paymentMethod || 'Other';
      if (!methodMap.has(m)) methodMap.set(m, { _id: m, total: 0, count: 0 });
      const mb = methodMap.get(m);
      mb.total += Number(p.amount) || 0;
      mb.count += 1;
    }

    const revenueByBranch = Array.from(branchBucketMap.values()).map((b) => ({
      branchId: b.branchId,
      branchName: b.branchName,
      totalRevenue: Math.round(b.totalRevenue * 100) / 100,
      totalCollected: Math.round(b.totalCollected * 100) / 100,
      invoiceCount: b.invoiceCount,
    }));

    const revenueByProgram = Array.from(progBucketMap.values())
      .map((p) => ({
        programId: p.programId,
        programTitle: p.programTitle,
        totalRevenue: Math.round(p.totalRevenue * 100) / 100,
        totalPaid: Math.round(p.totalPaid * 100) / 100,
        bookingsCount: p.bookingsCount,
      }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue);

    const monthlyTrend = Array.from(monthlyBucketMap.values())
      .map((m) => ({
        _id: m._id,
        revenue: Math.round(m.revenue * 100) / 100,
        collected: Math.round(m.collected * 100) / 100,
        count: m.count,
      }))
      .sort((a, b) => a._id.localeCompare(b._id));

    res.status(200).json({
      success: true,
      data: {
        summary: {
          totalInvoiced: Math.round(totalInvoiced * 100) / 100,
          totalCollected: Math.round(totalCollected * 100) / 100,
          totalRefunded: Math.round(totalRefunded * 100) / 100,
          totalDiscounted: Math.round(totalDiscounted * 100) / 100,
          netRevenue: Math.round(netRevenue * 100) / 100,
          outstandingDues: Math.round(outstandingDues * 100) / 100,
          avgBookingValue,
          collectionRate,
        },
        revenueByBranch,
        revenueByProgram,
        revenueByMethod: Array.from(methodMap.values()),
        monthlyTrend,
        recentInvoices: invoices.slice(0, 15),
        recentPayments: payments.slice(0, 15),
        recentRefunds: refunds.slice(0, 15),
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 3. GET /api/v1/management/sales
// -------------------------------------------------------------
exports.getSalesAnalytics = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);

    const leadMatch = {};
    if (dates.current.start && dates.current.end) {
      leadMatch.createdAt = { $gte: dates.current.start, $lte: dates.current.end };
    }

    const wonMatch = { stage: 'won' };
    if (dates.current.start && dates.current.end) {
      wonMatch.$or = [
        { convertedAt: { $gte: dates.current.start, $lte: dates.current.end } },
        { createdAt: { $gte: dates.current.start, $lte: dates.current.end } },
      ];
    }

    const lostMatch = { stage: 'lost', ...leadMatch };

    const [
      totalLeads,
      wonLeads,
      lostLeads,
      leadsBySource,
      rawStageCounts,
      salesRepsData,
      recentLeads
    ] = await Promise.all([
      Lead.countDocuments(leadMatch),
      Lead.countDocuments(wonMatch),
      Lead.countDocuments(lostMatch),

      Lead.aggregate([
        ...(Object.keys(leadMatch).length > 0 ? [{ $match: leadMatch }] : []),
        { $group: { _id: '$source', count: { $sum: 1 }, wonCount: { $sum: { $cond: [{ $eq: ['$stage', 'won'] }, 1, 0] } } } },
        { $sort: { count: -1 } },
      ]),

      Lead.aggregate([
        ...(Object.keys(leadMatch).length > 0 ? [{ $match: leadMatch }] : []),
        { $group: { _id: '$stage', count: { $sum: 1 } } },
      ]),

      User.aggregate([
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'roleDoc' } },
        { $unwind: { path: '$roleDoc', preserveNullAndEmptyArrays: true } },
        { $match: { 'roleDoc.slug': { $in: ['sales-representative', 'sales-manager', 'super-admin', 'admin', 'sales-agent'] } } },
        {
          $lookup: {
            from: 'leads',
            localField: '_id',
            foreignField: 'assignedTo',
            pipeline: [
              ...(Object.keys(leadMatch).length > 0 ? [{ $match: leadMatch }] : []),
            ],
            as: 'assignedLeads',
          },
        },
        {
          $project: {
            _id: 1,
            fullName: 1,
            email: 1,
            totalAssigned: { $size: '$assignedLeads' },
            wonCount: {
              $size: {
                $filter: {
                  input: '$assignedLeads',
                  as: 'l',
                  cond: { $eq: ['$$l.stage', 'won'] },
                },
              },
            },
          },
        },
        { $sort: { wonCount: -1, totalAssigned: -1 } },
      ]),

      Lead.find(leadMatch)
        .populate('assignedTo', 'fullName email')
        .sort({ createdAt: -1 })
        .limit(10),
    ]);

    // Build map of counts by lowercase stage key
    const countMap = {};
    rawStageCounts.forEach((r) => {
      if (r._id) {
        countMap[String(r._id).toLowerCase()] = r.count;
      }
    });

    // Active stages from single source of truth
    const activeStageConfig = (PIPELINE_STAGE_CONFIG || []).filter((s) => s.active !== false);

    // Calculate total active pipeline leads
    const totalPipelineLeads = totalLeads;

    const leadsByStage = activeStageConfig.map((stage) => {
      const count = countMap[stage.key.toLowerCase()] || 0;
      const percent = totalPipelineLeads > 0 ? Math.round((count / totalPipelineLeads) * 100) : 0;
      return {
        stage: stage.key,
        stageName: stage.label,
        stageOrder: stage.order,
        count,
        percent,
      };
    });

    // In-pipeline open leads (all active stages excluding won & lost)
    const inPipeline = activeStageConfig
      .filter((s) => !['won', 'lost'].includes(s.key))
      .reduce((sum, s) => sum + (countMap[s.key] || 0), 0);

    const conversionRate = totalLeads > 0 ? Math.round((wonLeads / totalLeads) * 100) : 0;

    res.status(200).json({
      success: true,
      data: {
        summary: {
          totalLeads,
          wonLeads,
          lostLeads,
          inPipeline,
          conversionRate,
        },
        leadsBySource: leadsBySource.map((s) => ({
          source: s._id || 'Direct / Walk-In',
          count: s.count,
          wonCount: s.wonCount,
          conversionRate: s.count > 0 ? Math.round((s.wonCount / s.count) * 100) : 0,
        })),
        leadsByStage,
        salesReps: salesRepsData.map((rep) => ({
          repId: rep._id,
          name: rep.fullName,
          email: rep.email,
          totalAssigned: rep.totalAssigned,
          wonCount: rep.wonCount,
          conversionRate: rep.totalAssigned > 0 ? Math.round((rep.wonCount / rep.totalAssigned) * 100) : 0,
        })),
        recentLeads,
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 4. GET /api/v1/management/operations
// -------------------------------------------------------------
exports.getOperationsAnalytics = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);
    const branchObjId = toValidObjectId(req.query.branchId);
    const branchFilter = branchObjId ? { branch: branchObjId } : {};

    const [
      schedules,
      sessionsByType,
      vessels,
      equipment,
      incidents,
      attendanceStats
    ] = await Promise.all([
      Schedule.find({ ...branchFilter, startTime: { $gte: dates.current.start, $lte: dates.current.end } })
        .populate('instructor', 'fullName email')
        .populate('program', 'title category')
        .populate('branch', 'name')
        .populate('vessel', 'name registrationNumber capacity')
        .sort({ startTime: 1 })
        .lean(),

      Schedule.aggregate([
        { $match: { ...branchFilter, startTime: { $gte: dates.current.start, $lte: dates.current.end } } },
        { $group: { _id: '$sessionType', count: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } } } },
      ]),

      Vessel.find().populate('branch', 'name').lean(),
      Equipment.find().select('totalQuantity availableQuantity damagedQuantity').lean(),
      Incident.find({ createdAt: { $gte: dates.current.start, $lte: dates.current.end } })
        .populate('reportedBy', 'fullName')
        .sort({ createdAt: -1 })
        .lean(),

      Schedule.aggregate([
        { $match: { ...branchFilter, startTime: { $gte: dates.current.start, $lte: dates.current.end } } },
        { $group: { _id: '$attendance', count: { $sum: 1 } } },
      ]),
    ]);

    const totalSessions = schedules.length;
    const completedSessions = schedules.filter((s) => s.status === 'Completed').length;
    const cancelledSessions = schedules.filter((s) => s.status === 'Cancelled').length;

    const totalVessels = vessels.length;
    const readyVessels = vessels.filter((v) => v.operationalStatus === 'Available').length;
    const maintenanceVessels = vessels.filter((v) => v.operationalStatus === 'Maintenance').length;

    const totalEquipment = equipment.reduce((acc, eq) => acc + (eq.totalQuantity || 0), 0);
    const availableEquipment = equipment.reduce((acc, eq) => acc + (eq.availableQuantity || 0), 0);
    const damagedEquipment = equipment.reduce((acc, eq) => acc + (eq.damagedQuantity || 0), 0);

    res.status(200).json({
      success: true,
      data: {
        summary: {
          totalSessions,
          completedSessions,
          cancelledSessions,
          deliveryRate: totalSessions > 0 ? Math.round((completedSessions / totalSessions) * 100) : 0,
          totalVessels,
          readyVessels,
          maintenanceVessels,
          fleetReadinessRate: totalVessels > 0 ? Math.round((readyVessels / totalVessels) * 100) : 100,
          totalEquipment,
          availableEquipment,
          damagedEquipment,
          totalIncidents: incidents.length,
          openIncidents: incidents.filter((i) => i.status === 'Open' || i.status === 'Under Investigation').length,
        },
        sessionsByType: sessionsByType.map((t) => ({
          type: t._id || 'Class',
          count: t.count,
          completed: t.completed,
        })),
        attendanceBreakdown: attendanceStats.map((att) => ({
          status: att._id || 'Pending',
          count: att.count,
        })),
        vesselsList: vessels,
        incidentsList: incidents,
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 5. GET /api/v1/management/staff-coaches
// -------------------------------------------------------------
exports.getStaffCoachPerformance = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);

    const coachRole = await User.aggregate([
      { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'roleDoc' } },
      { $unwind: '$roleDoc' },
      { $match: { 'roleDoc.slug': 'coach' } },
      {
        $lookup: {
          from: 'schedules',
          localField: '_id',
          foreignField: 'instructor',
          as: 'sessions',
        },
      },
      {
        $lookup: {
          from: 'coachcertifications',
          localField: '_id',
          foreignField: 'coach',
          as: 'certifications',
        },
      },
      {
        $project: {
          _id: 1,
          fullName: 1,
          email: 1,
          phone: 1,
          branch: 1,
          totalAssignedSessions: { $size: '$sessions' },
          completedSessions: {
            $size: {
              $filter: {
                input: '$sessions',
                as: 's',
                cond: { $eq: ['$$s.status', 'Completed'] },
              },
            },
          },
          attendanceMarkedSessions: {
            $size: {
              $filter: {
                input: '$sessions',
                as: 's',
                cond: { $in: ['$$s.attendance', ['Present', 'Absent', 'Late', 'Excused']] },
              },
            },
          },
          certifications: 1,
        },
      },
    ]);

    const now = new Date();
    const thirtyDays = new Date(now.getTime() + 30 * 86400000);

    const enrichedCoaches = coachRole.map((c) => {
      const activeCerts = (c.certifications || []).filter((cert) => new Date(cert.expiryDate) > now);
      const expiringSoon = (c.certifications || []).filter(
        (cert) => new Date(cert.expiryDate) <= thirtyDays && new Date(cert.expiryDate) >= now
      );

      const attendanceRate =
        c.totalAssignedSessions > 0
          ? Math.round((c.attendanceMarkedSessions / c.totalAssignedSessions) * 100)
          : 100;

      const completionRate =
        c.totalAssignedSessions > 0
          ? Math.round((c.completedSessions / c.totalAssignedSessions) * 100)
          : 100;

      return {
        coachId: c._id,
        fullName: c.fullName,
        email: c.email,
        phone: c.phone,
        totalAssigned: c.totalAssignedSessions,
        completed: c.completedSessions,
        attendanceRate,
        completionRate,
        totalCertifications: (c.certifications || []).length,
        activeCertifications: activeCerts.length,
        expiringSoonCount: expiringSoon.length,
        complianceStatus: expiringSoon.length > 0 ? 'Warning' : activeCerts.length > 0 ? 'Compliant' : 'Pending Verification',
      };
    });

    res.status(200).json({
      success: true,
      data: {
        coaches: enrichedCoaches,
        totalCoaches: enrichedCoaches.length,
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 6. GET /api/v1/management/branches
// -------------------------------------------------------------
exports.getBranchPerformance = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);

    const branches = await Branch.find().lean();

    const branchAnalytics = await Promise.all(
      branches.map(async (b) => {
        const [invoices, bookings, sessions, fleetCount] = await Promise.all([
          Invoice.aggregate([
            { $match: { branch: b._id, createdAt: { $gte: dates.current.start, $lte: dates.current.end } } },
            { $group: { _id: null, revenue: { $sum: '$totalAmount' }, collected: { $sum: '$amountPaid' } } },
          ]),
          Booking.countDocuments({ branch: b._id, createdAt: { $gte: dates.current.start, $lte: dates.current.end } }),
          Schedule.countDocuments({ branch: b._id, startTime: { $gte: dates.current.start, $lte: dates.current.end } }),
          Vessel.countDocuments({ branch: b._id }),
        ]);

        const revenue = invoices[0]?.revenue || 0;
        const collected = invoices[0]?.collected || 0;
        const estimatedDirectCosts = Math.round(revenue * 0.35); // 35% estimated direct operational cost
        const estimatedMargin = revenue - estimatedDirectCosts;

        return {
          branchId: b._id,
          name: b.name,
          code: b.code,
          city: b.city,
          capacity: b.capacity || 50,
          revenue,
          collected,
          bookingsCount: bookings,
          sessionsCount: sessions,
          fleetCount,
          estimatedDirectCosts,
          estimatedMargin,
          marginPercent: revenue > 0 ? Math.round((estimatedMargin / revenue) * 100) : 0,
          dataQuality: 'Estimated Costs',
        };
      })
    );

    res.status(200).json({
      success: true,
      data: {
        branches: branchAnalytics,
        totalBranches: branchAnalytics.length,
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 7. GET /api/v1/management/programs
// -------------------------------------------------------------
exports.getProgramAnalytics = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);
    const branchObjId = toValidObjectId(req.query.branchId);
    const branchFilter = branchObjId ? { branch: branchObjId } : {};
    const selectedProgIds = parseProgramIdsParam(req.query);
    const invDateClause = buildDateBound(dates.current, 'issuedDate');
    const bookingDateClause = buildDateBound(dates.current, 'createdAt');

    const progQuery = selectedProgIds.length > 0 ? { _id: { $in: selectedProgIds } } : {};

    const [programs, invoices, bookings, schedules] = await Promise.all([
      Program.find(progQuery).select('title category level price capacity').lean(),
      Invoice.find({
        status: { $ne: 'Cancelled' },
        ...branchFilter,
        ...(invDateClause || {}),
      })
        .select('program lineItems totalAmount amountPaid amountRefunded')
        .lean(),
      Booking.find({
        ...branchFilter,
        ...(bookingDateClause || {}),
      })
        .select('program')
        .lean(),
      Schedule.find({ ...branchFilter }).select('program status').lean(),
    ]);

    const revByProg = new Map();
    const collectedByProg = new Map();
    const invCountByProg = new Map();
    const seenInvPair = new Set();

    for (const inv of invoices) {
      const invId = String(inv._id);
      const netAmt = Math.max(0, (Number(inv.totalAmount) || 0) - (Number(inv.amountRefunded) || 0));
      const paidAmt = Math.max(0, (Number(inv.amountPaid) || 0) - (Number(inv.amountRefunded) || 0));
      const progItems = (inv.lineItems || []).filter((li) => li.program);

      const addProg = (pidStr, rDelta, pDelta) => {
        revByProg.set(pidStr, (revByProg.get(pidStr) || 0) + rDelta);
        collectedByProg.set(pidStr, (collectedByProg.get(pidStr) || 0) + pDelta);
        const key = `${pidStr}:${invId}`;
        if (!seenInvPair.has(key)) {
          seenInvPair.add(key);
          invCountByProg.set(pidStr, (invCountByProg.get(pidStr) || 0) + 1);
        }
      };

      if (progItems.length > 0) {
        const itemsSum = progItems.reduce(
          (s, li) => s + (Number(li.amount) || Number(li.unitPrice || 0) * Number(li.quantity || 1)),
          0
        );
        for (const li of progItems) {
          const pidStr = String(li.program?._id || li.program);
          const itemAmt = Number(li.amount) || Number(li.unitPrice || 0) * Number(li.quantity || 1);
          const share = itemsSum > 0 ? itemAmt / itemsSum : 1 / progItems.length;
          addProg(pidStr, netAmt * share, paidAmt * share);
        }
      } else if (inv.program) {
        addProg(String(inv.program), netAmt, paidAmt);
      }
    }

    const bookingsByProg = new Map();
    for (const b of bookings) {
      if (!b.program) continue;
      const pid = String(b.program);
      bookingsByProg.set(pid, (bookingsByProg.get(pid) || 0) + 1);
    }

    const schedByProg = new Map();
    for (const s of schedules) {
      if (!s.program) continue;
      const pid = String(s.program);
      if (!schedByProg.has(pid)) schedByProg.set(pid, { total: 0, completed: 0, cancelled: 0 });
      const bucket = schedByProg.get(pid);
      bucket.total += 1;
      if (s.status === 'Completed') bucket.completed += 1;
      if (s.status === 'Cancelled') bucket.cancelled += 1;
    }

    const enriched = programs
      .map((p) => {
        const pid = String(p._id);
        const totalRevenue = Math.round((revByProg.get(pid) || 0) * 100) / 100;
        const collectedRevenue = Math.round((collectedByProg.get(pid) || 0) * 100) / 100;
        const invoicesCount = invCountByProg.get(pid) || 0;
        const totalBookings = bookingsByProg.get(pid) || 0;
        const sb = schedByProg.get(pid) || { total: 0, completed: 0, cancelled: 0 };
        const cancellationRate = sb.total > 0 ? Math.round((sb.cancelled / sb.total) * 100) : 0;
        const capacity = p.capacity || 10;
        const occupancyRate =
          capacity > 0 && sb.total > 0
            ? Math.min(100, Math.round((totalBookings / (capacity * sb.total)) * 100))
            : 80;

        return {
          programId: p._id,
          title: p.title,
          category: p.category,
          level: p.level,
          price: p.price,
          capacity,
          totalRevenue,
          collectedRevenue,
          invoicesCount,
          totalBookings,
          totalSessions: sb.total,
          completedSessions: sb.completed,
          cancellationRate,
          occupancyRate,
        };
      })
      .sort((a, b) => b.totalRevenue - a.totalRevenue);

    res.status(200).json({
      success: true,
      data: enriched,
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 8. GET /api/v1/management/kpis
// -------------------------------------------------------------
exports.getKpiLibrary = async (req, res, next) => {
  try {
    let kpis = await KpiDefinition.find().sort({ category: 1, kpiId: 1 });

    // Seed default Blueprint KPIs if empty
    if (kpis.length === 0) {
      const defaultKpis = [
        {
          kpiId: 'KPI-REV-01',
          name: 'Gross Revenue Invoiced',
          category: 'Revenue',
          description: 'Total monetary value of invoices generated in the period.',
          formula: 'SUM(Invoice.totalAmount)',
          formulaVersion: '1.0.0',
          unit: 'AED',
          targetValue: 100000,
          dataQuality: 'Live',
          sourceCollections: ['Invoices'],
        },
        {
          kpiId: 'KPI-CASH-01',
          name: 'Cash Collected',
          category: 'Finance',
          description: 'Total funds successfully processed through payment gateway and point of sale.',
          formula: 'SUM(PaymentTransaction.amount WHERE status == "Completed")',
          formulaVersion: '1.0.0',
          unit: 'AED',
          targetValue: 80000,
          dataQuality: 'Live',
          sourceCollections: ['PaymentTransactions'],
        },
        {
          kpiId: 'KPI-NETREV-01',
          name: 'Net Recognized Revenue',
          category: 'Revenue',
          description: 'Revenue recognized after deducting processed customer refunds and discounts.',
          formula: 'GrossInvoiced - ProcessedRefunds - TotalDiscounts',
          formulaVersion: '1.0.0',
          unit: 'AED',
          targetValue: 90000,
          dataQuality: 'Live',
          sourceCollections: ['Invoices', 'Refunds'],
        },
        {
          kpiId: 'KPI-CONV-01',
          name: 'Lead-to-Booking Conversion Rate',
          category: 'Sales',
          description: 'Percentage of inbound inquiries successfully converted into enrolled bookings.',
          formula: '(WonLeads / TotalInboundLeads) * 100',
          formulaVersion: '1.0.0',
          unit: '%',
          targetValue: 35,
          warningThreshold: 20,
          criticalThreshold: 10,
          dataQuality: 'Live',
          sourceCollections: ['Leads', 'Bookings'],
        },
        {
          kpiId: 'KPI-OUT-01',
          name: 'Outstanding Accounts Receivable',
          category: 'Finance',
          description: 'Total balance remaining due across sent, partially paid, and overdue invoices.',
          formula: 'SUM(Invoice.balanceDue WHERE status IN ["Sent", "Partially Paid", "Overdue"])',
          formulaVersion: '1.0.0',
          unit: 'AED',
          targetValue: 15000,
          warningThreshold: 25000,
          criticalThreshold: 40000,
          dataQuality: 'Live',
          sourceCollections: ['Invoices'],
        },
        {
          kpiId: 'KPI-FLEET-01',
          name: 'Fleet Operational Readiness Rate',
          category: 'Operations',
          description: 'Percentage of vessels sea-ready and certified for daily student charters.',
          formula: '(ReadyAvailableVessels / TotalRegisteredFleet) * 100',
          formulaVersion: '1.0.0',
          unit: '%',
          targetValue: 90,
          warningThreshold: 75,
          criticalThreshold: 50,
          dataQuality: 'Live',
          sourceCollections: ['Vessels'],
        },
      ];

      kpis = await KpiDefinition.insertMany(defaultKpis);
    }

    res.status(200).json({
      success: true,
      count: kpis.length,
      data: kpis,
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 9. GET /api/v1/management/reports
// -------------------------------------------------------------
exports.getManagementReports = async (req, res, next) => {
  try {
    const dates = parseDateFilters(req.query);

    const [invoices, payments, leads, bookings, sessions, vessels] = await Promise.all([
      Invoice.find({ createdAt: { $gte: dates.current.start, $lte: dates.current.end } })
        .populate('customer', 'fullName email phone')
        .populate('program', 'title')
        .populate('branch', 'name')
        .lean(),
      PaymentTransaction.find({ createdAt: { $gte: dates.current.start, $lte: dates.current.end } })
        .select('status amount createdAt')
        .lean(),
      Lead.find({ createdAt: { $gte: dates.current.start, $lte: dates.current.end } })
        .populate('assignedTo', 'fullName')
        .lean(),
      Booking.find({ createdAt: { $gte: dates.current.start, $lte: dates.current.end } })
        .populate('student', 'fullName email')
        .populate('program', 'title')
        .populate('branch', 'name')
        .lean(),
      Schedule.find({ startTime: { $gte: dates.current.start, $lte: dates.current.end } })
        .populate('instructor', 'fullName email')
        .populate('branch', 'name')
        .lean(),
      Vessel.find().select('operationalStatus').lean(),
    ]);

    const totalRevenue = invoices.reduce((acc, i) => acc + (i.totalAmount || 0), 0);
    const totalCollected = payments.filter((p) => p.status === 'Completed').reduce((acc, p) => acc + (p.amount || 0), 0);
    const totalOutstanding = invoices.reduce((acc, i) => acc + (i.balanceDue || 0), 0);
    const wonLeads = leads.filter((l) => l.stage === 'won').length;

    res.status(200).json({
      success: true,
      data: {
        reportType: req.query.reportType || 'Daily Management Snapshot',
        generatedAt: new Date().toISOString(),
        period: dates.range,
        dateRange: { start: dates.current.start, end: dates.current.end },
        financials: {
          totalRevenue,
          totalCollected,
          totalOutstanding,
          invoicesCount: invoices.length,
          paymentsCount: payments.length,
        },
        commercials: {
          totalLeads: leads.length,
          wonLeads,
          conversionRate: leads.length > 0 ? Math.round((wonLeads / leads.length) * 100) : 0,
          totalBookings: bookings.length,
        },
        operations: {
          totalSessions: sessions.length,
          completedSessions: sessions.filter((s) => s.status === 'Completed').length,
          totalFleet: vessels.length,
          readyFleet: vessels.filter((v) => v.operationalStatus === 'Available').length,
        },
        details: {
          invoices: invoices.slice(0, 50),
          leads: leads.slice(0, 50),
          bookings: bookings.slice(0, 50),
          sessions: sessions.slice(0, 50),
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 10. GET & PUT /api/v1/management/alerts
// -------------------------------------------------------------
exports.getManagementAlerts = async (req, res, next) => {
  try {
    const alerts = await ManagementAlert.find()
      .populate('branch', 'name')
      .populate('acknowledgedBy', 'fullName email')
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, count: alerts.length, data: alerts });
  } catch (err) {
    next(err);
  }
};

exports.updateAlertStatus = async (req, res, next) => {
  try {
    const { status, resolutionNotes } = req.body;
    const updateData = { status };

    if (status === 'Acknowledged') {
      updateData.acknowledgedBy = req.user._id;
      updateData.acknowledgedAt = new Date();
    }
    if (resolutionNotes) {
      updateData.resolutionNotes = resolutionNotes;
    }

    const alert = await ManagementAlert.findByIdAndUpdate(req.params.id, updateData, { new: true })
      .populate('branch', 'name')
      .populate('acknowledgedBy', 'fullName email');

    if (!alert) return next(new AppError('Alert not found', 404));

    res.status(200).json({ success: true, data: alert });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 11. GET /api/v1/management/audit
// -------------------------------------------------------------
exports.getAuditExplorer = async (req, res, next) => {
  try {
    const { entityType, type, userId, startDate, endDate, page = 1, limit = 25 } = req.query;
    const filter = {};

    if (entityType) filter.entityType = entityType;
    if (type) filter.type = type;
    if (userId) filter.performedBy = userId;

    if (startDate && endDate) {
      filter.createdAt = { $gte: new Date(startDate), $lte: new Date(endDate) };
    }

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 25));

    const [total, activities] = await Promise.all([
      Activity.countDocuments(filter),
      Activity.find(filter)
        .populate('performedBy', 'fullName email role')
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
    ]);

    res.status(200).json({
      success: true,
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      data: activities,
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 12. GET /api/v1/management/drilldown
// -------------------------------------------------------------
exports.getDrilldownData = async (req, res, next) => {
  try {
    const { metricType } = req.query;
    const dates = parseDateFilters(req.query);
    const branchObjId = toValidObjectId(req.query.branchId);
    const branchFilter = branchObjId ? { branch: branchObjId } : {};
    const selectedProgIds = parseProgramIdsParam(req.query);
    const invDateClause = buildDateBound(dates.current, 'issuedDate');
    const createdDateClause = buildDateBound(dates.current, 'createdAt');
    const paidDateClause = buildDateBound(dates.current, 'paidAt');
    const progInvClause =
      selectedProgIds.length > 0
        ? {
            $or: [
              { program: { $in: selectedProgIds } },
              { 'lineItems.program': { $in: selectedProgIds } },
            ],
          }
        : {};

    let records = [];

    switch (metricType) {
      case 'revenue':
      case 'net_revenue':
      case 'invoices':
      case 'outstanding':
        records = await Invoice.find({
          status: { $ne: 'Cancelled' },
          ...(metricType === 'outstanding' ? { balanceDue: { $gt: 0 } } : {}),
          ...branchFilter,
          ...progInvClause,
          ...(invDateClause || {}),
        })
          .populate('customer', 'fullName email phone')
          .populate('student', 'fullName email phone studentCode')
          .populate('program', 'title category price')
          .populate('branch', 'name code')
          .sort({ issuedDate: -1, createdAt: -1 })
          .limit(100)
          .lean();
        break;

      case 'cash':
      case 'payments':
        records = await PaymentTransaction.find({
          ...(paidDateClause || {}),
        })
          .populate('customer', 'fullName email phone')
          .populate('invoice', 'invoiceNumber totalAmount program')
          .sort({ paidAt: -1, createdAt: -1 })
          .limit(100)
          .lean();
        break;

      case 'refunds':
        records = await Refund.find({
          ...(createdDateClause || {}),
        })
          .populate('customer', 'fullName email phone')
          .populate('invoice', 'invoiceNumber totalAmount')
          .sort({ processedAt: -1, createdAt: -1 })
          .limit(100)
          .lean();
        break;

      case 'leads':
      case 'conversion':
        records = await Lead.find({
          ...(createdDateClause || {}),
        })
          .populate('assignedTo', 'fullName email')
          .populate('interestedProgram', 'title')
          .sort({ createdAt: -1 })
          .limit(100)
          .lean();
        break;

      case 'bookings':
        records = await Booking.find({
          ...branchFilter,
          ...(createdDateClause || {}),
        })
          .populate('student', 'fullName email phone')
          .populate('program', 'title category price')
          .populate('branch', 'name code')
          .sort({ createdAt: -1 })
          .limit(100);
        break;

      case 'sessions':
      case 'operations':
        records = await Schedule.find({
          ...branchFilter,
          startTime: { $gte: dates.current.start, $lte: dates.current.end },
        })
          .populate('instructor', 'fullName email phone')
          .populate('program', 'title category')
          .populate('branch', 'name code')
          .populate('vessel', 'name registrationNumber capacity')
          .sort({ startTime: 1 })
          .limit(100);
        break;

      case 'incidents':
      case 'safety':
        records = await Incident.find({
          createdAt: { $gte: dates.current.start, $lte: dates.current.end },
        })
          .populate('reportedBy', 'fullName email')
          .populate('session', 'title startTime')
          .sort({ createdAt: -1 })
          .limit(100);
        break;

      case 'equipment':
        records = await Equipment.find()
          .populate('branch', 'name code')
          .sort({ availableQuantity: 1 })
          .limit(100);
        break;

      case 'fleet':
        records = await Vessel.find()
          .populate('branch', 'name code')
          .sort({ operationalStatus: 1 })
          .limit(100);
        break;

      default:
        records = [];
    }

    res.status(200).json({
      success: true,
      metricType,
      count: records.length,
      data: records,
    });
  } catch (err) {
    next(err);
  }
};

// -------------------------------------------------------------
// 13. GET /api/v1/management/customer-revenue
// -------------------------------------------------------------
exports.getCustomerRevenue = async (req, res, next) => {
  try {
    const { customerId } = req.query;
    if (!customerId) return next(new AppError('Customer ID is required', 400));

    let custIdObj;
    try {
      custIdObj = new mongoose.Types.ObjectId(customerId);
    } catch (e) {
      return next(new AppError('Invalid Customer ID format', 400));
    }

    const allRelatedIds = new Set([custIdObj.toString()]);

    // 1. Resolve Customer CRM document (if target is Customer._id)
    const customer = await Customer.findById(custIdObj);
    if (customer) {
      const queryOr = [];
      if (customer.email) queryOr.push({ email: customer.email.trim().toLowerCase() });
      if (customer.phone) queryOr.push({ phone: customer.phone.trim() });
      if (customer.parentEmail) queryOr.push({ email: customer.parentEmail.trim().toLowerCase() });
      if (customer.parentPhone) queryOr.push({ phone: customer.parentPhone.trim() });

      if (queryOr.length > 0) {
        const users = await User.find({ $or: queryOr }).select('_id');
        users.forEach(u => allRelatedIds.add(u._id.toString()));
      }
    }

    // 2. Resolve User document (if target is User._id)
    const user = await User.findById(custIdObj);
    if (user) {
      const queryOr = [];
      if (user.email) queryOr.push({ email: user.email.trim().toLowerCase() });
      if (user.phone) queryOr.push({ phone: user.phone.trim() });
      if (queryOr.length > 0) {
        const custs = await Customer.find({ $or: queryOr }).select('_id');
        custs.forEach(c => allRelatedIds.add(c._id.toString()));
      }
    }

    // 3. Expand student/parent relations across all resolved entity IDs
    const currentIds = Array.from(allRelatedIds).map(id => new mongoose.Types.ObjectId(id));
    
    const [studentProfiles, parentProfiles] = await Promise.all([
      StudentProfile.find({
        $or: [
          { user: { $in: currentIds } },
          { _id: custIdObj }
        ]
      }).select('user parentUser'),
      ParentProfile.find({
        $or: [
          { user: { $in: currentIds } },
          { _id: custIdObj }
        ]
      }).select('user children')
    ]);

    for (const sp of studentProfiles) {
      if (sp.user) allRelatedIds.add(sp.user.toString());
      if (sp.parentUser) {
        allRelatedIds.add(sp.parentUser.toString());
        const siblings = await StudentProfile.find({ parentUser: sp.parentUser }).select('user');
        siblings.forEach(sib => allRelatedIds.add(sib.user.toString()));
      }
    }

    for (const pp of parentProfiles) {
      if (pp.user) allRelatedIds.add(pp.user.toString());
      if (pp.children && Array.isArray(pp.children)) {
        pp.children.forEach(ch => allRelatedIds.add(ch.toString()));
      }
    }

    const finalIdList = Array.from(allRelatedIds).map(id => new mongoose.Types.ObjectId(id));

    // 4. Resolve Bookings for any related student/parent
    const bookings = await Booking.find({
      $or: [
        { student: { $in: finalIdList } },
        { parent: { $in: finalIdList } }
      ]
    }).select('_id');
    const bookingIds = bookings.map(b => b._id);

    // 5. Invoices & Branch Scoping
    const invoiceOr = [
      { customer: { $in: finalIdList } },
      { student: { $in: finalIdList } }
    ];
    if (bookingIds.length > 0) {
      invoiceOr.push({ booking: { $in: bookingIds } });
    }

    const invoiceQuery = { $or: invoiceOr };

    // Respect branch filter if supplied or if user has restricted branch scope
    let activeBranchId = req.query.branchId;
    if (!activeBranchId && req.user && req.user.branch && !['admin', 'super-admin', 'ceo'].includes(req.user.role?.slug)) {
      activeBranchId = req.user.branch;
    }

    if (activeBranchId && activeBranchId !== 'all') {
      try {
        invoiceQuery.branch = new mongoose.Types.ObjectId(activeBranchId);
      } catch (e) {
        // invalid branch ID string, ignore
      }
    }

    const invoices = await Invoice.find(invoiceQuery).select('_id branch totalAmount amountPaid balanceDue status');
    const invoiceIds = invoices.map(i => i._id);

    // 6. Date Range Scoping
    const dates = parseDateFilters(req.query);
    const dateRangeActive = Boolean(dates.current.start && dates.current.end);
    const paymentDateMatch = dateRangeActive ? {
      $or: [
        { paidAt: { $gte: dates.current.start, $lte: dates.current.end } },
        { createdAt: { $gte: dates.current.start, $lte: dates.current.end } }
      ]
    } : null;

    const refundDateMatch = dateRangeActive ? {
      $or: [
        { processedAt: { $gte: dates.current.start, $lte: dates.current.end } },
        { createdAt: { $gte: dates.current.start, $lte: dates.current.end } }
      ]
    } : null;

    // 7. Aggregate Payments (status: Completed, Partially Refunded, Refunded)
    const paymentOr = [
      { customer: { $in: finalIdList } }
    ];
    if (invoiceIds.length > 0) {
      paymentOr.push({ invoice: { $in: invoiceIds } });
    }

    const paymentConditions = [
      { $or: paymentOr },
      { status: { $in: ['Completed', 'Partially Refunded', 'Refunded'] } }
    ];
    if (paymentDateMatch) {
      paymentConditions.push(paymentDateMatch);
    }

    const payments = await PaymentTransaction.find({ $and: paymentConditions }).select('_id amount paidAt createdAt status');
    const paymentIds = payments.map(p => p._id);

    // 8. Aggregate Refunds (status: Processed)
    const refundOr = [
      { customer: { $in: finalIdList } }
    ];
    if (invoiceIds.length > 0) {
      refundOr.push({ invoice: { $in: invoiceIds } });
    }
    if (paymentIds.length > 0) {
      refundOr.push({ payment: { $in: paymentIds } });
    }

    const refundConditions = [
      { $or: refundOr },
      { status: 'Processed' }
    ];
    if (refundDateMatch) {
      refundConditions.push(refundDateMatch);
    }

    const refunds = await Refund.find({ $and: refundConditions }).select('_id amount processedAt createdAt status');

    // 9. Computations: Real collected revenue & refunds
    const grossRevenue = payments.reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
    const totalRefunds = refunds.reduce((acc, r) => acc + (Number(r.amount) || 0), 0);
    const netRevenue = Math.max(0, grossRevenue - totalRefunds);

    let lastPaymentDate = null;
    if (payments.length > 0) {
      const sortedDates = payments
        .map(p => p.paidAt || p.createdAt)
        .filter(Boolean)
        .sort((a, b) => new Date(b) - new Date(a));
      lastPaymentDate = sortedDates[0] || null;
    }

    return sendResponse(res, 200, 'Customer revenue calculated successfully', {
      customerId,
      grossRevenue: Number(grossRevenue.toFixed(2)),
      totalPayments: Number(grossRevenue.toFixed(2)),
      refunds: Number(totalRefunds.toFixed(2)),
      totalRefunds: Number(totalRefunds.toFixed(2)),
      netRevenue: Number(netRevenue.toFixed(2)),
      totalRevenue: Number(netRevenue.toFixed(2)),
      paidTransactionsCount: payments.length,
      lastPaymentDate
    });
  } catch (err) {
    next(err);
  }
};
