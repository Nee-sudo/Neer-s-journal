const crypto = require('crypto');
const net = require('net');

// Bounded TTL cache keyed by HMAC of IP so raw IPs are never kept in memory cache keys
const GEO_CACHE = new Map();
const GEO_CACHE_MAX_SIZE = 1000;
const GEO_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const GEO_FETCH_TIMEOUT_MS = 2500;

const UNKNOWN_GEO = Object.freeze({
    country: 'Unknown',
    countryCode: null,
    region: null,
    city: null,
    timezone: null,
    ispOrg: null,
    asn: null,
    geoSource: 'unavailable'
});

let regionDisplayNames = null;
try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
        regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });
    }
} catch (_) {
    regionDisplayNames = null;
}

// Approximate country centroids (latitude, longitude) strictly for high-level
// country visualization on the admin world map. Never represents an exact address.
const COUNTRY_COORDS = {
    AF: [33.9, 67.7], AL: [41.2, 20.2], DZ: [28.0, 1.7], AR: [-38.4, -63.6],
    AM: [40.1, 45.0], AU: [-25.3, 133.8], AT: [47.5, 14.6], AZ: [40.1, 47.6],
    BH: [26.0, 50.6], BD: [23.7, 90.4], BY: [53.7, 27.9], BE: [50.5, 4.5],
    BO: [-16.3, -63.6], BA: [43.9, 17.7], BR: [-14.2, -51.9], BG: [42.7, 25.5],
    KH: [12.6, 105.0], CM: [7.4, 12.4], CA: [56.1, -106.3], CL: [-35.7, -71.5],
    CN: [35.9, 104.2], CO: [4.6, -74.3], CR: [9.7, -83.8], HR: [45.1, 15.2],
    CU: [21.5, -77.8], CY: [35.1, 33.4], CZ: [49.8, 15.5], DK: [56.3, 9.5],
    DO: [18.7, -70.2], EC: [-1.8, -78.2], EG: [26.8, 30.8], SV: [13.8, -88.9],
    EE: [58.6, 25.0], ET: [9.1, 40.5], FI: [61.9, 25.7], FR: [46.2, 2.2],
    GE: [42.3, 43.4], DE: [51.2, 10.5], GH: [7.9, -1.0], GR: [39.1, 21.8],
    GT: [15.8, -90.2], HN: [15.2, -86.2], HK: [22.4, 114.1], HU: [47.2, 19.5],
    IS: [65.0, -19.0], IN: [20.6, 79.0], ID: [-0.8, 113.9], IR: [32.4, 53.7],
    IQ: [33.2, 43.7], IE: [53.4, -8.2], IL: [31.0, 34.9], IT: [41.9, 12.6],
    JM: [18.1, -77.3], JP: [36.2, 138.3], JO: [30.6, 36.2], KZ: [48.0, 66.9],
    KE: [-0.0, 37.9], KW: [29.3, 47.5], KG: [41.2, 74.8], LA: [19.9, 102.5],
    LV: [56.9, 24.6], LB: [33.9, 35.9], LY: [26.3, 17.2], LT: [55.2, 23.9],
    LU: [49.8, 6.1], MO: [22.2, 113.5], MY: [4.2, 101.9], MV: [3.2, 73.2],
    MX: [23.6, -102.6], MD: [47.4, 28.4], MN: [46.9, 103.8], ME: [42.7, 19.4],
    MA: [31.8, -7.1], MM: [21.9, 95.9], NP: [28.4, 84.1], NL: [52.1, 5.3],
    NZ: [-40.9, 174.9], NG: [9.1, 8.7], KP: [40.3, 127.5], MK: [41.6, 21.7],
    NO: [60.5, 8.5], OM: [21.5, 55.9], PK: [30.4, 69.3], PS: [31.9, 35.2],
    PA: [8.5, -80.8], PY: [-23.4, -58.4], PE: [-9.2, -75.0], PH: [12.9, 121.8],
    PL: [51.9, 19.1], PT: [39.4, -8.2], QA: [25.4, 51.2], RO: [45.9, 25.0],
    RU: [61.5, 105.3], SA: [23.9, 45.1], SN: [14.5, -14.5], RS: [44.0, 21.0],
    SG: [1.4, 103.8], SK: [48.7, 19.7], SI: [46.2, 14.9], ZA: [-30.6, 22.9],
    KR: [35.9, 127.8], ES: [40.5, -3.7], LK: [7.9, 80.8], SD: [12.9, 30.2],
    SE: [60.1, 18.6], CH: [46.8, 8.2], SY: [34.8, 39.0], TW: [23.7, 121.0],
    TJ: [38.9, 71.3], TZ: [-6.4, 34.9], TH: [15.9, 100.9], TN: [33.9, 9.5],
    TR: [39.0, 35.2], TM: [39.0, 59.6], UA: [48.4, 31.2], AE: [23.4, 53.8],
    GB: [55.4, -3.4], US: [37.1, -95.7], UY: [-32.5, -55.8], UZ: [41.4, 64.6],
    VE: [6.4, -66.6], VN: [14.1, 108.3], YE: [15.6, 48.5], ZM: [-13.1, 27.8],
    ZW: [-19.0, 29.2]
};

