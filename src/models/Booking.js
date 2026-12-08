const mongoose = require('mongoose');

const bookingSchema = new mongoose.Schema(
  {
    bookingId: {
      type: String,
      unique: true,
      required: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Student reference is required'],
    },
    parent: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    program: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
      required: [true, 'Program reference is required'],
    },
    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Branch',
      required: [true, 'Branch reference is required'],
    },
    sessionDate: {
      type: Date,
      required: [true, 'Session date is required'],
    },
    slotTime: {
      type: String,
      required: [true, 'Slot time is required'],
      default: '09:00 AM - 11:00 AM',
    },
    bookingType: {
      type: String,
      enum: ['Trial Session', 'Standard Class', 'Workshop', 'Private Coaching'],
      default: 'Standard Class',
    },
    status: {
      type: String,
      enum: ['Pending', 'Confirmed', 'Cancelled', 'Completed', 'Rescheduled'],
      default: 'Confirmed',
    },
    paymentStatus: {
      type: String,
      enum: ['Pending', 'Partially Paid', 'Paid', 'Refunded'],
      default: 'Paid',
    },
    amount: {
      type: Number,
      required: true,
    },
    notes: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

bookingSchema.index({ sessionDate: -1 });
bookingSchema.index({ student: 1, sessionDate: -1 });
bookingSchema.index({ parent: 1, sessionDate: -1 });
bookingSchema.index({ program: 1 });
bookingSchema.index({ branch: 1 });

module.exports = mongoose.model('Booking', bookingSchema);

