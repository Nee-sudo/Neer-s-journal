const crypto = require('crypto');
const mongoose = require('mongoose');
const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeEvidence = require('../models/goodbyeEvidence');
const AuditLog = require('../models/auditLog');
const { escapeCsvCell, normalizeBrowserCategory } = require('./geoService');

const INTEGRITY_NOTE = 'SHA-256 hash verifies the byte integrity of this exported file relative to its generation time. It does NOT independently prove that upstream IP geolocation, ISP/ASN, or request metadata was factually accurate at event time.';

function generateEvidenceId(prefix = 'EVD') {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `${prefix}-${stamp}-${rand}`;
}

function sha256Hex(content) {
    return crypto.createHash('sha256').update(Buffer.from(String(content ?? ''), 'utf8')).digest('hex');
}

function serializeVisitForExport(v) {
    return {
        id: String(v._id),
        visitedAtUtc: v.visitedAt ? new Date(v.visitedAt).toISOString() : null,
        lastSeenAtUtc: v.lastSeenAt ? new Date(v.lastSeenAt).toISOString() : null,
        createdAtUtc: v.createdAt ? new Date(v.createdAt).toISOString() : null,
        country: v.country || 'Unknown',
        countryCode: v.countryCode || null,
        region: v.region || null,
        city: v.city || null,
        timezone: v.timezone || null,
        geoSource: v.geoSource || 'unavailable',
        geoStatus: v.geoStatus || (v.countryCode ? 'estimated' : 'unavailable'),
        geoObservations: Array.isArray(v.geoObservations) ? v.geoObservations : [],
        truncatedIp: v.truncatedIp || 'Unknown',
        networkRange: v.networkRange || (v.truncatedIp && v.truncatedIp !== 'Unknown' ? v.truncatedIp : null),
        ipVersion: v.ipVersion || 'Unknown',
        ispOrg: v.ispOrg || null,
        asn: v.asn || null,
        deviceType: v.deviceType || 'unknown',
        browserType: v.browserType || 'Unknown',
        browserCategory: normalizeBrowserCategory(v.browserType),
        loginStatus: v.loginStatus || 'guest',
        accountRef: v.userId ? `acct_${String(v.userId).slice(-6)}` : (v.username === 'DOB Verified' ? 'dob_verified' : null),
        sessionRef: v.sessionRef || null,
        visitorKey: v.visitorKey || null,
        isReturningSession: typeof v.isReturningSession === 'boolean' ? v.isReturningSession : null,
        requestPath: v.requestPath || (Array.isArray(v.pagesVisited) && v.pagesVisited[0]) || '/goodbye',
        requestMethod: v.requestMethod || 'GET',
        httpStatus: typeof v.httpStatus === 'number' ? v.httpStatus : null,
        pagesVisited: Array.isArray(v.pagesVisited) ? v.pagesVisited : ['/goodbye'],
        preservationHold: Boolean(v.preservationHold),
        holdId: v.holdId || null
    };
}

function buildCsvExport(rows) {
    const headers = [
        'RecordID',
        'VisitedAt_UTC',
        'LastSeenAt_UTC',
        'Country',
        'CountryCode',
        'Region_Estimate',
        'City_Estimate',
        'Timezone',
        'GeoSource',
        'GeoStatus',
        'NetworkReference_TruncatedIP',
        'IPVersion',
        'ISP_Org',
        'ASN',
        'DeviceCategory',
        'BrowserCategory',
        'BrowserRaw',
        'AuthStatus',
        'AccountRef',
        'SessionRef',
        'ReturningSession',
        'RequestPath',
        'HTTPStatus',
        'PagesVisited',
        'PreservationHold',
        'HoldID'
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const r of rows) {
        lines.push([
            r.id,
            r.visitedAtUtc || '',
            r.lastSeenAtUtc || '',
            r.country,
            r.countryCode || '',
            r.region || '',
            r.city || '',
            r.timezone || '',
            r.geoSource,
            r.geoStatus,
            r.truncatedIp,
            r.ipVersion,
            r.ispOrg || '',
            r.asn || '',
            r.deviceType,
            r.browserCategory,
            r.browserType,
            r.loginStatus,
            r.accountRef || '',
            r.sessionRef || '',
            r.isReturningSession === null ? 'unknown' : (r.isReturningSession ? 'true' : 'false'),
            r.requestPath,
            r.httpStatus === null ? '' : r.httpStatus,
            (r.pagesVisited || []).join(' | '),
            r.preservationHold ? 'true' : 'false',
            r.holdId || ''
        ].map(escapeCsvCell).join(','));
    }
    return lines.join('\r\n');
}

/**
 * Generates an authorized, server-side JSON or CSV evidence export with SHA-256 hash
 * and records its manifest inside the GoodbyeEvidence collection.
 */