function getHashSecret() {
    return process.env.ANALYTICS_HASH_SECRET
        || process.env.SESSION_SECRET
        || 'neers-journal-goodbye-analytics-salt';
}

function hmacShort(value, length = 32) {
    return crypto
        .createHmac('sha256', getHashSecret())
        .update(String(value || ''))
        .digest('hex')
        .slice(0, length);
}

/**
 * Strips IPv4-mapped IPv6 prefix (::ffff:) and brackets/whitespace.
 */
function normalizeIp(rawIp) {
    if (!rawIp || typeof rawIp !== 'string') return '';
    let ip = rawIp.trim();
    if (ip.startsWith('[') && ip.includes(']')) {
        ip = ip.slice(1, ip.indexOf(']'));
    }
    if (ip.toLowerCase().startsWith('::ffff:')) {
        const mapped = ip.slice(7);
        if (net.isIPv4(mapped)) return mapped;
    }
    // Strip port from IPv4:port format if present
    if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
        ip = ip.split(':')[0];
    }
    return net.isIP(ip) ? ip : '';
}

/**
 * Extracts client IP safely using Vercel's trusted ingress configuration and
 * Express's `trust proxy` resolution (`req.ip`).
 * Never blindly trusts arbitrary visitor-provided IP headers.
 * Never attempts to bypass VPNs, proxies, or privacy networks.
 */
function extractClientIp(req) {
    if (!req) return '';
    const headers = req.headers || {};

    // On Vercel, trust Vercel's platform-set edge ingress header first
    if (process.env.VERCEL) {
        const vercelIp = headers['x-vercel-forwarded-for'];
        if (typeof vercelIp === 'string' && vercelIp.trim()) {
            const firstHop = normalizeIp(vercelIp.split(',')[0]);
            if (firstHop) return firstHop;
        }
        const realIp = normalizeIp(headers['x-real-ip']);
        if (realIp) return realIp;
    }

    // Rely on Express's trusted proxy resolution (app.set('trust proxy', 1))
    if (req.ip) {
        const resolved = normalizeIp(req.ip);
        if (resolved) return resolved;
    }

    // Fallback to raw socket peer address when Express req.ip is absent
    const sockIp = normalizeIp(req.socket && req.socket.remoteAddress);
    if (sockIp) return sockIp;

    return '';
}

/**
 * Detects loopback, private RFC1918, link-local, CGNAT, and documentation IPs
 * that cannot be mapped to a real public country.
 */
