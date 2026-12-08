const mongoose = require('mongoose');

const SHARE_CHANNELS = ['Email', 'WhatsApp'];
const DELIVERY_STATUSES = ['SENT', 'FAILED', 'PREPARED'];

function blockMutation(next) {
  next(new Error('Payment link share logs are immutable for communication audit integrity.'));
}

/**
 * PaymentLinkShareLog Schema (Strict Addition-Only)
 * Records every Email & WhatsApp payment link share attempt, real delivery status,
 * provider message reference, or exact error details.
 */
const paymentLinkShareLogSchema = new mongoose.Schema(
  {
    invoice: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      required: true,
      immutable: true,
    },
    invoiceReference: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      immutable: true,
    },
    paymentLinkRecord: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InvoicePaymentLink',
      required: true,
      immutable: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      immutable: true,
    },
    studentIdentifier: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    channel: {
      type: String,
      enum: SHARE_CHANNELS,
      required: true,
      immutable: true,
    },
    paymentLink: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    recipient: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    invoiceAmount: {
      type: Number,
      required: true,
      min: 0,
      immutable: true,
    },
    messageContent: {
      type: String,
      default: '',
      trim: true,
      immutable: true,
    },
    sendingDate: {
      type: Date,
      default: Date.now,
      required: true,
      immutable: true,
    },
    deliveryStatus: {
      type: String,
      enum: DELIVERY_STATUSES,
      required: true,
      immutable: true,
    },
    provider: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    providerMessageId: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    errorDetails: {
      type: String,
      trim: true,
      default: '',
      immutable: true,
    },
    sentBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'payment_link_share_logs',
  }
);

paymentLinkShareLogSchema.index({ invoice: 1, sendingDate: -1 });
paymentLinkShareLogSchema.index({ channel: 1, deliveryStatus: 1, sendingDate: -1 });

paymentLinkShareLogSchema.pre('updateOne', blockMutation);
paymentLinkShareLogSchema.pre('updateMany', blockMutation);
paymentLinkShareLogSchema.pre('findOneAndUpdate', blockMutation);
paymentLinkShareLogSchema.pre('deleteOne', blockMutation);
paymentLinkShareLogSchema.pre('deleteMany', blockMutation);
paymentLinkShareLogSchema.pre('findOneAndDelete', blockMutation);

module.exports = mongoose.model('PaymentLinkShareLog', paymentLinkShareLogSchema);
module.exports.SHARE_CHANNELS = SHARE_CHANNELS;
module.exports.DELIVERY_STATUSES = DELIVERY_STATUSES;
