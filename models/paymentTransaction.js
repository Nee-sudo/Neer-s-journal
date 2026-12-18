const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const paymentTransactionSchema = new Schema({
    user: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        required: true,
        index: true
    },
    content: {
        type: Schema.Types.ObjectId,
        ref: 'Content',
        required: true,
        index: true
    },
    amount: {
        type: Number,
        required: true,
        min: 0
    },
    currency: {
        type: String,
        enum: ['INR'],
        default: 'INR'
    },
    paymentProvider: {
        type: String,
        enum: ['demo', 'razorpay'],
        required: true,
        index: true
    },
    isDemo: {
        type: Boolean,
        required: true,
        default: true,
        index: true
    },
    idempotencyKey: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    transactionReference: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    providerOrderId: {
        type: String,
        default: ''
    },
    providerPaymentId: {
        type: String,
        default: ''
    },
    providerSignature: {
        type: String,
        default: ''
    },
    status: {
        type: String,
        enum: ['created', 'pending', 'succeeded', 'failed', 'refunded'],
        default: 'created',
        index: true
    },
    failureReason: {
        type: String,
        default: ''
    },
    metadata: {
        type: Schema.Types.Mixed,
        default: {}
    },
    verifiedAt: Date
}, {
    timestamps: true
});

paymentTransactionSchema.index({ user: 1, content: 1, status: 1 });

module.exports = mongoose.models.PaymentTransaction || mongoose.model('PaymentTransaction', paymentTransactionSchema);
