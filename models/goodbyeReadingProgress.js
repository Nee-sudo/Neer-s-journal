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
    loginStatus: {
        type: String,
        enum: ['logged_in', 'guest'],
        default: 'guest'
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
            num: { type: Number, min: 1, max: 100 },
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
