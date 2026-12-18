const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const purchaseSchema = new Schema({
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
    transaction: {
        type: Schema.Types.ObjectId,
        ref: 'PaymentTransaction',
        required: true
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
        required: true
    },
    isDemo: {
        type: Boolean,
        required: true,
        default: true,
        index: true
    },
    transactionReference: {
        type: String,
        required: true,
        unique: true
    },
    paymentStatus: {
        type: String,
        enum: ['succeeded', 'failed', 'pending', 'refunded'],
        required: true,
        index: true
    },
    purchasedAt: {
        type: Date,
        default: Date.now,
        index: true
    }
}, {
    timestamps: true
});

purchaseSchema.index({ user: 1, content: 1 });

module.exports = mongoose.models.Purchase || mongoose.model('Purchase', purchaseSchema);