function isPrivateOrLocalIp(rawIp) {
    const ip = normalizeIp(rawIp);
    if (!ip) return true;
    const version = net.isIP(ip);

    if (version === 4) {
        const parts = ip.split('.').map(Number);
        const [a, b] = parts;
        if (a === 0) return true;
        if (a === 10) return true;
        if (a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // Carrier-grade NAT
        if (a >= 224) return true; // Multicast / reserved
        return false;
    }

    if (version === 6) {
        const lower = ip.toLowerCase();
        if (lower === '::1' || lower === '::') return true;
        if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // Unique local fc00::/7
        if (lower.startsWith('fe80:') || lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
            return true; // Link-local fe80::/10
        }
        return false;
    }

    return true;
}

/**
 * Expands an IPv6 address into 8 lowercase 4-hex-digit groups for safe truncation.
 */
function expandIpv6(ip) {
    if (!net.isIPv6(ip)) return null;
    const [leftRaw, rightRaw] = ip.toLowerCase().split('::');
    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
    const right = rightRaw !== undefined && rightRaw !== '' ? rightRaw.split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    const full = [...left, ...Array(missing).fill('0'), ...right];
    if (full.length !== 8) return null;
    return full.map(g => g.padStart(4, '0'));
}

/**
 * Anonymizes / truncates IP addresses for privacy-preserving storage.
 * - IPv4: masks the last octet (e.g., 203.0.113.42 -> 203.0.113.0/24)
 * - IPv6: keeps only the /48 prefix (e.g., 2001:db8:85a3::/48)
 */
function truncateIp(rawIp) {
    const ip = normalizeIp(rawIp);
    if (!ip) {
        return { truncatedIp: 'Unknown', ipVersion: 'Unknown' };
    }
    const version = net.isIP(ip);
    if (version === 4) {
        const octets = ip.split('.');
        octets[3] = '0';
        return { truncatedIp: `${octets.join('.')}/24`, ipVersion: 'IPv4' };
    }
    if (version === 6) {
        const groups = expandIpv6(ip);
        if (!groups) {
            return { truncatedIp: 'Unknown', ipVersion: 'IPv6' };
        }
        const prefix = groups.slice(0, 3).map(g => g.replace(/^0+/, '') || '0').join(':');
        return { truncatedIp: `${prefix}::/48`, ipVersion: 'IPv6' };
    }
    return { truncatedIp: 'Unknown', ipVersion: 'Unknown' };
}

/**
 * Computes a monthly-rotated HMAC hash for unique visitor counting without storing
 * raw IP addresses or using browser fingerprinting.
 */
function computeVisitorHash({ truncatedIp, userId, sessionId, now = new Date() }) {
    const monthBucket = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const identityPart = userId ? `u:${userId}` : (sessionId ? `s:${sessionId}` : `ip:${truncatedIp || 'unknown'}`);
    return hmacShort(`${monthBucket}|${truncatedIp || 'unknown'}|${identityPart}`, 32);
}

/**
 * Normalizes a visitor-entered reader username for consistent lookup across logins/devices.
 */
function normalizeReaderUsername(rawUsername) {
    const display = String(rawUsername || '')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40);
    return {
        display,
        normalized: display.toLowerCase()
    };
}

/**
 * Computes a stable opaque key for a DOB reader username so their reading progress
 * persists across sessions (>24h), devices, browsers, and cleared cookies.
 */
function computeGoodbyeReaderKey(rawUsername) {
    const { normalized } = normalizeReaderUsername(rawUsername);
    if (!normalized) return null;
    return `un_${hmacShort(`reader:${normalized}`, 24)}`;
}

/**
 * Computes an opaque server-side key to allow the admin Combined View to correlate
 * geographic analytics, comments, and reading progress without storing raw IDs.
 */
function computeVisitorKey(req) {
    if (req && req.session && req.session.goodbyeReaderKey) {
        return String(req.session.goodbyeReaderKey);
    }
    if (req && req.user && req.user._id) {
        return `uk_${hmacShort(`user:${req.user._id}`, 24)}`;
    }
    const sid = (req && (req.sessionID || (req.session && req.session.id))) || '';
    if (sid) {
        return `sk_${hmacShort(`sess:${sid}`, 24)}`;
    }
    const { truncatedIp } = truncateIp(extractClientIp(req));
    return `ak_${hmacShort(`anon:${truncatedIp}`, 24)}`;
}

/**
 * Computes a pseudonymous server-side browser session reference (HMAC of session ID).
 * Never exposes or stores raw Express session IDs or cookies.
 * Returns null if no legitimate website session exists on the request.
 */
function computeSessionRef(req) {
    const sid = (req && (req.sessionID || (req.session && req.session.id))) || '';
    if (!sid) return null;
    return `sr_${hmacShort(`session-ref:${sid}`, 20)}`;
}

