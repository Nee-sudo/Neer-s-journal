const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Private backend-only storage for bulk /goodbye DP (icon) photos.
 * Stored in MongoDB so uploads persist cleanly on Vercel serverless deployments
 * and are NEVER placed inside any public static folder.
 *
 * Only the single currently scheduled active photo is ever served publicly
 * through GET /goodbye/dp.
 */
const goodbyeDpPhotoSchema = new Schema({
    label: {
        type: String,
        required: true,
        trim: true,
        maxlength: 80
    },
    mimeType: {
        type: String,
        enum: ['image/jpeg', 'image/png', 'image/webp'],
        required: true
    },
    data: {
        type: Buffer,
        required: true
    },
    sizeBytes: {
        type: Number,
        required: true,
        min: 1
    },
    sha256: {
        type: String,
        required: true,
        index: true
    },
    enabled: {
        type: Boolean,
        default: true,
        index: true
    },
    uploadedBy: {
        type: String,
        default: 'admin'
    }
}, {
    timestamps: true
});

goodbyeDpPhotoSchema.index({ enabled: 1, createdAt: 1 });

module.exports = mongoose.models.GoodbyeDpPhoto || mongoose.model('GoodbyeDpPhoto', goodbyeDpPhotoSchema);
