const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Separate collection for comments left on /goodbye.
 * Kept distinct from geographic analytics; optionally correlated in the admin
 * Combined View using visitorKey when requested by the admin.
 */
const goodbyeCommentSchema = new Schema({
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
    authorName: {
        type: String,
        default: 'Anonymous Visitor',
        trim: true,
        maxlength: 80
    },
    message: {
        type: String,
        required: true,
        trim: true,
        maxlength: 2000
    },
    loginStatus: {
        type: String,
        enum: ['logged_in', 'guest'],
        default: 'guest'
    },
    questionNum: {
        type: Number,
        default: null,
        min: 1,
        max: 100
    },
    createdAt: {
        type: Date,
        default: Date.now,
        index: true
    }
}, {
    timestamps: true
});

module.exports = mongoose.models.GoodbyeComment || mongoose.model('GoodbyeComment', goodbyeCommentSchema);
