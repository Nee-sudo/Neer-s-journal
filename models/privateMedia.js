const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Private backend-only storage for Sanctuary originals and blurred previews.
 * Files <= 12 MB (all photos, previews, and small videos) are stored as Buffers
 * in MongoDB so uploads persist cleanly on serverless / read-only deployments
 * (e.g., Vercel) without writing to the filesystem or any public static folder.
 * Larger files (videos > 12 MB) are stored via MongoDB GridFS (`private_media`).
 */
const privateMediaSchema = new Schema({
    storageKey: {
        type: String,
        required: true,
        index: true
    },
    subdir: {
        type: String,
        enum: ['originals', 'previews'],
        required: true,
        index: true
    },
    storageType: {
        type: String,
        enum: ['doc', 'gridfs'],
        default: 'doc'
    },
    mimeType: {
        type: String,
        default: 'application/octet-stream'
    },
    sizeBytes: {
        type: Number,
        required: true,
        min: 0
    },
    data: {
        type: Buffer,
        default: null
    }
}, {
    timestamps: true
});

privateMediaSchema.index({ subdir: 1, storageKey: 1 }, { unique: true });

module.exports = mongoose.models.PrivateMedia || mongoose.model('PrivateMedia', privateMediaSchema);
