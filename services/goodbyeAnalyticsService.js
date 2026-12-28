const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeComment = require('../models/goodbyeComment');
const GoodbyeReadingProgress = require('../models/goodbyeReadingProgress');
const GoodbyeAnalyticsConfig = require('../models/goodbyeAnalyticsConfig');
const GoodbyeEvidence = require('../models/goodbyeEvidence');
const {
    extractClientIp,
    truncateIp,
    computeVisitorHash,
    computeVisitorKey,
    computeSessionRef,
    normalizeBrowserCategory,
    parseDeviceAndBrowser,
    lookupIpGeolocation,
    countryCodeToFlag,
    getCountryCoordinates,
    normalizeCountryCode
} = require('./geoService');

let lastAutoPurgeAt = 0;
const AUTO_PURGE_INTERVAL_MS = 60 * 60 * 1000; // Run at most once per hour automatically
const MAX_SCAN_LIMIT = 5000; // Bounded serverless safety cap
const BROWSER_CATEGORIES = ['Chrome', 'Safari', 'Firefox', 'Edge', 'Other', 'Unknown'];
const DEVICE_CATEGORIES = ['desktop', 'tablet', 'mobile', 'unknown'];

function getDefaultRetentionDays() {
    const envVal = Number(process.env.GOODBYE_ANALYTICS_RETENTION_DAYS);
    return Number.isFinite(envVal) && envVal >= 0 ? Math.floor(envVal) : 90;
}

