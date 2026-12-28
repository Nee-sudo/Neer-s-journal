const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Separate collection for reading progress on /goodbye.
 * Kept distinct from geographic analytics; optionally correlated in the admin
 * Combined View using visitorKey when requested by the admin.
 */
const goodbyeReadingProgressSchema = new Schema({
    visitorKey: {
        type: String,
        required: true,
        index: true
    },
    userId: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        default: null
    },
    readerLabel: {
        type: String,
        default: 'Guest Reader',
        maxlength: 80
    },
    readerUsername: {
        type: String,
        default: null,
        trim: true,
        maxlength: 40
    },
    readerUsernameNormalized: {
        type: String,
        default: null,
        trim: true,
        lowercase: true,
        index: true
    },
    loginStatus: {
        type: String,
        enum: ['logged_in', 'guest'],
        default: 'guest'
    },
    loginCount: {
        type: Number,
        default: 0,
        min: 0
    },
    firstLoginAt: {
        type: Date,
        default: null
    },
    lastLoginAt: {
        type: Date,
        default: null
    },
    locationPrompted: {
        type: Boolean,
        default: false
    },
    locationStatus: {
        type: String,
        enum: ['not_asked', 'granted', 'denied', 'skipped', 'unavailable'],
        default: 'not_asked'
    },
    locationCoords: {
        latitude: { type: Number, default: null },
        longitude: { type: Number, default: null },
        accuracy: { type: Number, default: null },
        capturedAt: { type: Date, default: null }
    },
    seededFirstQuestionRead: {
        type: Boolean,
        default: false
    },
    percentComplete: {
        type: Number,
        default: 0,
        min: 0,
        max: 100
    },
    sectionsRead: {
        type: [String],
        default: []
    },
    lastSection: {
        type: String,
        default: 'intro',
        maxlength: 100
    },
    questionsRead: {
        type: [{
            num: { type: Number, min: 1 },
            readAt: { type: Date, default: Date.now }
        }],
        default: []
    },
    dobVerified: {
        type: Boolean,
        default: false
    },
    nextUnlockAt: {
        type: Date,
        default: null
    },
    completedAt: {
        type: Date,
        default: null
    },
    updatedAt: {
        type: Date,
        default: Date.now,
        index: true
    }
}, {
    timestamps: true
});

module.exports = mongoose.models.GoodbyeReadingProgress || mongoose.model('GoodbyeReadingProgress', goodbyeReadingProgressSchema);
