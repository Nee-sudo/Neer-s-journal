const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Stores administrator-configurable retention & privacy settings for /goodbye analytics.
 */
const goodbyeAnalyticsConfigSchema = new Schema({
    key: {
        type: String,
        required: true,
        unique: true,
        default: 'default'
    },
    // Number of days to retain visit analytics records before automatic cleanup.
    // 0 means manual deletion only (no automatic expiration).
    retentionDays: {
        type: Number,
        default: () => {
            const envVal = Number(process.env.GOODBYE_ANALYTICS_RETENTION_DAYS);
            return Number.isFinite(envVal) && envVal >= 0 ? Math.floor(envVal) : 90;
        },
        min: 0,
        max: 3650
    },
    lastPurgeAt: {
        type: Date,
        default: null
    },
    lastPurgeCount: {
        type: Number,
        default: 0
    },
    // Admin-configurable release timezone (default: Asia/Kolkata, daily release at 11:00 PM)
    releaseTimezone: {
        type: String,
        default: () => process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata'
    },
    // Admin-configurable verification Date of Birth (YYYY-MM-DD). Falls back to GOODBYE_ACCESS_DOB env var.
    accessDob: {
        type: String,
        default: ''
    },
    // Admin-editable page messages
    preLoginMessage: {
        type: String,
        default: '',
        maxlength: 2000
    },
    postLoginMessage: {
        type: String,
        default: '',
        maxlength: 2000
    },
    readerNoteMessage: {
        type: String,
        default: '',
        maxlength: 2000
    },
    // Optional admin-imported/edited questions & answers list (overrides data/goodbyeQuestions.js when non-empty)
    customQuestions: {
        type: Array,
        default: []
    },
    // Dynamic /goodbye DP (icon) schedule configuration (references backend-only GoodbyeDpPhoto IDs)
    dpSchedule: {
        type: Schema.Types.Mixed,
        default: () => ({
            enabled: false,
            mode: 'schedule_then_rotate',
            timezone: process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata',
            rotateIntervalMinutes: 60,
            rotateIntervalSeconds: 3600,
            rotateHours: 1,
            rotateMinutes: 0,
            rotateSeconds: 0,
            rotateOrder: 'sequential',
            defaultPhotoId: null,
            slots: []
        })
    },
    updatedBy: {
        type: String,
        default: 'system'
    }
}, {
    timestamps: true
});

module.exports = mongoose.models.GoodbyeAnalyticsConfig || mongoose.model('GoodbyeAnalyticsConfig', goodbyeAnalyticsConfigSchema);
