const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const contentSchema = new Schema({
    title: {
        type: String,
        required: true,
        trim: true,
        maxlength: 160
    },
    slug: {
        type: String,
        unique: true,
        sparse: true,
        trim: true,
        lowercase: true
    },
    description: {
        type: String,
        required: true,
        trim: true,
        maxlength: 1000
    },
    body: {
        type: String,
        default: ''
    },
    contentType: {
        type: String,
        required: true,
        enum: ['photo', 'video', 'blog', 'story', 'journal', 'update'],
        index: true
    },
    category: {
        type: String,
        required: true,
        trim: true,
        default: 'General',
        index: true
    },
    accessLevel: {
        type: String,
        required: true,
        enum: ['public', 'registered', 'premium', 'private'],
        default: 'private',
        index: true
    },
    price: {
        type: Number,
        default: 0,
        min: 0
    },
    currency: {
        type: String,
        enum: ['INR'],
        default: 'INR'
    },
    previewImage: {
        type: String,
        default: ''
    },
    previewStorageKey: {
        type: String,
        default: ''
    },
    privateStorageKey: {
        type: String,
        default: ''
    },
    mediaMimeType: {
        type: String,
        default: ''
    },
    mediaSizeBytes: {
        type: Number,
        default: 0
    },
    durationSeconds: {
        type: Number,
        default: 0
    },
    isDemoSample: {
        type: Boolean,
        default: false
    },
    published: {
        type: Boolean,
        default: false,
        index: true
    },
    owner: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        required: true,
        index: true
    },
    tags: [{
        type: String,
        trim: true
    }]
}, {
    timestamps: true
});

contentSchema.index({ published: 1, accessLevel: 1, contentType: 1 });
contentSchema.index({ category: 1, published: 1 });

module.exports = mongoose.models.Content || mongoose.model('Content', contentSchema);