async function createEvidenceExport({ filter = {}, filtersSummary = {}, format = 'json', dateRange = {}, adminUser = null } = {}) {
    const safeFormat = String(format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
    const collectionTimestamp = new Date();
    const docs = await GoodbyeVisit.find(filter).sort({ visitedAt: -1 }).limit(5000);
    const records = (docs || []).map(serializeVisitForExport);

    let earliestEventAt = null;
    let latestEventAt = null;
    for (const r of records) {
        if (!r.visitedAtUtc) continue;
        const d = new Date(r.visitedAtUtc);
        if (!earliestEventAt || d < earliestEventAt) earliestEventAt = d;
        if (!latestEventAt || d > latestEventAt) latestEventAt = d;
    }

    const evidenceId = generateEvidenceId('EVD');
    const actor = adminUser ? (adminUser.username || adminUser.displayName || 'admin') : 'system';
    const actorId = adminUser && adminUser._id ? adminUser._id : null;
    const fileDate = collectionTimestamp.toISOString().slice(0, 10);
    const filename = `goodbye-evidence-${evidenceId}-${fileDate}.${safeFormat}`;

    const manifestBase = {
        evidenceId,
        format: safeFormat,
        collectionTimestamp: collectionTimestamp.toISOString(),
        earliestEventAt: earliestEventAt ? earliestEventAt.toISOString() : null,
        latestEventAt: latestEventAt ? latestEventAt.toISOString() : null,
        recordCount: records.length,
        filters: filtersSummary,
        dateRange: {
            from: dateRange.from ? new Date(dateRange.from).toISOString() : null,
            to: dateRange.to ? new Date(dateRange.to).toISOString() : null
        },
        initiatedBy: actor,
        integrityNote: INTEGRITY_NOTE,
        privacyNotice: 'Raw IP addresses, passwords, raw session cookies, and auth tokens are excluded. IP geolocation fields are approximate estimates.'
    };

    let content = '';
    let contentType = 'application/json; charset=utf-8';
    if (safeFormat === 'csv') {
        content = buildCsvExport(records);
        contentType = 'text/csv; charset=utf-8';
    } else {
        content = JSON.stringify({
            manifest: manifestBase,
            events: records
        }, null, 2);
    }

    const sha256 = sha256Hex(content);
    const byteSize = Buffer.byteLength(content, 'utf8');

    const storedManifest = await GoodbyeEvidence.create({
        evidenceId,
        recordType: 'export',
        status: 'recorded',
        format: safeFormat,
        sha256,
        byteSize,
        recordCount: records.length,
        filters: filtersSummary,
        dateRange: {
            from: dateRange.from ? new Date(dateRange.from) : null,
            to: dateRange.to ? new Date(dateRange.to) : null
        },
        collectionTimestamp,
        earliestEventAt,
        latestEventAt,
        filename,
        integrityNote: INTEGRITY_NOTE,
        initiatedBy: actor,
        initiatedById: actorId,
        auditTrail: [{
            action: 'EXPORT_CREATED',
            actor,
            actorId,
            timestamp: collectionTimestamp,
            note: `Exported ${records.length} record(s) as ${safeFormat.toUpperCase()} (${byteSize} bytes).`
        }]
    });

    return {
        content,
        contentType,
        filename,
        sha256,
        manifest: {
            ...manifestBase,
            sha256,
            byteSize,
            _id: storedManifest._id
        }
    };
}

/**
 * Verifies a previously exported file or SHA-256 digest against the stored manifest.
 */
async function verifyEvidenceExport({ evidenceId, providedHash = null, fileContent = null, adminUser = null } = {}) {
    const cleanId = String(evidenceId || '').trim();
    if (!cleanId) {
        return { ok: false, status: 400, error: 'evidenceId is required.' };
    }
    const manifest = await GoodbyeEvidence.findOne({ evidenceId: cleanId, recordType: 'export' });
    if (!manifest) {
        return { ok: false, status: 404, error: `Evidence manifest '${cleanId}' not found.` };
    }

    const computedHash = fileContent !== null && fileContent !== undefined && String(fileContent).length > 0
        ? sha256Hex(fileContent)
        : (providedHash ? String(providedHash).trim().toLowerCase() : '');

    if (!/^[a-f0-9]{64}$/.test(computedHash)) {
        return { ok: false, status: 400, error: 'Provide either exported file contents or a valid 64-character hex SHA-256 hash.' };
    }

    const expected = String(manifest.sha256 || '').toLowerCase();
    const bufA = Buffer.from(computedHash, 'hex');
    const bufB = Buffer.from(expected, 'hex');
    const match = bufA.length === 32 && bufB.length === 32 && crypto.timingSafeEqual(bufA, bufB);

    const actor = adminUser ? (adminUser.username || 'admin') : 'system';
    const actorId = adminUser && adminUser._id ? adminUser._id : null;
    await GoodbyeEvidence.findByIdAndUpdate(manifest._id, {
        $push: {
            auditTrail: {
                action: match ? 'VERIFY_MATCH' : 'VERIFY_MISMATCH',
                actor,
                actorId,
                timestamp: new Date(),
                note: match ? 'Provided SHA-256 matched stored manifest.' : 'Provided SHA-256 did NOT match stored manifest.'
            }
        }
    });

    return {
        ok: true,
        verified: match,
        evidenceId: manifest.evidenceId,
        expectedSha256: expected,
        computedSha256: computedHash,
        format: manifest.format,
        recordCount: manifest.recordCount,
        collectionTimestamp: manifest.collectionTimestamp,
        integrityNote: INTEGRITY_NOTE
    };
}

/**
 * Places a preservation hold on selected visit IDs or filter criteria so ordinary
 * retention cleanup cannot delete them.
 */
async function createPreservationHold({ visitIds = [], filter = null, reason = '', dateRange = {}, adminUser = null } = {}) {
    const cleanReason = String(reason || '').trim().slice(0, 1000);
    if (cleanReason.length < 3) {
        return { ok: false, status: 400, error: 'A clear preservation reason (at least 3 characters) is required.' };
    }

    let matchFilter = null;
    const validIds = Array.isArray(visitIds)
        ? visitIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id))
        : [];

    if (validIds.length > 0) {
        matchFilter = { _id: { $in: validIds } };
    } else if (filter && Object.keys(filter).length > 0) {
        matchFilter = filter;
    } else {
        return { ok: false, status: 400, error: 'Select specific visit records or specify a date range/filter to place on hold.' };
    }

    const targets = await GoodbyeVisit.find(matchFilter).limit(5000);
    if (!targets || targets.length === 0) {
        return { ok: false, status: 404, error: 'No matching visit records found for preservation hold.' };
    }

    const holdId = generateEvidenceId('HLD');
    const now = new Date();
    const actor = adminUser ? (adminUser.username || adminUser.displayName || 'admin') : 'system';
    const actorId = adminUser && adminUser._id ? adminUser._id : null;
    const affectedIds = targets.map(t => String(t._id));

    await GoodbyeVisit.updateMany(
        { _id: { $in: targets.map(t => t._id) } },
        {
            $set: {
                preservationHold: true,
                holdId,
                holdReason: cleanReason,
                heldAt: now,
                heldBy: actor
            }
        }
    );

    const hold = await GoodbyeEvidence.create({
        evidenceId: holdId,
        recordType: 'hold',
        status: 'active',
        reason: cleanReason,
        affectedVisitIds: affectedIds,
        affectedCount: affectedIds.length,
        dateRange: {
            from: dateRange.from ? new Date(dateRange.from) : null,
            to: dateRange.to ? new Date(dateRange.to) : null
        },
        placedBy: actor,
        placedById: actorId,
        placedAt: now,
        initiatedBy: actor,
        initiatedById: actorId,
        auditTrail: [{
            action: 'HOLD_PLACED',
            actor,
            actorId,
            timestamp: now,
            note: `Placed preservation hold on ${affectedIds.length} record(s): ${cleanReason}`
        }]
    });

    return { ok: true, hold };
}