function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseDateSafe(val, endOfDay = false) {
    if (!val || typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    let d;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        d = new Date(endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`);
    } else {
        d = new Date(trimmed);
    }
    if (Number.isNaN(d.getTime())) return null;
    return d;
}

async function getAnalyticsConfig() {
    let cfg = await GoodbyeAnalyticsConfig.findOne({ key: 'default' });
    if (!cfg) {
        cfg = await GoodbyeAnalyticsConfig.create({
            key: 'default',
            retentionDays: getDefaultRetentionDays(),
            lastPurgeAt: null,
            lastPurgeCount: 0,
            updatedBy: 'system'
        });
    }
    return cfg;
}

/**
 * Purges expired visit analytics records while strictly skipping any record
 * covered by an active preservation hold.
 */
async function purgeExpiredVisits({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastAutoPurgeAt < AUTO_PURGE_INTERVAL_MS) {
        return { purgedCount: 0, skippedHeldCount: 0, skipped: true };
    }

    const cfg = await getAnalyticsConfig();
    const retentionDays = Number(cfg.retentionDays);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
        lastAutoPurgeAt = now;
        return { purgedCount: 0, skippedHeldCount: 0, skipped: true, retentionDays: 0 };
    }

    const cutoff = new Date(now - retentionDays * 24 * 60 * 60 * 1000);
    const skippedHeldCount = await GoodbyeVisit.countDocuments({
        visitedAt: { $lt: cutoff },
        preservationHold: true
    });
    const result = await GoodbyeVisit.deleteMany({
        visitedAt: { $lt: cutoff },
        preservationHold: { $ne: true }
    });
    const purgedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : 0;

    cfg.lastPurgeAt = new Date(now);
    cfg.lastPurgeCount = purgedCount;
    if (typeof cfg.save === 'function') {
        await cfg.save();
    }
    lastAutoPurgeAt = now;

    return { purgedCount, skippedHeldCount, skipped: false, retentionDays, cutoff };
}

function sanitizePagePath(rawPath) {
    const str = String(rawPath || '/goodbye').trim();
    if (!str.startsWith('/goodbye')) {
        return '/goodbye';
    }
    return str.slice(0, 120);
}

/**
 * Records a visit to /goodbye in the separate GoodbyeVisit collection.
 * - Never stores raw full IP addresses or uses browser fingerprinting.
 * - Never trusts arbitrary visitor-supplied IP overrides; strictly uses
 *   `extractClientIp(req)` backed by Vercel/Express trust proxy settings.
 * - Captures conflicting geolocation observations transparently when prior
 *   records from the same sessionRef or network reference disagree.
 * - Never throws out to caller if logging fails.
 */
async function recordGoodbyeVisit(req, {
    pagePath = '/goodbye',
    dobVerifiedLogin = false,
    httpStatus = 200,
    geoOptions = {}
} = {}) {
    try {
        // Best-effort periodic retention cleanup (skips preservation-held records)
        purgeExpiredVisits({ force: false }).catch(() => {});

        const rawIp = extractClientIp(req);
        const { truncatedIp, ipVersion } = truncateIp(rawIp);
        const geo = await lookupIpGeolocation(rawIp, req, geoOptions);
        const { deviceType, browserType } = parseDeviceAndBrowser(req && req.headers ? req.headers['user-agent'] : '');

        const isAccountLoggedIn = Boolean(req && req.isAuthenticated && req.isAuthenticated() && req.user);
        const isLoggedIn = isAccountLoggedIn || Boolean(dobVerifiedLogin);
        const userId = isAccountLoggedIn && req.user._id ? req.user._id : null;
        const readerUsername = (req && req.session && req.session.goodbyeReaderUsername)
            ? String(req.session.goodbyeReaderUsername).slice(0, 80)
            : null;
        const username = readerUsername
            ? readerUsername
            : (isAccountLoggedIn
                ? String(req.user.username || req.user.displayName || 'User').slice(0, 80)
                : (dobVerifiedLogin ? 'DOB Verified' : null));
        const sessionId = (req && (req.sessionID || (req.session && req.session.id))) || '';

        const now = new Date();
        const visitorHash = computeVisitorHash({
            truncatedIp,
            userId: userId ? String(userId) : null,
            sessionId,
            now
        });
        const visitorKey = computeVisitorKey(req);
        const sessionRef = computeSessionRef(req);
        const safePage = sanitizePagePath(pagePath);
        const requestMethod = req && req.method ? String(req.method).toUpperCase().slice(0, 10) : 'GET';
        const networkRange = truncatedIp && truncatedIp !== 'Unknown' ? truncatedIp : null;

        // Check whether this sessionRef has a prior visit (returning vs new session)
        let isReturningSession = null;
        if (sessionRef) {
            const priorCount = await GoodbyeVisit.countDocuments({ sessionRef });
            isReturningSession = priorCount > 0;
        }

        // Detect disagreement against recent records for the same network range (transparent conflict tracking)
        let geoStatus = geo.countryCode ? 'estimated' : 'unavailable';
        let geoObservations = undefined;
        if (geo.countryCode) {
            const currentObs = {
                provider: geo.geoSource || 'unavailable',
                countryCode: geo.countryCode || null,
                country: geo.country || 'Unknown',
                region: geo.region || null,
                city: geo.city || null,
                observedAt: now
            };
            const priorQuery = networkRange
                ? { truncatedIp: networkRange }
                : (sessionRef ? { sessionRef } : null);
            if (priorQuery) {
                const priorVisits = await GoodbyeVisit.find(priorQuery).sort({ visitedAt: -1 }).limit(10);
                const conflictFound = (priorVisits || []).find(pv => {
                    if (!pv.countryCode) return false;
                    const diffCountry = String(pv.countryCode).toUpperCase() !== String(geo.countryCode).toUpperCase();
                    const diffRegion = Boolean(pv.region && geo.region && pv.region.toLowerCase() !== geo.region.toLowerCase());
                    const diffCity = Boolean(pv.city && geo.city && pv.city.toLowerCase() !== geo.city.toLowerCase());
                    return diffCountry || diffRegion || diffCity;
                });
                if (conflictFound) {
                    geoStatus = 'conflicting';
                    geoObservations = [
                        {
                            provider: conflictFound.geoSource || 'unknown',
                            countryCode: conflictFound.countryCode || null,
                            country: conflictFound.country || 'Unknown',
                            region: conflictFound.region || null,
                            city: conflictFound.city || null,
                            observedAt: conflictFound.visitedAt || now
                        },
                        currentObs
                    ];
                }
            }
        }

        const visit = await GoodbyeVisit.create({
            visitorHash,
            visitorKey,
            sessionRef,
            isReturningSession,
            truncatedIp,
            networkRange,
            ipVersion,
            ispOrg: geo.ispOrg || null,
            asn: geo.asn || null,
            country: geo.country || 'Unknown',
            countryCode: geo.countryCode || null,
            region: geo.region || null,
            city: geo.city || null,
            timezone: geo.timezone || null,
            geoSource: geo.geoSource || 'unavailable',
            geoStatus,
            geoObservations,
            deviceType,
            browserType,
            requestPath: safePage,
            requestMethod,
            httpStatus: Number.isFinite(Number(httpStatus)) ? Number(httpStatus) : null,
            loginStatus: isLoggedIn ? 'logged_in' : 'guest',
            userId,
            username,
            pagesVisited: [safePage],
            visitedAt: now,
            lastSeenAt: now
        });

        return { visit, visitorKey, sessionRef };
    } catch (err) {
        console.error('[GoodbyeAnalytics] Safe visit logging failure:', err.message);
        return { visit: null, visitorKey: computeVisitorKey(req), sessionRef: computeSessionRef(req) };
    }
}

/**
 * Appends a logical page/section path to the visitor's most recent GoodbyeVisit record.
 */
async function appendPageVisited(visitorKey, pagePath) {
    if (!visitorKey) return;
    try {
        const safePage = sanitizePagePath(pagePath);
        const latest = await GoodbyeVisit.find({ visitorKey }).sort({ visitedAt: -1 }).limit(1);
        const visit = Array.isArray(latest) && latest.length > 0 ? latest[0] : null;
        if (!visit) return;

        await GoodbyeVisit.findByIdAndUpdate(
            visit._id,
            {
                $addToSet: { pagesVisited: safePage },
                $set: { lastSeenAt: new Date() }
            },
            { new: true }
        );
    } catch (_) {
        // Logging failures must never break visitor navigation
    }
}

/**
 * Builds a validated MongoDB filter & normalized summary from query parameters.
 * Enforces date-range bounds and ReDoS-safe regex escaping.
 */
function buildVisitFilter(params = {}) {
    const clauses = [];
    const applied = {};
    let dateFrom = null;
    let dateTo = null;
    let periodMs = null;

    if (params.countryCode) {
        const raw = String(params.countryCode).trim().toUpperCase();
        if (raw === 'UNKNOWN') {
            clauses.push({ country: 'Unknown' });
            applied.countryCode = 'UNKNOWN';
        } else {
            const normalized = normalizeCountryCode(raw);
            if (normalized) {
                clauses.push({ countryCode: normalized });
                applied.countryCode = normalized;
            }
        }
    }

    if (params.region && String(params.region).trim()) {
        const cleanRegion = String(params.region).trim().slice(0, 80);
        clauses.push({ region: { $regex: escapeRegExp(cleanRegion), $options: 'i' } });
        applied.region = cleanRegion;
    }

    if (params.deviceType) {
        const d = String(params.deviceType).trim().toLowerCase();
        if (DEVICE_CATEGORIES.includes(d)) {
            clauses.push({ deviceType: d });
            applied.deviceType = d;
        }
    }

    if (params.browser) {
        const b = String(params.browser).trim();
        const lower = b.toLowerCase();
        if (lower === 'chrome') {
            clauses.push({ browserType: { $regex: '^chrome$', $options: 'i' } });
            applied.browser = 'Chrome';
        } else if (lower === 'safari') {
            clauses.push({ browserType: { $regex: '^safari$', $options: 'i' } });
            applied.browser = 'Safari';
        } else if (lower === 'firefox') {
            clauses.push({ browserType: { $regex: '^firefox$', $options: 'i' } });
            applied.browser = 'Firefox';
        } else if (lower === 'edge') {
            clauses.push({ browserType: { $regex: '^edge$', $options: 'i' } });
            applied.browser = 'Edge';
        } else if (lower === 'unknown') {
            clauses.push({ $or: [{ browserType: { $regex: '^unknown$', $options: 'i' } }, { browserType: null }] });
            applied.browser = 'Unknown';
        } else if (lower === 'other') {
            clauses.push({ browserType: { $nin: ['Chrome', 'Safari', 'Firefox', 'Edge', 'Unknown', 'chrome', 'safari', 'firefox', 'edge', 'unknown'] } });
            applied.browser = 'Other';
        }
    }

    const authParam = params.loginStatus || params.authStatus;
    if (authParam) {
        const s = String(authParam).trim().toLowerCase();
        if (['logged_in', 'authenticated', 'auth'].includes(s)) {
            clauses.push({ loginStatus: 'logged_in' });
            applied.loginStatus = 'logged_in';
        } else if (s === 'guest') {
            clauses.push({ loginStatus: 'guest' });
            applied.loginStatus = 'guest';
        }
    }

    if (params.visitorType) {
        const vt = String(params.visitorType).trim().toLowerCase();
        if (vt === 'account') {
            clauses.push({ loginStatus: 'logged_in', userId: { $ne: null } });
            applied.visitorType = 'account';
        } else if (vt === 'dob_verified') {
            clauses.push({ loginStatus: 'logged_in', username: 'DOB Verified' });
            applied.visitorType = 'dob_verified';
        } else if (vt === 'guest') {
            clauses.push({ loginStatus: 'guest' });
            applied.visitorType = 'guest';
        }
    }

    if (params.sessionStatus) {
        const ss = String(params.sessionStatus).trim().toLowerCase();
        if (ss === 'returning') {
            clauses.push({ isReturningSession: true });
            applied.sessionStatus = 'returning';
        } else if (ss === 'new') {
            clauses.push({ isReturningSession: false });
            applied.sessionStatus = 'new';
        } else if (ss === 'incomplete') {
            clauses.push({ sessionRef: null });
            applied.sessionStatus = 'incomplete';
        }
    }

    if (params.networkRef && String(params.networkRef).trim()) {
        const cleanNet = String(params.networkRef).trim().slice(0, 64);
        clauses.push({
            $or: [
                { truncatedIp: { $regex: escapeRegExp(cleanNet), $options: 'i' } },
                { networkRange: { $regex: escapeRegExp(cleanNet), $options: 'i' } }
            ]
        });
        applied.networkRef = cleanNet;
    }

    if (params.sessionRef && String(params.sessionRef).trim()) {
        const cleanSess = String(params.sessionRef).trim().slice(0, 64);
        clauses.push({
            $or: [
                { sessionRef: { $regex: escapeRegExp(cleanSess), $options: 'i' } },
                { visitorKey: { $regex: escapeRegExp(cleanSess), $options: 'i' } }
            ]
        });
        applied.sessionRef = cleanSess;
    }

    if (params.holdOnly === 'true' || params.holdOnly === true) {
        clauses.push({ preservationHold: true });
        applied.holdOnly = true;
    }

    const parsedFrom = parseDateSafe(params.from, false);
    const parsedTo = parseDateSafe(params.to, true);
    const numericDays = Number(params.days);

    if (parsedFrom || parsedTo) {
        // Bound date span to max 3650 days
        const range = {};
        if (parsedFrom) {
            dateFrom = parsedFrom;
            range.$gte = parsedFrom;
            applied.from = parsedFrom.toISOString().slice(0, 10);
        }
        if (parsedTo) {
            dateTo = parsedTo;
            range.$lte = parsedTo;
            applied.to = parsedTo.toISOString().slice(0, 10);
        }
        if (dateFrom && dateTo && dateTo >= dateFrom) {
            periodMs = Math.min(3650 * 24 * 60 * 60 * 1000, dateTo.getTime() - dateFrom.getTime());
        }
        clauses.push({ visitedAt: range });
    } else if (Number.isFinite(numericDays) && numericDays > 0) {
        const clampedDays = Math.min(3650, Math.floor(numericDays));
        const now = Date.now();
        periodMs = clampedDays * 24 * 60 * 60 * 1000;
        dateFrom = new Date(now - periodMs);
        dateTo = new Date(now);
        clauses.push({ visitedAt: { $gte: dateFrom, $lte: dateTo } });
        applied.days = clampedDays;
    }

    const filter = clauses.length === 0 ? {} : (clauses.length === 1 ? clauses[0] : { $and: clauses });
    // Build base filter without date range (for computing previous equivalent period)
    const nonDateClauses = clauses.filter(c => !Object.prototype.hasOwnProperty.call(c, 'visitedAt'));
    const baseFilterNoDate = nonDateClauses.length === 0 ? {} : (nonDateClauses.length === 1 ? nonDateClauses[0] : { $and: nonDateClauses });

    return {
        filter,
        baseFilterNoDate,
        applied,
        dateRange: { from: dateFrom, to: dateTo },
        periodMs
    };
}

/**
 * Helper to identify the effective session identifier for session metrics.
 * Returns { id, incomplete } so legacy docs lacking sessionRef are explicitly flagged.
 */
function getEffectiveSessionId(v) {
    if (v.sessionRef) return { id: v.sessionRef, incomplete: false };
    if (v.visitorKey) return { id: `legacy:${v.visitorKey}`, incomplete: true };
    return { id: null, incomplete: true };
}

/**
 * Helper to detect geolocation conflicts across records sharing a network ref
 * or session ref (e.g., Tashkent vs Andijan — NEVER silently collapsed!).
 */
function detectGeoConflicts(visits) {
    const byNetwork = new Map();
    const bySession = new Map();

    const addEntry = (map, key, v) => {
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(v);
    };

    for (const v of visits) {
        const netKey = v.networkRange || (v.truncatedIp && v.truncatedIp !== 'Unknown' ? v.truncatedIp : null);
        if (netKey) addEntry(byNetwork, netKey, v);
        if (v.sessionRef) addEntry(bySession, v.sessionRef, v);
    }

    const summarizeGroup = (scope, scopeKey, groupVisits) => {
        const locations = new Map();
        const providers = new Set();

        const recordLocation = (countryCode, country, region, city, source, ts) => {
            const code = normalizeCountryCode(countryCode);
            const cName = code ? (country || code) : (country || 'Unknown');
            if (!code && !region && !city) return;
            const locKey = `${code || '??'}|${(region || '').toLowerCase()}|${(city || '').toLowerCase()}`;
            if (!locations.has(locKey)) {
                locations.set(locKey, {
                    countryCode: code,
                    country: cName,
                    region: region || null,
                    city: city || null,
                    label: [city, region, cName].filter(Boolean).join(', '),
                    count: 0,
                    providers: new Set(),
                    firstSeenAt: ts,
                    lastSeenAt: ts
                });
            }
            const item = locations.get(locKey);
            item.count++;
            if (source) {
                item.providers.add(source);
                providers.add(source);
            }
            if (ts && (!item.firstSeenAt || new Date(ts) < new Date(item.firstSeenAt))) item.firstSeenAt = ts;
            if (ts && (!item.lastSeenAt || new Date(ts) > new Date(item.lastSeenAt))) item.lastSeenAt = ts;
        };

        for (const v of groupVisits) {
            recordLocation(v.countryCode, v.country, v.region, v.city, v.geoSource, v.visitedAt);
            if (Array.isArray(v.geoObservations)) {
                for (const obs of v.geoObservations) {
                    recordLocation(obs.countryCode, obs.country, obs.region, obs.city, obs.provider, obs.observedAt || v.visitedAt);
                }
            }
        }

        const distinctCities = new Set();
        const distinctRegions = new Set();
        const distinctCountries = new Set();
        for (const loc of locations.values()) {
            if (loc.countryCode) distinctCountries.add(loc.countryCode);
            if (loc.region) distinctRegions.add(loc.region.toLowerCase());
            if (loc.city) distinctCities.add(loc.city.toLowerCase());
        }

        if (distinctCountries.size > 1 || distinctRegions.size > 1 || distinctCities.size > 1) {
            return {
                scope,
                key: scopeKey,
                conflictType: distinctCountries.size > 1 ? 'country_mismatch' : (distinctRegions.size > 1 ? 'region_mismatch' : 'city_mismatch'),
                distinctLocations: Array.from(locations.values()).map(l => ({
                    ...l,
                    providers: Array.from(l.providers)
                })).sort((a, b) => b.count - a.count),
                providers: Array.from(providers),
                recordCount: groupVisits.length,
                warning: `Conflicting geolocation estimates observed for this ${scope === 'network' ? 'network reference' : 'session reference'}. Do not treat any single city/region estimate as verified.`
            };
        }
        return null;
    };

    const conflicts = [];
    for (const [k, list] of byNetwork.entries()) {
        const c = summarizeGroup('network', k, list);
        if (c) conflicts.push(c);
    }
    for (const [k, list] of bySession.entries()) {
        const c = summarizeGroup('session', k, list);
        if (c) conflicts.push(c);
    }
    return conflicts;
}

/**
 * Computes delta comparing current vs previous equivalent period metrics.
 * Never fabricates baselines when historical data does not exist.
 */
function calcDelta(current, previous, hasPrevData) {
    if (!hasPrevData) return { current, previous: null, delta: null, percentChange: null, available: false };
    const delta = current - previous;
    const percentChange = previous === 0
        ? (current > 0 ? null : 0)
        : Math.round((delta / previous) * 1000) / 10;
    return { current, previous, delta, percentChange, available: true };
}

/**
 * Computes lightweight KPI/device/browser totals for an arbitrary visit list.
 */
function computeSimpleStats(visits) {
    const sessionVisits = new Map();
    let loggedIn = 0;
    let guest = 0;
    const countries = new Set();
    const devices = { desktop: 0, tablet: 0, mobile: 0, unknown: 0 };
    const browsers = { Chrome: 0, Safari: 0, Firefox: 0, Edge: 0, Other: 0, Unknown: 0 };

    for (const v of visits) {
        if (v.loginStatus === 'logged_in') loggedIn++;
        else guest++;
        const code = normalizeCountryCode(v.countryCode);
        if (code) countries.add(code);
        const eff = getEffectiveSessionId(v);
        if (eff.id) sessionVisits.set(eff.id, (sessionVisits.get(eff.id) || 0) + 1);
        const dk = DEVICE_CATEGORIES.includes(v.deviceType) ? v.deviceType : 'unknown';
        devices[dk]++;
        const bk = normalizeBrowserCategory(v.browserType);
        browsers[bk]++;
    }

    let returningSessions = 0;
    let newSessions = 0;
    for (const count of sessionVisits.values()) {
        if (count > 1) returningSessions++;
        else newSessions++;
    }

    return {
        totalVisits: visits.length,
        uniqueSessions: sessionVisits.size,
        countriesCount: countries.size,
        loggedInVisits: loggedIn,
        guestVisits: guest,
        returningSessions,
        newSessions,
        devices,
        browsers
    };
}

/**
 * Builds the comprehensive forensic Geographic Analytics payload for /goodbye/admin.
 * Reuses existing GoodbyeVisit collection with bounded serverless-safe queries.
 */
async function buildGeographicAnalytics(params = {}) {
    await purgeExpiredVisits({ force: false }).catch(() => {});

    const { filter, baseFilterNoDate, applied, dateRange, periodMs } = buildVisitFilter(params);
    const sortDir = String(params.sort || 'newest').toLowerCase() === 'oldest' ? 1 : -1;
    const pageSize = Math.min(100, Math.max(5, Number(params.pageSize || params.limit) || 25));
    const page = Math.max(1, Number(params.page) || 1);

    const [totalMatchedCount, rawVisits, config, heldVisitCount, activeHoldsCount] = await Promise.all([
        GoodbyeVisit.countDocuments(filter),
        GoodbyeVisit.find(filter).sort({ visitedAt: -1 }).limit(MAX_SCAN_LIMIT),
        getAnalyticsConfig(),
        GoodbyeVisit.countDocuments({ preservationHold: true }),
        GoodbyeEvidence.countDocuments({ recordType: 'hold', status: 'active' })
    ]);

    const visits = Array.isArray(rawVisits) ? rawVisits : [];
    const totalVisits = visits.length;
    const truncated = totalMatchedCount > MAX_SCAN_LIMIT;

    // Optional previous equivalent period comparison
    let prevStats = null;
    let hasPrevData = false;
    if (periodMs && periodMs > 0 && dateRange.from) {
        const prevFrom = new Date(dateRange.from.getTime() - periodMs);
        const prevTo = new Date(dateRange.from.getTime() - 1);
        const prevFilter = Object.keys(baseFilterNoDate).length > 0
            ? { $and: [baseFilterNoDate, { visitedAt: { $gte: prevFrom, $lte: prevTo } }] }
            : { visitedAt: { $gte: prevFrom, $lte: prevTo } };
        const prevVisits = await GoodbyeVisit.find(prevFilter).limit(MAX_SCAN_LIMIT);
        if (Array.isArray(prevVisits) && prevVisits.length > 0) {
            hasPrevData = true;
            prevStats = computeSimpleStats(prevVisits);
        }
    }

    // Track conflicts transparently (never silently merge conflicting cities/regions!)
    const geoConflicts = detectGeoConflicts(visits);
    const conflictByNetwork = new Map();
    const conflictBySession = new Map();
    for (const c of geoConflicts) {
        if (c.scope === 'network') conflictByNetwork.set(c.key, c);
        else conflictBySession.set(c.key, c);
    }

    // Aggregate overview, country, network, device, browser, and session metrics
    const uniqueVisitorHashes = new Set();
    const uniqueNetworkRefs = new Set();
    const sessionMap = new Map();
    const countryMap = new Map();
    const networkMap = new Map();
    const deviceBreakdown = { desktop: 0, tablet: 0, mobile: 0, unknown: 0 };
    const browserCategoryMap = { Chrome: 0, Safari: 0, Firefox: 0, Edge: 0, Other: 0, Unknown: 0 };
    const deviceByCountry = new Map();
    const browserByCountry = new Map();
    const providerBreakdown = new Map();

    let unknownVisits = 0;
    let loggedInVisits = 0;
    let guestVisits = 0;
    let incompleteSessionRecords = 0;
    let freshestEventAt = null;
    let oldestEventAt = null;

    for (const v of visits) {
        const visitedDate = v.visitedAt ? new Date(v.visitedAt) : null;
        if (visitedDate && !Number.isNaN(visitedDate.getTime())) {
            if (!freshestEventAt || visitedDate > freshestEventAt) freshestEventAt = visitedDate;
            if (!oldestEventAt || visitedDate < oldestEventAt) oldestEventAt = visitedDate;
        }

        if (v.visitorHash) uniqueVisitorHashes.add(v.visitorHash);
        const netRef = v.networkRange || (v.truncatedIp && v.truncatedIp !== 'Unknown' ? v.truncatedIp : null);
        if (netRef) uniqueNetworkRefs.add(netRef);

        const isAuth = v.loginStatus === 'logged_in';
        if (isAuth) loggedInVisits++;
        else guestVisits++;

        const dKey = DEVICE_CATEGORIES.includes(v.deviceType) ? v.deviceType : 'unknown';
        deviceBreakdown[dKey]++;

        const bCat = normalizeBrowserCategory(v.browserType);
        browserCategoryMap[bCat] = (browserCategoryMap[bCat] || 0) + 1;

        const provKey = v.geoSource || 'unavailable';
        providerBreakdown.set(provKey, (providerBreakdown.get(provKey) || 0) + 1);

        const effSess = getEffectiveSessionId(v);
        if (effSess.incomplete) incompleteSessionRecords++;

        // Session aggregation
        if (effSess.id) {
            if (!sessionMap.has(effSess.id)) {
                sessionMap.set(effSess.id, {
                    sessionRef: v.sessionRef || null,
                    displayRef: v.sessionRef || (v.visitorKey ? `legacy_${String(v.visitorKey).slice(0, 12)}` : 'unknown'),
                    incompleteSessionRecord: effSess.incomplete,
                    visitCount: 0,
                    firstVisitAt: visitedDate,
                    lastVisitAt: visitedDate,
                    hasGuestVisit: false,
                    hasAuthVisit: false,
                    accountRefs: new Set(),
                    networkRefs: new Set(),
                    browsers: new Set(),
                    browserCategories: new Set(),
                    devices: new Set(),
                    pagesVisited: new Set(),
                    countries: new Set(),
                    conflictWarning: false
                });
            }
            const sb = sessionMap.get(effSess.id);
            sb.visitCount++;
            if (visitedDate) {
                if (!sb.firstVisitAt || visitedDate < sb.firstVisitAt) sb.firstVisitAt = visitedDate;
                if (!sb.lastVisitAt || visitedDate > sb.lastVisitAt) sb.lastVisitAt = visitedDate;
            }
            if (isAuth) {
                sb.hasAuthVisit = true;
                if (v.userId) sb.accountRefs.add(`acct_${String(v.userId).slice(-6)}`);
                else if (v.username) sb.accountRefs.add(String(v.username).slice(0, 40));
            } else {
                sb.hasGuestVisit = true;
            }
            if (netRef) sb.networkRefs.add(netRef);
            if (v.browserType) sb.browsers.add(v.browserType);
            sb.browserCategories.add(bCat);
            sb.devices.add(dKey);
            if (Array.isArray(v.pagesVisited)) v.pagesVisited.forEach(p => sb.pagesVisited.add(p));
            if (v.requestPath) sb.pagesVisited.add(v.requestPath);
            if (v.country) sb.countries.add(v.country);
            if (v.sessionRef && conflictBySession.has(v.sessionRef)) sb.conflictWarning = true;
            if (v.geoStatus === 'conflicting') sb.conflictWarning = true;
        }

        // Country aggregation
        const code = normalizeCountryCode(v.countryCode);
        const countryName = code ? (v.country || code) : 'Unknown';
        if (!code) unknownVisits++;

        const bucketKey = code || 'UNKNOWN';
        if (!countryMap.has(bucketKey)) {
            const coords = code ? getCountryCoordinates(code) : null;
            countryMap.set(bucketKey, {
                country: countryName,
                countryCode: code,
                flag: countryCodeToFlag(code),
                visits: 0,
                uniqueHashes: new Set(),
                networkRefs: new Set(),
                sessions: new Set(),
                authenticatedVisits: 0,
                guestVisits: 0,
                devices: { desktop: 0, tablet: 0, mobile: 0, unknown: 0 },
                browsers: { Chrome: 0, Safari: 0, Firefox: 0, Edge: 0, Other: 0, Unknown: 0 },
                firstVisitAt: visitedDate,
                lastVisitAt: visitedDate,
                lat: coords ? coords.lat : null,
                lon: coords ? coords.lon : null,
                regions: new Map(),
                cities: new Map(),
                citySupported: false,
                providers: new Set(),
                hasConflict: false
            });
        }
        const entry = countryMap.get(bucketKey);
        entry.visits++;
        if (v.visitorHash) entry.uniqueHashes.add(v.visitorHash);
        if (netRef) entry.networkRefs.add(netRef);
        if (effSess.id) entry.sessions.add(effSess.id);
        if (isAuth) entry.authenticatedVisits++;
        else entry.guestVisits++;
        entry.devices[dKey]++;
        entry.browsers[bCat]++;
        if (visitedDate) {
            if (!entry.firstVisitAt || visitedDate < entry.firstVisitAt) entry.firstVisitAt = visitedDate;
            if (!entry.lastVisitAt || visitedDate > entry.lastVisitAt) entry.lastVisitAt = visitedDate;
        }
        if (v.region) entry.regions.set(v.region, (entry.regions.get(v.region) || 0) + 1);
        if (v.city) {
            entry.cities.set(v.city, (entry.cities.get(v.city) || 0) + 1);
            entry.citySupported = true;
        }
        if (v.geoSource) entry.providers.add(v.geoSource);
        if (v.geoStatus === 'conflicting' || (netRef && conflictByNetwork.has(netRef))) {
            entry.hasConflict = true;
        }

        // Country-wise device & browser matrices
        if (!deviceByCountry.has(countryName)) deviceByCountry.set(countryName, { country: countryName, flag: countryCodeToFlag(code), desktop: 0, tablet: 0, mobile: 0, unknown: 0, total: 0 });
        const dc = deviceByCountry.get(countryName);
        dc[dKey]++; dc.total++;

        if (!browserByCountry.has(countryName)) browserByCountry.set(countryName, { country: countryName, flag: countryCodeToFlag(code), Chrome: 0, Safari: 0, Firefox: 0, Edge: 0, Other: 0, Unknown: 0, total: 0 });
        const bc = browserByCountry.get(countryName);
        bc[bCat]++; bc.total++;

        // Network analytics aggregation
        const netBucket = netRef || 'Unknown';
        if (!networkMap.has(netBucket)) {
            networkMap.set(netBucket, {
                networkRef: netBucket,
                networkRange: netRef,
                ipVersion: v.ipVersion || 'Unknown',
                ispOrgs: new Set(),
                asns: new Set(),
                countries: new Set(),
                regions: new Map(),
                cities: new Map(),
                firstObservedAt: visitedDate,
                lastObservedAt: visitedDate,
                requestCount: 0,
                sessions: new Set(),
                authenticatedCount: 0,
                guestCount: 0,
                providers: new Set(),
                hasConflict: false
            });
        }
        const nb = networkMap.get(netBucket);
        nb.requestCount++;
        if (v.ispOrg) nb.ispOrgs.add(v.ispOrg);
        if (v.asn) nb.asns.add(v.asn);
        if (v.country) nb.countries.add(v.country);
        if (v.region) nb.regions.set(v.region, (nb.regions.get(v.region) || 0) + 1);
        if (v.city) nb.cities.set(v.city, (nb.cities.get(v.city) || 0) + 1);
        if (effSess.id) nb.sessions.add(effSess.id);
        if (isAuth) nb.authenticatedCount++;
        else nb.guestCount++;
        if (v.geoSource) nb.providers.add(v.geoSource);
        if (visitedDate) {
            if (!nb.firstObservedAt || visitedDate < nb.firstObservedAt) nb.firstObservedAt = visitedDate;
            if (!nb.lastObservedAt || visitedDate > nb.lastObservedAt) nb.lastObservedAt = visitedDate;
        }
        if (v.geoStatus === 'conflicting' || conflictByNetwork.has(netBucket)) {
            nb.hasConflict = true;
        }
    }

    // Returning vs New sessions
    let returningSessions = 0;
    let newSessions = 0;
    const sessions = Array.from(sessionMap.values())
        .map(sb => {
            const isReturning = sb.visitCount > 1;
            if (isReturning) returningSessions++;
            else newSessions++;
            const browserConsistency = sb.browserCategories.size === 0
                ? 'Incomplete'
                : (sb.browserCategories.size === 1 ? 'Consistent' : 'Mixed');
            return {
                sessionRef: sb.sessionRef,
                displayRef: sb.displayRef,
                incompleteSessionRecord: sb.incompleteSessionRecord,
                visitCount: sb.visitCount,
                isReturning,
                firstVisitAt: sb.firstVisitAt,
                lastVisitAt: sb.lastVisitAt,
                accountRefs: Array.from(sb.accountRefs),
                loginStatus: sb.hasAuthVisit ? (sb.hasGuestVisit ? 'transitioned' : 'logged_in') : 'guest',
                guestToAuthTransition: sb.hasGuestVisit && sb.hasAuthVisit,
                networkRefs: Array.from(sb.networkRefs),
                distinctNetworks: sb.networkRefs.size,
                browsers: Array.from(sb.browsers),
                browserCategories: Array.from(sb.browserCategories),
                browserConsistency,
                devices: Array.from(sb.devices),
                pagesVisited: Array.from(sb.pagesVisited).slice(0, 20),
                countries: Array.from(sb.countries),
                conflictWarning: sb.conflictWarning
            };
        })
        .sort((a, b) => new Date(b.lastVisitAt || 0) - new Date(a.lastVisitAt || 0));

    const countries = Array.from(countryMap.values())
        .map(c => {
            const topRegions = Array.from(c.regions.entries())
                .sort((a, b) => b[1] - a[1])
                .map(([name, count]) => ({ name, count }));
            const topCities = Array.from(c.cities.entries())
                .sort((a, b) => b[1] - a[1])
                .map(([name, count]) => ({ name, count }));
            const regionConflict = c.regions.size > 1;
            const cityConflict = c.cities.size > 1;
            return {
                country: c.country,
                countryCode: c.countryCode,
                flag: c.flag,
                visits: c.visits,
                uniqueVisitors: c.uniqueHashes.size,
                distinctNetworkRefs: c.networkRefs.size,
                distinctSessions: c.sessions.size,
                authenticatedVisits: c.authenticatedVisits,
                guestVisits: c.guestVisits,
                devices: c.devices,
                browsers: c.browsers,
                firstVisitAt: c.firstVisitAt,
                lastVisitAt: c.lastVisitAt,
                percentage: totalVisits > 0 ? Math.round((c.visits / totalVisits) * 1000) / 10 : 0,
                lat: c.lat,
                lon: c.lon,
                topRegions: topRegions.slice(0, 5).map(r => r.name),
                topCities: topCities.slice(0, 5).map(r => r.name),
                regionBreakdown: topRegions.slice(0, 10),
                cityBreakdown: topCities.slice(0, 10),
                citySupported: c.citySupported,
                providers: Array.from(c.providers),
                hasConflict: c.hasConflict || regionConflict || cityConflict,
                locationConflictNote: (regionConflict || cityConflict)
                    ? `Multiple approximate ${regionConflict ? 'regions' : 'cities'} observed (${(cityConflict ? topCities : topRegions).slice(0, 4).map(x => x.name).join(', ')}).`
                    : null
            };
        })
        .sort((a, b) => b.visits - a.visits || a.country.localeCompare(b.country));

    const networks = Array.from(networkMap.values())
        .map(nb => {
            const regionsArr = Array.from(nb.regions.entries()).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
            const citiesArr = Array.from(nb.cities.entries()).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
            const conflictInfo = conflictByNetwork.get(nb.networkRef) || null;
            return {
                networkRef: nb.networkRef,
                networkRange: nb.networkRange,
                ipVersion: nb.ipVersion,
                ispOrg: nb.ispOrgs.size > 0 ? Array.from(nb.ispOrgs).join('; ') : null,
                asn: nb.asns.size > 0 ? Array.from(nb.asns).join(', ') : null,
                countries: Array.from(nb.countries),
                regions: regionsArr,
                cities: citiesArr,
                firstObservedAt: nb.firstObservedAt,
                lastObservedAt: nb.lastObservedAt,
                requestCount: nb.requestCount,
                distinctSessions: nb.sessions.size,
                authenticatedCount: nb.authenticatedCount,
                guestCount: nb.guestCount,
                providers: Array.from(nb.providers),
                hasConflict: nb.hasConflict || Boolean(conflictInfo),
                conflictDetails: conflictInfo
            };
        })
        .sort((a, b) => b.requestCount - a.requestCount || a.networkRef.localeCompare(b.networkRef));

    const knownCountries = countries.filter(c => Boolean(c.countryCode));
    const mostFrequentCountry = knownCountries.length > 0
        ? {
            country: knownCountries[0].country,
            countryCode: knownCountries[0].countryCode,
            flag: knownCountries[0].flag,
            visits: knownCountries[0].visits,
            percentage: knownCountries[0].percentage
        }
        : (countries.length > 0
            ? {
                country: countries[0].country,
                countryCode: null,
                flag: countries[0].flag,
                visits: countries[0].visits,
                percentage: countries[0].percentage
            }
            : null);

    // Timeline sorting & pagination
    const sortedForTimeline = sortDir === 1 ? [...visits].reverse() : visits;
    const totalPages = Math.max(1, Math.ceil(sortedForTimeline.length / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const paginatedVisits = sortedForTimeline.slice(startIdx, startIdx + pageSize).map(v => {
        const netRef = v.networkRange || (v.truncatedIp && v.truncatedIp !== 'Unknown' ? v.truncatedIp : null);
        const conflict = (netRef && conflictByNetwork.get(netRef)) || (v.sessionRef && conflictBySession.get(v.sessionRef)) || null;
        return {
            _id: v._id,
            visitorKey: v.visitorKey,
            sessionRef: v.sessionRef || null,
            incompleteSessionRecord: !v.sessionRef,
            isReturningSession: typeof v.isReturningSession === 'boolean' ? v.isReturningSession : null,
            truncatedIp: v.truncatedIp || 'Unknown',
            networkRange: netRef,
            ipVersion: v.ipVersion || 'Unknown',
            ispOrg: v.ispOrg || null,
            asn: v.asn || null,
            country: v.country || 'Unknown',
            countryCode: normalizeCountryCode(v.countryCode),
            flag: countryCodeToFlag(v.countryCode),
            region: v.region || null,
            city: v.city || null,
            timezone: v.timezone || null,
            geoSource: v.geoSource || 'unavailable',
            geoStatus: conflict ? 'conflicting' : (v.geoStatus || (v.countryCode ? 'estimated' : 'unavailable')),
            geoObservations: Array.isArray(v.geoObservations) ? v.geoObservations : [],
            conflictWarning: conflict ? conflict.warning : null,
            deviceType: v.deviceType || 'unknown',
            browserType: v.browserType || 'Unknown',
            browserCategory: normalizeBrowserCategory(v.browserType),
            loginStatus: v.loginStatus || 'guest',
            username: v.username || null,
            accountRef: v.userId ? `acct_${String(v.userId).slice(-6)}` : (v.username === 'DOB Verified' ? 'dob_verified' : null),
            requestPath: v.requestPath || (Array.isArray(v.pagesVisited) && v.pagesVisited[0]) || '/goodbye',
            requestMethod: v.requestMethod || 'GET',
            httpStatus: typeof v.httpStatus === 'number' ? v.httpStatus : null,
            pagesVisited: Array.isArray(v.pagesVisited) ? v.pagesVisited : ['/goodbye'],
            visitedAt: v.visitedAt,
            lastSeenAt: v.lastSeenAt || v.visitedAt,
            preservationHold: Boolean(v.preservationHold),
            holdId: v.holdId || null,
            holdReason: v.holdReason || null
        };
    });

    const browsers = BROWSER_CATEGORIES.map(cat => ({
        browser: cat,
        count: browserCategoryMap[cat] || 0,
        percentage: totalVisits > 0 ? Math.round(((browserCategoryMap[cat] || 0) / totalVisits) * 1000) / 10 : 0,
        previousCount: prevStats ? (prevStats.browsers[cat] || 0) : null
    }));

    const deviceComparisons = DEVICE_CATEGORIES.reduce((acc, k) => {
        const count = deviceBreakdown[k] || 0;
        acc[k] = {
            count,
            percentage: totalVisits > 0 ? Math.round((count / totalVisits) * 1000) / 10 : 0,
            previousCount: prevStats ? (prevStats.devices[k] || 0) : null
        };
        return acc;
    }, {});

    return {
        summary: {
            totalVisits,
            uniqueVisitors: uniqueVisitorHashes.size, // legacy alias kept for backward compatibility
            uniqueBrowserSessions: sessionMap.size,
            uniqueNetworkReferences: uniqueNetworkRefs.size,
            countriesCount: knownCountries.length,
            unknownVisits,
            loggedInVisits,
            guestVisits,
            returningSessions,
            newSessions,
            mostFrequentCountry,
            heldVisitCount,
            activeHoldsCount,
            incompleteSessionRecords
        },
        comparisons: {
            available: hasPrevData,
            periodLabel: applied.days ? `Previous ${applied.days} day(s)` : (applied.from && applied.to ? 'Previous equivalent range' : null),
            totalVisits: calcDelta(totalVisits, prevStats ? prevStats.totalVisits : 0, hasPrevData),
            uniqueBrowserSessions: calcDelta(sessionMap.size, prevStats ? prevStats.uniqueSessions : 0, hasPrevData),
            countriesCount: calcDelta(knownCountries.length, prevStats ? prevStats.countriesCount : 0, hasPrevData),
            loggedInVisits: calcDelta(loggedInVisits, prevStats ? prevStats.loggedInVisits : 0, hasPrevData),
            guestVisits: calcDelta(guestVisits, prevStats ? prevStats.guestVisits : 0, hasPrevData),
            returningSessions: calcDelta(returningSessions, prevStats ? prevStats.returningSessions : 0, hasPrevData),
            newSessions: calcDelta(newSessions, prevStats ? prevStats.newSessions : 0, hasPrevData)
        },
        countries,
        networks,
        geoConflicts,
        deviceBreakdown,
        deviceComparisons,
        browsers,
        deviceByCountry: Array.from(deviceByCountry.values()).sort((a, b) => b.total - a.total).slice(0, 15),
        browserByCountry: Array.from(browserByCountry.values()).sort((a, b) => b.total - a.total).slice(0, 15),
        sessions: sessions.slice(0, 100),
        totalSessionsCount: sessions.length,
        recentVisits: paginatedVisits,
        pagination: {
            page: safePage,
            pageSize,
            totalItems: sortedForTimeline.length,
            totalPages,
            sort: sortDir === 1 ? 'oldest' : 'newest'
        },
        filtersApplied: applied,
        queryMeta: {
            scannedCount: totalVisits,
            totalMatchedCount,
            truncated,
            scanLimit: MAX_SCAN_LIMIT,
            incompleteSessionRecords,
            generatedAt: new Date().toISOString(),
            freshestEventAt: freshestEventAt ? freshestEventAt.toISOString() : null,
            oldestEventAt: oldestEventAt ? oldestEventAt.toISOString() : null,
            providersUsed: Array.from(providerBreakdown.entries()).map(([provider, count]) => ({ provider, count }))
        },
        config: {
            retentionDays: config.retentionDays,
            lastPurgeAt: config.lastPurgeAt || null,
            lastPurgeCount: config.lastPurgeCount || 0,
            updatedBy: config.updatedBy || 'system'
        },
        geoProvider: String(process.env.GEO_PROVIDER || (process.env.NODE_ENV === 'test' ? 'headers' : 'auto')).toLowerCase()
    };
}

/**
 * Returns chronological timeline records for a specific pseudonymous sessionRef or legacy visitorKey.
 */
async function getSessionTimeline(identifier) {
    const clean = String(identifier || '').trim().slice(0, 80);
    if (!clean) return { events: [], incompleteSessionRecord: true };

    const isLegacy = clean.startsWith('legacy:');
    const key = isLegacy ? clean.slice(7) : clean;
    const filter = isLegacy ? { visitorKey: key } : { sessionRef: key };
    const docs = await GoodbyeVisit.find(filter).sort({ visitedAt: 1 }).limit(500);
    const events = (docs || []).map(v => ({
        _id: v._id,
        visitedAt: v.visitedAt,
        lastSeenAt: v.lastSeenAt || v.visitedAt,
        country: v.country || 'Unknown',
        countryCode: normalizeCountryCode(v.countryCode),
        flag: countryCodeToFlag(v.countryCode),
        region: v.region || null,
        city: v.city || null,
        truncatedIp: v.truncatedIp || 'Unknown',
        ispOrg: v.ispOrg || null,
        asn: v.asn || null,
        geoSource: v.geoSource || 'unavailable',
        geoStatus: v.geoStatus || (v.countryCode ? 'estimated' : 'unavailable'),
        deviceType: v.deviceType || 'unknown',
        browserType: v.browserType || 'Unknown',
        loginStatus: v.loginStatus || 'guest',
        requestPath: v.requestPath || (Array.isArray(v.pagesVisited) && v.pagesVisited[0]) || '/goodbye',
        httpStatus: typeof v.httpStatus === 'number' ? v.httpStatus : null,
        pagesVisited: Array.isArray(v.pagesVisited) ? v.pagesVisited : ['/goodbye'],
        preservationHold: Boolean(v.preservationHold)
    }));

    return {
        identifier: clean,
        incompleteSessionRecord: isLegacy || events.some(e => !e),
        eventCount: events.length,
        conflicts: detectGeoConflicts(docs || []),
        events
    };
}

/**
 * Compares arbitrary CIDR/network references side by side (e.g., 144.124.192.0/24, 144.124.193.0/24).
 */
async function compareNetworkRanges(ranges = []) {
    const cleaned = Array.from(new Set(
        (Array.isArray(ranges) ? ranges : String(ranges || '').split(','))
            .map(r => String(r || '').trim().slice(0, 64))
            .filter(Boolean)
    )).slice(0, 10);

    if (cleaned.length === 0) return { ranges: [], disclaimer: 'Provide one or more network ranges to compare.' };

    const docs = await GoodbyeVisit.find({
        $or: [
            { truncatedIp: { $in: cleaned } },
            { networkRange: { $in: cleaned } }
        ]
    }).sort({ visitedAt: -1 }).limit(MAX_SCAN_LIMIT);

    const bucket = new Map();
    for (const r of cleaned) {
        bucket.set(r, {
            networkRef: r,
            requestCount: 0,
            sessions: new Set(),
            countries: new Set(),
            regions: new Set(),
            cities: new Set(),
            ispOrgs: new Set(),
            asns: new Set(),
            devices: new Set(),
            browsers: new Set(),
            firstObservedAt: null,
            lastObservedAt: null,
            hasConflict: false
        });
    }

    for (const v of docs || []) {
        const key = bucket.has(v.networkRange) ? v.networkRange : (bucket.has(v.truncatedIp) ? v.truncatedIp : null);
        if (!key) continue;
        const b = bucket.get(key);
        b.requestCount++;
        const eff = getEffectiveSessionId(v);
        if (eff.id) b.sessions.add(eff.id);
        if (v.country) b.countries.add(v.country);
        if (v.region) b.regions.add(v.region);
        if (v.city) b.cities.add(v.city);
        if (v.ispOrg) b.ispOrgs.add(v.ispOrg);
        if (v.asn) b.asns.add(v.asn);
        if (v.deviceType) b.devices.add(v.deviceType);
        if (v.browserType) b.browsers.add(v.browserType);
        if (v.visitedAt) {
            const d = new Date(v.visitedAt);
            if (!b.firstObservedAt || d < b.firstObservedAt) b.firstObservedAt = d;
            if (!b.lastObservedAt || d > b.lastObservedAt) b.lastObservedAt = d;
        }
    }

    const result = Array.from(bucket.values()).map(b => ({
        networkRef: b.networkRef,
        requestCount: b.requestCount,
        distinctSessions: b.sessions.size,
        countries: Array.from(b.countries),
        regions: Array.from(b.regions),
        cities: Array.from(b.cities),
        ispOrg: b.ispOrgs.size > 0 ? Array.from(b.ispOrgs).join('; ') : null,
        asn: b.asns.size > 0 ? Array.from(b.asns).join(', ') : null,
        devices: Array.from(b.devices),
        browsers: Array.from(b.browsers),
        firstObservedAt: b.firstObservedAt,
        lastObservedAt: b.lastObservedAt,
        hasConflict: b.regions.size > 1 || b.cities.size > 1 || b.countries.size > 1
    }));

    return {
        ranges: result,
        disclaimer: 'Different IP ranges do not necessarily represent different individuals, and matching IP ranges do not prove the same individual. ISP/ASN values do not establish subscriber identity.'
    };
}

/**
 * Builds the on-demand Combined View correlating separate Geographic Analytics,
 * Comments, and Reading Progress collections by opaque visitorKey.
 */
async function buildCombinedVisitorView({ limit = 100 } = {}) {
    const [visits, comments, progressList] = await Promise.all([
        GoodbyeVisit.find({}).sort({ visitedAt: -1 }).limit(MAX_SCAN_LIMIT),
        GoodbyeComment.find({}).sort({ createdAt: -1 }).limit(500),
        GoodbyeReadingProgress.find({}).sort({ updatedAt: -1 }).limit(500)
    ]);

    const grouped = new Map();

    const ensureBucket = (key) => {
        if (!grouped.has(key)) {
            grouped.set(key, {
                visitorKey: key,
                loginStatus: 'guest',
                username: null,
                visitCount: 0,
                countries: new Set(),
                latestVisit: null,
                pagesVisited: new Set(),
                comments: [],
                readingProgress: null
            });
        }
        return grouped.get(key);
    };

    for (const v of visits || []) {
        const b = ensureBucket(v.visitorKey);
        b.visitCount++;
        if (v.loginStatus === 'logged_in') {
            b.loginStatus = 'logged_in';
            if (v.username) b.username = v.username;
        }
        const label = `${countryCodeToFlag(v.countryCode)} ${v.country || 'Unknown'}`;
        b.countries.add(label);
        if (Array.isArray(v.pagesVisited)) {
            v.pagesVisited.forEach(p => b.pagesVisited.add(p));
        }
        if (!b.latestVisit || new Date(v.visitedAt) > new Date(b.latestVisit.visitedAt)) {
            b.latestVisit = {
                _id: v._id,
                country: v.country || 'Unknown',
                countryCode: normalizeCountryCode(v.countryCode),
                flag: countryCodeToFlag(v.countryCode),
                region: v.region || null,
                city: v.city || null,
                timezone: v.timezone || null,
                truncatedIp: v.truncatedIp || 'Unknown',
                deviceType: v.deviceType || 'unknown',
                browserType: v.browserType || 'Unknown',
                visitedAt: v.visitedAt
            };
        }
    }

    for (const c of comments || []) {
        const b = ensureBucket(c.visitorKey);
        if (c.loginStatus === 'logged_in') b.loginStatus = 'logged_in';
        b.comments.push({
            _id: c._id,
            authorName: c.authorName,
            message: c.message,
            createdAt: c.createdAt
        });
    }

    for (const p of progressList || []) {
        const b = ensureBucket(p.visitorKey);
        if (p.loginStatus === 'logged_in') b.loginStatus = 'logged_in';
        if (p.readerUsername) b.username = p.readerUsername;
        const reads = Array.isArray(p.questionsRead)
            ? p.questionsRead
                .map(r => ({ num: Number(r && r.num), readAt: r && r.readAt ? r.readAt : null }))
                .filter(r => Number.isInteger(r.num) && r.num >= 1)
                .sort((a, b) => a.num - b.num)
            : [];
        if (!b.readingProgress || new Date(p.updatedAt) > new Date(b.readingProgress.updatedAt)) {
            b.readingProgress = {
                _id: p._id,
                readerLabel: p.readerUsername || p.readerLabel,
                readerUsername: p.readerUsername || null,
                loginCount: Number(p.loginCount) || 0,
                firstLoginAt: p.firstLoginAt || null,
                lastLoginAt: p.lastLoginAt || null,
                dobVerified: Boolean(p.dobVerified),
                locationPrompted: Boolean(p.locationPrompted),
                locationStatus: p.locationStatus || 'not_asked',
                locationCoords: (p.locationCoords && typeof p.locationCoords.latitude === 'number' && typeof p.locationCoords.longitude === 'number')
                    ? {
                        latitude: p.locationCoords.latitude,
                        longitude: p.locationCoords.longitude,
                        accuracy: typeof p.locationCoords.accuracy === 'number' ? p.locationCoords.accuracy : null,
                        capturedAt: p.locationCoords.capturedAt || null
                    }
                    : null,
                questionsRead: reads,
                questionsReadCount: reads.length,
                percentComplete: p.percentComplete,
                sectionsRead: Array.isArray(p.sectionsRead) ? p.sectionsRead : [],
                lastSection: p.lastSection,
                completedAt: p.completedAt || null,
                updatedAt: p.updatedAt
            };
        }
    }

    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
    const records = Array.from(grouped.values())
        .map(b => ({
            visitorKey: b.visitorKey,
            loginStatus: b.loginStatus,
            username: b.username,
            visitCount: b.visitCount,
            countries: Array.from(b.countries),
            latestVisit: b.latestVisit,
            pagesVisited: Array.from(b.pagesVisited),
            commentsCount: b.comments.length,
            comments: b.comments,
            readingProgress: b.readingProgress,
            sortTime: Math.max(
                b.latestVisit ? new Date(b.latestVisit.visitedAt).getTime() : 0,
                b.comments[0] ? new Date(b.comments[0].createdAt).getTime() : 0,
                b.readingProgress ? new Date(b.readingProgress.updatedAt).getTime() : 0
            )
        }))
        .sort((a, b) => b.sortTime - a.sortTime)
        .slice(0, safeLimit);

    return { records, totalVisitors: grouped.size };
}

module.exports = {
    getAnalyticsConfig,
    purgeExpiredVisits,
    recordGoodbyeVisit,
    appendPageVisited,
    buildVisitFilter,
    detectGeoConflicts,
    buildGeographicAnalytics,
    getSessionTimeline,
    compareNetworkRanges,
    buildCombinedVisitorView
};
