const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const userContentAccessSchema = new Schema({
    user: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        required: true
    },
    content: {
        type: Schema.Types.ObjectId,
        ref: 'Content',
        required: true
    },
    grantType: {
        type: String,
        enum: ['purchase', 'demo_purchase', 'admin_grant', 'membership'],
        default: 'purchase'
    },
    isDemo: {
        type: Boolean,
        default: true
    },
    purchase: {
        type: Schema.Types.ObjectId,
        ref: 'Purchase'
    },
    status: {
        type: String,
        enum: ['active', 'revoked'],
        default: 'active'
    },
    grantedAt: {
        type: Date,
        default: Date.now
    },
    expiresAt: {
        type: Date,
        default: null
    }
}, {
    timestamps: true
});

userContentAccessSchema.index({ user: 1, content: 1 }, { unique: true });

module.exports = mongoose.models.UserContentAccess || mongoose.model('UserContentAccess', userContentAccessSchema);