/**
 * Normalizes any stored browserType string into the standard dashboard categories:
 * Chrome, Safari, Firefox, Edge, Other, Unknown.
 */
function normalizeBrowserCategory(browserType) {
    const raw = String(browserType || '').trim();
    if (!raw || /^unknown$/i.test(raw)) return 'Unknown';
    if (/^chrome$/i.test(raw)) return 'Chrome';
    if (/^safari$/i.test(raw)) return 'Safari';
    if (/^firefox$/i.test(raw)) return 'Firefox';
    if (/^edge$/i.test(raw)) return 'Edge';
    return 'Other';
}

/**
 * Protects CSV exports against spreadsheet formula injection (CWE-1236).
 */
function escapeCsvCell(value) {
    const str = value === null || value === undefined ? '' : String(value);
    const needsPrefix = /^[=+\-@\t\r]/.test(str);
    const safe = needsPrefix ? `'${str}` : str;
    return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Parses provider `org` string (e.g., "AS12345 Example ISP LLC") into verified ASN and ISP org.
 */
function parseAsnAndOrg(orgValue, explicitAsn = null) {
    let asn = null;
    let ispOrg = null;
    if (explicitAsn && /^AS\d+$/i.test(String(explicitAsn).trim())) {
        asn = String(explicitAsn).trim().toUpperCase();
    }
    if (orgValue && typeof orgValue === 'string') {
        const trimmed = orgValue.trim();
        const m = trimmed.match(/^(AS\d+)\s+(.+)$/i);
        if (m) {
            if (!asn) asn = m[1].toUpperCase();
            ispOrg = m[2].trim().slice(0, 120) || null;
        } else if (/^AS\d+$/i.test(trimmed)) {
            if (!asn) asn = trimmed.toUpperCase();
        } else if (trimmed) {
            ispOrg = trimmed.slice(0, 120);
        }
    }
    return { asn, ispOrg };
}

/**
 * Parses coarse device type and browser type from User-Agent header.
 * Never performs browser fingerprinting.
 */
function parseDeviceAndBrowser(userAgent = '') {
    const ua = String(userAgent || '');
    if (!ua) {
        return { deviceType: 'unknown', browserType: 'Unknown' };
    }

    // Device type (check tablet before mobile because Android tablets may include both hints)
    let deviceType = 'desktop';
    if (/ipad|tablet|playbook|silk|(android(?!.*mobi))/i.test(ua)) {
        deviceType = 'tablet';
    } else if (/mobile|iphone|ipod|blackberry|iemobile|opera mini|windows phone|android.*mobi/i.test(ua)) {
        deviceType = 'mobile';
    } else if (/bot|crawler|spider|curl|wget|supertest|node-fetch|axios/i.test(ua)) {
        deviceType = 'unknown';
    }

    // Browser type (order matters because Edge/Opera/Chrome share tokens)
    let browserType = 'Other';
    if (/edg\/|edga\/|edgios\//i.test(ua)) browserType = 'Edge';
    else if (/opr\/|opera/i.test(ua)) browserType = 'Opera';
    else if (/samsungbrowser/i.test(ua)) browserType = 'Samsung Internet';
    else if (/firefox|fxios/i.test(ua)) browserType = 'Firefox';
    else if (/chrome|crios/i.test(ua)) browserType = 'Chrome';
    else if (/safari/i.test(ua) && !/chrome|crios|android/i.test(ua)) browserType = 'Safari';
    else if (/curl|wget|supertest|postman/i.test(ua)) browserType = 'CLI / Bot';

    return { deviceType, browserType };
}

function normalizeCountryCode(rawCode) {
    if (!rawCode || typeof rawCode !== 'string') return null;
    const code = rawCode.trim().toUpperCase();
    // Ignore sentinel codes used by CDNs for unknown or Tor/proxy traffic
    if (!/^[A-Z]{2}$/.test(code) || code === 'XX' || code === 'T1' || code === 'ZZ') {
        return null;
    }
    return code;
}

function getCountryName(countryCode, fallbackName = null) {
    const code = normalizeCountryCode(countryCode);
    if (fallbackName && typeof fallbackName === 'string' && fallbackName.trim() && fallbackName.trim().toLowerCase() !== 'unknown') {
        return fallbackName.trim().slice(0, 80);
    }
    if (code && regionDisplayNames) {
        try {
            const resolved = regionDisplayNames.of(code);
            if (resolved && resolved !== code) return resolved;
        } catch (_) {
            // Fall through
        }
    }
    return code || 'Unknown';
}

function countryCodeToFlag(countryCode) {
    const code = normalizeCountryCode(countryCode);
    if (!code) return '🌍';
    const A = 0x1F1E6;
    return String.fromCodePoint(
        A + code.charCodeAt(0) - 65,
        A + code.charCodeAt(1) - 65
    );
}

function getCountryCoordinates(countryCode) {
    const code = normalizeCountryCode(countryCode);
    if (!code || !COUNTRY_COORDS[code]) return null;
    return { lat: COUNTRY_COORDS[code][0], lon: COUNTRY_COORDS[code][1] };
}

function safeDecodeHeader(val) {
    if (!val || typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    try {
        return decodeURIComponent(trimmed).slice(0, 100);
    } catch (_) {
        return trimmed.slice(0, 100);
    }
}

/**
 * Reads reputable CDN / reverse-proxy geolocation headers if present.
 * (Vercel Edge, Cloudflare, Fastly/CloudFront, or standard X-Geo-* headers)
 */
function lookupGeoFromHeaders(req) {
    if (!req || !req.headers) return null;
    const h = req.headers;

    const rawCode =
        h['x-vercel-ip-country']
        || h['cf-ipcountry']
        || h['cloudfront-viewer-country']
        || h['x-country-code']
        || h['x-geo-country-code']
        || h['x-geo-country'];

    const countryCode = normalizeCountryCode(rawCode);
    if (!countryCode) return null;

    const countryNameHeader = safeDecodeHeader(h['x-geo-country-name']);
    const region = safeDecodeHeader(
        h['x-vercel-ip-country-region']
        || h['cf-region']
        || h['cloudfront-viewer-country-region-name']
        || h['x-geo-region']
    );
    const city = safeDecodeHeader(
        h['x-vercel-ip-city']
        || h['cf-ipcity']
        || h['cloudfront-viewer-city']
        || h['x-geo-city']
    );
    const timezone = safeDecodeHeader(
        h['x-vercel-ip-timezone']
        || h['cf-timezone']
        || h['cloudfront-viewer-time-zone']
        || h['x-geo-timezone']
    );

    return {
        country: getCountryName(countryCode, countryNameHeader),
        countryCode,
        region: region || null,
        city: city || null,
        timezone: timezone || null,
        geoSource: 'headers'
    };
}

function getCachedGeo(cacheKey) {
    const entry = GEO_CACHE.get(cacheKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        GEO_CACHE.delete(cacheKey);
        return null;
    }
    return { ...entry.value, geoSource: 'cache' };
}

function setCachedGeo(cacheKey, value) {
    if (GEO_CACHE.size >= GEO_CACHE_MAX_SIZE) {
        const oldestKey = GEO_CACHE.keys().next().value;
        if (oldestKey) GEO_CACHE.delete(oldestKey);
    }
    GEO_CACHE.set(cacheKey, {
        value: { ...value },
        expiresAt: Date.now() + GEO_CACHE_TTL_MS
    });
}

function clearGeoCache() {
    GEO_CACHE.clear();
}

async function fetchWithTimeout(url, fetchImpl, timeoutMs = GEO_FETCH_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetchImpl(url, {
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': 'NeersJournal-GeoAnalytics/1.0' },
            signal: controller.signal
        });
    } finally {
        clearTimeout(timer);
    }
}

function getIpinfoToken() {
    return String(process.env.IPINFO_TOKEN || process.env.ipinfo || '').trim();
}

async function lookupWithIpinfo(ip, fetchImpl, token) {
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    const url = `https://ipinfo.io/${encodeURIComponent(ip)}/json${query}`;
    const res = await fetchWithTimeout(url, fetchImpl);
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (!data || data.bogon) return null;
    const countryCode = normalizeCountryCode(data.country);
    if (!countryCode) return null;
    const { asn, ispOrg } = parseAsnAndOrg(data.org, null);
    return {
        country: getCountryName(countryCode),
        countryCode,
        region: data.region ? String(data.region).slice(0, 100) : null,
        city: data.city ? String(data.city).slice(0, 100) : null,
        timezone: data.timezone ? String(data.timezone).slice(0, 100) : null,
        ispOrg,
        asn,
        geoSource: 'ipinfo'
    };
}

async function lookupWithIpapi(ip, fetchImpl) {
    const url = `https://ipapi.co/${encodeURIComponent(ip)}/json/`;
    const res = await fetchWithTimeout(url, fetchImpl);
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (!data || data.error) return null;
    const countryCode = normalizeCountryCode(data.country_code || data.country);
    if (!countryCode) return null;
    const { asn, ispOrg } = parseAsnAndOrg(data.org, data.asn);
    return {
        country: getCountryName(countryCode, data.country_name),
        countryCode,
        region: data.region ? String(data.region).slice(0, 100) : null,
        city: data.city ? String(data.city).slice(0, 100) : null,
        timezone: data.timezone ? String(data.timezone).slice(0, 100) : null,
        ispOrg,
        asn,
        geoSource: 'ipapi'
    };
}

/**
 * Resolves approximate IP-based geolocation using configured provider with
 * CDN header fast-path, bounded cache, private-IP guard, and Unknown fallback.
 */
async function lookupIpGeolocation(rawIp, req, options = {}) {
    const providerSetting = String(
        options.provider
        || process.env.GEO_PROVIDER
        || (process.env.NODE_ENV === 'test' ? 'headers' : 'auto')
    ).trim().toLowerCase();

    if (providerSetting === 'disabled' || providerSetting === 'off' || providerSetting === 'none') {
        return { ...UNKNOWN_GEO };
    }

    // Fast path: trusted reverse-proxy / CDN geolocation headers
    if (providerSetting === 'auto' || providerSetting === 'headers') {
        const fromHeaders = lookupGeoFromHeaders(req);
        if (fromHeaders) return fromHeaders;
        if (providerSetting === 'headers') {
            return { ...UNKNOWN_GEO };
        }
    }

    const ip = normalizeIp(rawIp);
    if (!ip || isPrivateOrLocalIp(ip)) {
        return { ...UNKNOWN_GEO };
    }

    const cacheKey = hmacShort(`geo:${ip}`, 32);
    const cached = getCachedGeo(cacheKey);
    if (cached) return cached;

    const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchImpl) {
        return { ...UNKNOWN_GEO };
    }

    try {
        let result = null;
        const ipinfoToken = options.ipinfoToken || getIpinfoToken();

        if (providerSetting === 'ipinfo') {
            result = await lookupWithIpinfo(ip, fetchImpl, ipinfoToken);
        } else if (providerSetting === 'ipapi') {
            result = await lookupWithIpapi(ip, fetchImpl);
        } else {
            // 'auto': prefer ipinfo when token is present, otherwise ipapi.co with ipinfo fallback
            if (ipinfoToken) {
                result = await lookupWithIpinfo(ip, fetchImpl, ipinfoToken);
            }
            if (!result) {
                result = await lookupWithIpapi(ip, fetchImpl);
            }
            if (!result && !ipinfoToken) {
                result = await lookupWithIpinfo(ip, fetchImpl, '');
            }
        }

        if (result) {
            setCachedGeo(cacheKey, result);
            return result;
        }
    } catch (_) {
        // Network error, timeout, or provider rate limit -> record safely as Unknown
    }

    return { ...UNKNOWN_GEO };
}

module.exports = {
    UNKNOWN_GEO,
    COUNTRY_COORDS,
    normalizeIp,
    extractClientIp,
    isPrivateOrLocalIp,
    truncateIp,
    computeVisitorHash,
    normalizeReaderUsername,
    computeGoodbyeReaderKey,
    computeVisitorKey,
    computeSessionRef,
    normalizeBrowserCategory,
    escapeCsvCell,
    parseAsnAndOrg,
    parseDeviceAndBrowser,
    normalizeCountryCode,
    getCountryName,
    countryCodeToFlag,
    getCountryCoordinates,
    getIpinfoToken,
    lookupGeoFromHeaders,
    lookupIpGeolocation,
    clearGeoCache
};
