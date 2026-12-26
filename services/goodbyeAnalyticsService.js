const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeComment = require('../models/goodbyeComment');
const GoodbyeReadingProgress = require('../models/goodbyeReadingProgress');
const GoodbyeAnalyticsConfig = require('../models/goodbyeAnalyticsConfig');
const {
    normalizeIp,
    isPrivateOrLocalIp,
    extractClientIp,
    truncateIp,
    computeVisitorHash,
    computeVisitorKey,
    parseDeviceAndBrowser,
    lookupIpGeolocation,
    countryCodeToFlag,
    getCountryCoordinates,
    normalizeCountryCode
} = require('./geoService');

let lastAutoPurgeAt = 0;
const AUTO_PURGE_INTERVAL_MS = 60 * 60 * 1000; // Run at most once per hour automatically

function getDefaultRetentionDays() {
    const envVal = Number(process.env.GOODBYE_ANALYTICS_RETENTION_DAYS);
    return Number.isFinite(envVal) && envVal >= 0 ? Math.floor(envVal) : 90;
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

async function purgeExpiredVisits({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastAutoPurgeAt < AUTO_PURGE_INTERVAL_MS) {
        return { purgedCount: 0, skipped: true };
    }

    const cfg = await getAnalyticsConfig();
    const retentionDays = Number(cfg.retentionDays);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
        lastAutoPurgeAt = now;
        return { purgedCount: 0, skipped: true, retentionDays: 0 };
    }

    const cutoff = new Date(now - retentionDays * 24 * 60 * 60 * 1000);
    const result = await GoodbyeVisit.deleteMany({ visitedAt: { $lt: cutoff } });
    const purgedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : 0;

    cfg.lastPurgeAt = new Date(now);
    cfg.lastPurgeCount = purgedCount;
    if (typeof cfg.save === 'function') {
        await cfg.save();
    }
    lastAutoPurgeAt = now;

    return { purgedCount, skipped: false, retentionDays, cutoff };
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
 * Never stores raw full IP addresses or uses browser fingerprinting.
 * If the incoming socket IP is private/local (e.g. localhost dev), an optional
 * validated public IP (`overrideIp`, e.g. fetched via ipify.org on DOB login)
 * may be used solely for server-side geolocation before truncation.
 */
async function recordGoodbyeVisit(req, { pagePath = '/goodbye', overrideIp = null, dobVerifiedLogin = false, geoOptions = {} } = {}) {
    // Best-effort periodic retention cleanup
    purgeExpiredVisits({ force: false }).catch(() => {});

    const serverIp = extractClientIp(req);
    const normalizedOverride = overrideIp ? normalizeIp(overrideIp) : '';
    const useOverride = Boolean(
        normalizedOverride
        && !isPrivateOrLocalIp(normalizedOverride)
        && (!serverIp || isPrivateOrLocalIp(serverIp))
    );
    const rawIp = useOverride ? normalizedOverride : serverIp;
    const { truncatedIp, ipVersion } = truncateIp(rawIp);
    const geo = await lookupIpGeolocation(rawIp, req, geoOptions);
    const { deviceType, browserType } = parseDeviceAndBrowser(req && req.headers ? req.headers['user-agent'] : '');

    const isAccountLoggedIn = Boolean(req && req.isAuthenticated && req.isAuthenticated() && req.user);
    const isLoggedIn = isAccountLoggedIn || Boolean(dobVerifiedLogin);
    const userId = isAccountLoggedIn && req.user._id ? req.user._id : null;
    const username = isAccountLoggedIn
        ? String(req.user.username || req.user.displayName || 'User').slice(0, 80)
        : (dobVerifiedLogin ? 'DOB Verified' : null);
    const sessionId = (req && (req.sessionID || (req.session && req.session.id))) || '';

    const now = new Date();
    const visitorHash = computeVisitorHash({
        truncatedIp,
        userId: userId ? String(userId) : null,
        sessionId,
        now
    });
    const visitorKey = computeVisitorKey(req);
    const safePage = sanitizePagePath(pagePath);

    const visit = await GoodbyeVisit.create({
        visitorHash,
        visitorKey,
        truncatedIp,
        ipVersion,
        country: geo.country || 'Unknown',
        countryCode: geo.countryCode || null,
        region: geo.region || null,
        city: geo.city || null,
        timezone: geo.timezone || null,
        geoSource: geo.geoSource || 'unavailable',
        deviceType,
        browserType,
        loginStatus: isLoggedIn ? 'logged_in' : 'guest',
        userId,
        username,
        pagesVisited: [safePage],
        visitedAt: now,
        lastSeenAt: now
    });

    return { visit, visitorKey };
}

/**
 * Appends a logical page/section path to the visitor's most recent GoodbyeVisit record.
 */
async function appendPageVisited(visitorKey, pagePath) {
    if (!visitorKey) return;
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
}

/**
 * Builds aggregated Geographic Analytics payload for /goodbye/admin.
 */
async function buildGeographicAnalytics({ countryCode, deviceType, loginStatus, days, limit = 100 } = {}) {
    await purgeExpiredVisits({ force: false }).catch(() => {});

    const filter = {};
    if (countryCode) {
        const normalized = normalizeCountryCode(countryCode);
        if (String(countryCode).toUpperCase() === 'UNKNOWN') {
            filter.country = 'Unknown';
        } else if (normalized) {
            filter.countryCode = normalized;
        }
    }
    if (deviceType && ['mobile', 'desktop', 'tablet', 'unknown'].includes(String(deviceType).toLowerCase())) {
        filter.deviceType = String(deviceType).toLowerCase();
    }
    if (loginStatus && ['logged_in', 'guest'].includes(String(loginStatus).toLowerCase())) {
        filter.loginStatus = String(loginStatus).toLowerCase();
    }
    const numericDays = Number(days);
    if (Number.isFinite(numericDays) && numericDays > 0) {
        filter.visitedAt = { $gte: new Date(Date.now() - numericDays * 24 * 60 * 60 * 1000) };
    }

    const [allVisits, config] = await Promise.all([
        GoodbyeVisit.find(filter).sort({ visitedAt: -1 }),
        getAnalyticsConfig()
    ]);

    const visits = Array.isArray(allVisits) ? allVisits : [];
    const totalVisits = visits.length;
    const uniqueVisitorHashes = new Set();
    const countryMap = new Map();
    let unknownVisits = 0;
    let loggedInVisits = 0;
    let guestVisits = 0;

    const deviceBreakdown = { mobile: 0, desktop: 0, tablet: 0, unknown: 0 };
    const browserBreakdown = new Map();

    for (const v of visits) {
        if (v.visitorHash) uniqueVisitorHashes.add(v.visitorHash);
        if (v.loginStatus === 'logged_in') loggedInVisits++;
        else guestVisits++;

        const dKey = ['mobile', 'desktop', 'tablet'].includes(v.deviceType) ? v.deviceType : 'unknown';
        deviceBreakdown[dKey]++;

        const bKey = v.browserType || 'Unknown';
        browserBreakdown.set(bKey, (browserBreakdown.get(bKey) || 0) + 1);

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
                uniqueSet: new Set(),
                lat: coords ? coords.lat : null,
                lon: coords ? coords.lon : null,
                regions: new Set(),
                cities: new Set()
            });
        }
        const entry = countryMap.get(bucketKey);
        entry.visits++;
        if (v.visitorHash) entry.uniqueSet.add(v.visitorHash);
        if (v.region) entry.regions.add(v.region);
        if (v.city) entry.cities.add(v.city);
    }

    const countries = Array.from(countryMap.values())
        .map(c => ({
            country: c.country,
            countryCode: c.countryCode,
            flag: c.flag,
            visits: c.visits,
            uniqueVisitors: c.uniqueSet.size,
            percentage: totalVisits > 0 ? Math.round((c.visits / totalVisits) * 1000) / 10 : 0,
            lat: c.lat,
            lon: c.lon,
            topRegions: Array.from(c.regions).slice(0, 5),
            topCities: Array.from(c.cities).slice(0, 5)
        }))
        .sort((a, b) => b.visits - a.visits || a.country.localeCompare(b.country));

    // Most frequent visiting country (prefer known countries over Unknown if any known country exists)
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

    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    const recentVisits = visits.slice(0, safeLimit).map(v => ({
        _id: v._id,
        visitorKey: v.visitorKey,
        truncatedIp: v.truncatedIp || 'Unknown',
        ipVersion: v.ipVersion || 'Unknown',
        country: v.country || 'Unknown',
        countryCode: normalizeCountryCode(v.countryCode),
        flag: countryCodeToFlag(v.countryCode),
        region: v.region || null,
        city: v.city || null,
        timezone: v.timezone || null,
        geoSource: v.geoSource || 'unavailable',
        deviceType: v.deviceType || 'unknown',
        browserType: v.browserType || 'Unknown',
        loginStatus: v.loginStatus || 'guest',
        username: v.username || null,
        pagesVisited: Array.isArray(v.pagesVisited) ? v.pagesVisited : ['/goodbye'],
        visitedAt: v.visitedAt,
        lastSeenAt: v.lastSeenAt || v.visitedAt
    }));

    const browsers = Array.from(browserBreakdown.entries())
        .map(([browser, count]) => ({ browser, count }))
        .sort((a, b) => b.count - a.count);

    return {
        summary: {
            totalVisits,
            uniqueVisitors: uniqueVisitorHashes.size,
            countriesCount: knownCountries.length,
            unknownVisits,
            loggedInVisits,
            guestVisits,
            mostFrequentCountry
        },
        countries,
        deviceBreakdown,
        browsers,
        recentVisits,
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
 * Builds the on-demand Combined View correlating separate Geographic Analytics,
 * Comments, and Reading Progress collections by opaque visitorKey.
 */
async function buildCombinedVisitorView({ limit = 100 } = {}) {
    const [visits, comments, progressList] = await Promise.all([
        GoodbyeVisit.find({}).sort({ visitedAt: -1 }),
        GoodbyeComment.find({}).sort({ createdAt: -1 }),
        GoodbyeReadingProgress.find({}).sort({ updatedAt: -1 })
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
        if (!b.readingProgress || new Date(p.updatedAt) > new Date(b.readingProgress.updatedAt)) {
            b.readingProgress = {
                _id: p._id,
                readerLabel: p.readerLabel,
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
    buildGeographicAnalytics,
    buildCombinedVisitorView
};
