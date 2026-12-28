const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Separate collection for geographic & visit analytics on /goodbye.
 * Intentionally stores ONLY anonymized/truncated IP data (never full raw IP),
 * and keeps visitor comments and reading progress in separate collections.
 */
const goodbyeVisitSchema = new Schema({
    // Privacy-preserving one-way HMAC hash (truncated IP + session/user + month) for unique visitor counting.
    // Not a browser fingerprint.
    visitorHash: {
        type: String,
        required: true,
        index: true
    },
    // Server-side opaque session/visitor key used solely so the admin can optionally view
    // geographic analytics alongside comments and reading progress in the Combined View.
    visitorKey: {
        type: String,
        required: true,
        index: true
    },
    // Anonymized / truncated IP only (e.g., 203.0.113.0/24 for IPv4 or 2001:db8:85a3::/48 for IPv6).
    truncatedIp: {
        type: String,
        default: 'Unknown',
        index: true
    },
    ipVersion: {
        type: String,
        enum: ['IPv4', 'IPv6', 'Unknown'],
        default: 'Unknown'
    },
    // Explicit CIDR network range (mirrors truncatedIp when available, e.g., 203.0.113.0/24)
    networkRange: {
        type: String,
        default: null
    },
    // Optional ISP/network organization & verified ASN returned by provider (never fabricated)
    ispOrg: {
        type: String,
        default: null
    },
    asn: {
        type: String,
        default: null
    },
    // Pseudonymous server-side browser session reference (HMAC of session ID; never raw session ID)
    sessionRef: {
        type: String,
        default: null,
        index: true
    },
    // Whether this sessionRef had a prior recorded visit (null for incomplete legacy records)
    isReturningSession: {
        type: Boolean,
        default: null
    },
    // Approximate IP-based geolocation fields (never exact street address / precise physical location)
    country: {
        type: String,
        default: 'Unknown',
        index: true
    },
    countryCode: {
        type: String,
        default: null,
        uppercase: true,
        index: true
    },
    region: {
        type: String,
        default: null
    },
    city: {
        type: String,
        default: null
    },
    timezone: {
        type: String,
        default: null
    },
    geoSource: {
        type: String,
        enum: ['headers', 'ipinfo', 'ipapi', 'cache', 'unavailable'],
        default: 'unavailable'
    },
    // Transparency status of the geolocation estimate
    geoStatus: {
        type: String,
        enum: ['estimated', 'conflicting', 'unavailable'],
        default: 'estimated'
    },
    // Optional multi-provider observations when conflicting estimates are observed
    geoObservations: {
        type: [{
            provider: { type: String, default: 'unknown' },
            countryCode: { type: String, default: null },
            country: { type: String, default: null },
            region: { type: String, default: null },
            city: { type: String, default: null },
            observedAt: { type: Date, default: Date.now }
        }],
        default: undefined
    },
    // Coarse request metadata (no browser fingerprinting)
    deviceType: {
        type: String,
        enum: ['mobile', 'desktop', 'tablet', 'unknown'],
        default: 'unknown'
    },
    browserType: {
        type: String,
        default: 'Unknown'
    },
    // HTTP request/response metadata captured on entry
    requestPath: {
        type: String,
        default: '/goodbye'
    },
    requestMethod: {
        type: String,
        default: 'GET'
    },
    httpStatus: {
        type: Number,
        default: null
    },
    // Authentication state at visit time
    loginStatus: {
        type: String,
        enum: ['logged_in', 'guest'],
        default: 'guest',
        index: true
    },
    userId: {
        type: Schema.Types.ObjectId,
        ref: 'JournalUser',
        default: null
    },
    username: {
        type: String,
        default: null
    },
    // Paths / logical pages visited during this visit session
    pagesVisited: {
        type: [String],
        default: ['/goodbye']
    },
    visitedAt: {
        type: Date,
        default: Date.now,
        index: true
    },
    lastSeenAt: {
        type: Date,
        default: Date.now
    },
    // Evidence preservation hold metadata (prevents ordinary retention cleanup)
    preservationHold: {
        type: Boolean,
        default: false,
        index: true
    },
    holdId: {
        type: String,
        default: null
    },
    holdReason: {
        type: String,
        default: null
    },
    heldAt: {
        type: Date,
        default: null
    },
    heldBy: {
        type: String,
        default: null
    }
}, {
    timestamps: true
});

goodbyeVisitSchema.index({ visitedAt: -1 });
goodbyeVisitSchema.index({ countryCode: 1, visitedAt: -1 });
goodbyeVisitSchema.index({ truncatedIp: 1, visitedAt: -1 });
goodbyeVisitSchema.index({ sessionRef: 1, visitedAt: -1 });
goodbyeVisitSchema.index({ loginStatus: 1, visitedAt: -1 });
goodbyeVisitSchema.index({ deviceType: 1, visitedAt: -1 });
goodbyeVisitSchema.index({ preservationHold: 1, visitedAt: -1 });
goodbyeVisitSchema.index({ visitorKey: 1, visitedAt: -1 });

module.exports = mongoose.models.GoodbyeVisit || mongoose.model('GoodbyeVisit', goodbyeVisitSchema);
