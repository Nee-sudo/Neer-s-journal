const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Stores forensic evidence export manifests (with SHA-256 export hashes)
 * and evidence preservation holds protecting GoodbyeVisit records from
 * ordinary retention cleanup.
 *
 * NOTE: A SHA-256 hash verifies the integrity of the exported file bytes
 * relative to export time; it does not prove that upstream geolocation or
 * network metadata was factually accurate at collection time.
 */
const auditEntrySchema = new Schema({
    action: { type: String, required: true },
    actor: { type: String, default: 'system' },
    actorId: { type: Schema.Types.ObjectId, ref: 'JournalUser', default: null },
    timestamp: { type: Date, default: Date.now },
    note: { type: String, default: '' }
}, { _id: false });

const goodbyeEvidenceSchema = new Schema({
    evidenceId: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    recordType: {
        type: String,
        enum: ['export', 'hold'],
        required: true,
        index: true
    },
    status: {
        type: String,
        enum: ['recorded', 'active', 'released'],
        default: 'recorded',
        index: true
    },
    // Export manifest fields (recordType === 'export')
    format: {
        type: String,
        enum: ['json', 'csv', null],
        default: null
    },
    sha256: {
        type: String,
        default: null
    },
    byteSize: {
        type: Number,
        default: 0
    },
    recordCount: {
        type: Number,
        default: 0
    },
    filters: {
        type: Schema.Types.Mixed,
        default: {}
    },
    dateRange: {
        from: { type: Date, default: null },
        to: { type: Date, default: null }
    },
    collectionTimestamp: {
        type: Date,
        default: Date.now
    },
    earliestEventAt: {
        type: Date,
        default: null
    },
    latestEventAt: {
        type: Date,
        default: null
    },
    filename: {
        type: String,
        default: null
    },
    integrityNote: {
        type: String,
        default: 'SHA-256 hash verifies export file byte integrity since generation; it does not independently prove original event or geolocation accuracy.'
    },
    // Preservation hold fields (recordType === 'hold')
    reason: {
        type: String,
        default: null,
        maxlength: 1000
    },
    affectedVisitIds: {
        type: [String],
        default: []
    },
    affectedCount: {
        type: Number,
        default: 0
    },
    placedBy: {
        type: String,
        default: null
    },
    placedById: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        default: null
    },
    placedAt: {
        type: Date,
        default: null
    },
    releasedBy: {
        type: String,
        default: null
    },
    releasedById: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        default: null
    },
    releasedAt: {
        type: Date,
        default: null
    },
    releaseNote: {
        type: String,
        default: null,
        maxlength: 500
    },
    initiatedBy: {
        type: String,
        required: true,
        default: 'system'
    },
    initiatedById: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        default: null
    },
    auditTrail: {
        type: [auditEntrySchema],
        default: []
    }
}, {
    timestamps: true
});

goodbyeEvidenceSchema.index({ recordType: 1, createdAt: -1 });
goodbyeEvidenceSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.models.GoodbyeEvidence || mongoose.model('GoodbyeEvidence', goodbyeEvidenceSchema);