/**
 * Releases an active preservation hold and unmarks visits that are not covered
 * by any other active preservation hold.
 */
async function releasePreservationHold({ holdId, releaseNote = '', adminUser = null } = {}) {
    const cleanId = String(holdId || '').trim();
    const hold = await GoodbyeEvidence.findOne({ evidenceId: cleanId, recordType: 'hold' });
    if (!hold) {
        return { ok: false, status: 404, error: `Preservation hold '${cleanId}' not found.` };
    }
    if (hold.status === 'released') {
        return { ok: false, status: 409, error: 'This preservation hold has already been released.' };
    }

    const now = new Date();
    const actor = adminUser ? (adminUser.username || adminUser.displayName || 'admin') : 'system';
    const actorId = adminUser && adminUser._id ? adminUser._id : null;
    const cleanNote = String(releaseNote || '').trim().slice(0, 500) || 'Hold released by administrator.';

    // Check which visit IDs remain covered by any other active hold
    const otherActiveHolds = await GoodbyeEvidence.find({
        recordType: 'hold',
        status: 'active',
        evidenceId: { $ne: cleanId }
    });
    const stillHeldSet = new Set();
    for (const h of otherActiveHolds || []) {
        for (const vid of (h.affectedVisitIds || [])) stillHeldSet.add(String(vid));
    }

    const releasableIds = (hold.affectedVisitIds || [])
        .filter(id => !stillHeldSet.has(String(id)) && mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id));

    if (releasableIds.length > 0) {
        await GoodbyeVisit.updateMany(
            { _id: { $in: releasableIds } },
            {
                $set: {
                    preservationHold: false,
                    holdId: null,
                    holdReason: null,
                    heldAt: null,
                    heldBy: null
                }
            }
        );
    }

    const updatedTrail = [
        ...(Array.isArray(hold.auditTrail) ? hold.auditTrail : []),
        {
            action: 'HOLD_RELEASED',
            actor,
            actorId,
            timestamp: now,
            note: `${cleanNote} (${releasableIds.length} record(s) released from hold.)`
        }
    ];

    const updatedHold = await GoodbyeEvidence.findByIdAndUpdate(
        hold._id,
        {
            $set: {
                status: 'released',
                releasedBy: actor,
                releasedById: actorId,
                releasedAt: now,
                releaseNote: cleanNote,
                auditTrail: updatedTrail
            }
        },
        { new: true }
    );

    return { ok: true, hold: updatedHold, releasedRecordCount: releasableIds.length };
}

