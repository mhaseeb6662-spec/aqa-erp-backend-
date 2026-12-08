const mongoose = require('mongoose');
const { PIPELINE_STAGES } = require('../config/crm.constants');

const AUTOMATION_EVENT_TYPES = [
  'PAYMENT_CONFIRMED',
  'PAYMENT_REFUNDED',
  'PAYMENT_REVERSED',
];

/**
 * LeadPaymentStatusMapping Schema (Strict Addition-Only)
 * Administrator-configured rules mapping confirmed/refunded/reversed payment events
 * to valid existing Lead pipeline stages without hardcoding assumptions.
 */
const leadPaymentStatusMappingSchema = new mongoose.Schema(
  {
    eventType: {
      type: String,
      enum: AUTOMATION_EVENT_TYPES,
      required: true,
    },
    fromStages: {
      type: [String],
      default: [],
      validate: {
        validator: (arr) =>
          Array.isArray(arr) && arr.every((s) => PIPELINE_STAGES.includes(s)),
        message: 'fromStages must contain valid CRM pipeline stages.',
      },
    },
    targetStage: {
      type: String,
      enum: PIPELINE_STAGES,
      required: [true, 'Target lead status is required'],
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 300,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'lead_payment_status_mappings',
  }
);

leadPaymentStatusMappingSchema.index({ eventType: 1, isActive: 1 });

module.exports = mongoose.model(
  'LeadPaymentStatusMapping',
  leadPaymentStatusMappingSchema
);
module.exports.AUTOMATION_EVENT_TYPES = AUTOMATION_EVENT_TYPES;