async function listEvidenceRecords({ limit = 100 } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
    const [exports, holds, heldVisitCount] = await Promise.all([
        GoodbyeEvidence.find({ recordType: 'export' }).sort({ createdAt: -1 }).limit(safeLimit),
        GoodbyeEvidence.find({ recordType: 'hold' }).sort({ createdAt: -1 }).limit(safeLimit),
        GoodbyeVisit.countDocuments({ preservationHold: true })
    ]);
    return {
        exports: (exports || []).map(e => ({
            _id: e._id,
            evidenceId: e.evidenceId,
            format: e.format,
            sha256: e.sha256,
            byteSize: e.byteSize || 0,
            recordCount: e.recordCount || 0,
            filters: e.filters || {},
            dateRange: e.dateRange || {},
            collectionTimestamp: e.collectionTimestamp,
            earliestEventAt: e.earliestEventAt,
            latestEventAt: e.latestEventAt,
            filename: e.filename,
            initiatedBy: e.initiatedBy,
            integrityNote: e.integrityNote,
            auditTrail: e.auditTrail || []
        })),
        holds: (holds || []).map(h => ({
            _id: h._id,
            evidenceId: h.evidenceId,
            status: h.status,
            reason: h.reason,
            affectedCount: h.affectedCount || 0,
            dateRange: h.dateRange || {},
            placedBy: h.placedBy,
            placedAt: h.placedAt,
            releasedBy: h.releasedBy,
            releasedAt: h.releasedAt,
            releaseNote: h.releaseNote,
            auditTrail: h.auditTrail || []
        })),
        activeHoldsCount: (holds || []).filter(h => h.status === 'active').length,
        heldVisitCount: heldVisitCount || 0,
        integrityNote: INTEGRITY_NOTE
    };
}

/**
 * Fetches deletion history & administrative access history from the existing AuditLog collection.
 */
async function getPrivacyAuditHistory({ limit = 50 } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const allLogs = await AuditLog.find({}).sort({ timestamp: -1 }).limit(300);
    const logs = Array.isArray(allLogs) ? allLogs : [];

    const deletionActions = new Set([
        'DELETE_GOODBYE_VISIT',
        'BULK_DELETE_GOODBYE_VISITS',
        'PURGE_EXPIRED_GOODBYE_VISITS',
        'DELETE_GOODBYE_COMMENT',
        'DELETE_GOODBYE_PROGRESS'
    ]);
    const goodbyeRelevant = (l) => /GOODBYE/i.test(String(l.action || '')) || /goodbye/i.test(String(l.target || ''));

    const formatLog = (l) => ({
        _id: l._id,
        admin: l.admin,
        action: l.action,
        target: l.target,
        oldValue: l.oldValue,
        newValue: l.newValue,
        result: l.result,
        browser: l.browser || null,
        os: l.os || null,
        timestamp: l.timestamp || l.createdAt
    });

    return {
        deletionHistory: logs.filter(l => deletionActions.has(l.action)).slice(0, safeLimit).map(formatLog),
        adminAccessHistory: logs.filter(goodbyeRelevant).slice(0, safeLimit).map(formatLog)
    };
}

module.exports = {
    INTEGRITY_NOTE,
    generateEvidenceId,
    sha256Hex,
    serializeVisitForExport,
    buildCsvExport,
    createEvidenceExport,
    verifyEvidenceExport,
    createPreservationHold,
    releasePreservationHold,
    listEvidenceRecords,
    getPrivacyAuditHistory
};
