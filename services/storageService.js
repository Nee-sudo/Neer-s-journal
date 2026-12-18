const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STORAGE_ROOT = process.env.PRIVATE_STORAGE_DIR
    ? path.resolve(process.env.PRIVATE_STORAGE_DIR)
    : path.resolve(__dirname, '..', 'private_storage');

const ORIGINALS_DIR = path.join(STORAGE_ROOT, 'originals');
const PREVIEWS_DIR = path.join(STORAGE_ROOT, 'previews');

function ensureStorageDirs() {
    if (!fs.existsSync(ORIGINALS_DIR)) {
        fs.mkdirSync(ORIGINALS_DIR, { recursive: true });
    }
    if (!fs.existsSync(PREVIEWS_DIR)) {
        fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
    }
}

function getSigningSecret() {
    return process.env.MEDIA_SIGNING_SECRET || process.env.SESSION_SECRET || 'fallback-media-signing-secret-neer';
}

function safeResolveKey(subdir, key) {
    if (!key || typeof key !== 'string' || key.includes('\0') || path.isAbsolute(key)) {
        throw new Error('Invalid storage key');
    }
    if (!['originals', 'previews'].includes(subdir)) {
        throw new Error('Invalid storage subdirectory');
    }
    const baseDir = subdir === 'originals' ? ORIGINALS_DIR : PREVIEWS_DIR;
    const cleanKey = path.basename(key);
    if (cleanKey !== key) {
        throw new Error('Path traversal detected in storage key');
    }
    const resolved = path.resolve(baseDir, cleanKey);
    if (!resolved.startsWith(baseDir + path.sep)) {
        throw new Error('Storage path escapes private root');
    }
    return resolved;
}

const ALLOWED_PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/webm']);
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB

function matchesMagicBytes(buffer, mimeType) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
    if (mimeType === 'image/jpeg') {
        return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    if (mimeType === 'image/png') {
        return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    }
    if (mimeType === 'image/webp') {
        return buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';
    }
    if (mimeType === 'video/mp4') {
        return buffer.slice(4, 8).toString('ascii') === 'ftyp';
    }
    if (mimeType === 'video/webm') {
        return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
    }
    return false;
}

function getExtensionForMime(mimeType) {
    const map = {
        'image/jpeg': '.jpg',
        'image/png': '.png',
        'image/webp': '.webp',
        'video/mp4': '.mp4',
        'video/webm': '.webm'
    };
    return map[mimeType] || '';
}

function validateUploadedMedia(file, expectedCategory = 'any') {
    if (!file || !Buffer.isBuffer(file.buffer)) {
        return { valid: false, error: 'No valid media file buffer provided.' };
    }
    const mime = (file.mimetype || '').toLowerCase();
    const isPhoto = ALLOWED_PHOTO_MIMES.has(mime);
    const isVideo = ALLOWED_VIDEO_MIMES.has(mime);

    if (expectedCategory === 'photo' && !isPhoto) {
        return { valid: false, error: 'Invalid photo MIME type. Only JPEG, PNG, and WebP are allowed.' };
    }
    if (expectedCategory === 'video' && !isVideo) {
        return { valid: false, error: 'Invalid video MIME type. Only MP4 and WebM are allowed.' };
    }
    if (!isPhoto && !isVideo) {
        return { valid: false, error: 'Unsupported media format. Allowed: JPEG, PNG, WebP, MP4, WebM.' };
    }

    const maxBytes = isVideo ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES;
    if (file.buffer.length === 0 || file.buffer.length > maxBytes) {
        return { valid: false, error: `File size must be between 1 byte and ${Math.round(maxBytes / (1024 * 1024))} MB.` };
    }

    if (!matchesMagicBytes(file.buffer, mime)) {
        return { valid: false, error: 'File contents do not match the declared media MIME type.' };
    }

    return { valid: true, mimeType: mime, ext: getExtensionForMime(mime), sizeBytes: file.buffer.length };
}

function savePrivateOriginal(buffer, ext) {
    ensureStorageDirs();
    const safeExt = ext && /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.bin';
    const key = `${crypto.randomUUID()}${safeExt}`;
    const targetPath = safeResolveKey('originals', key);
    fs.writeFileSync(targetPath, buffer);
    return { storageKey: key, sizeBytes: buffer.length };
}

function savePreviewFile(buffer, ext = '.png') {
    ensureStorageDirs();
    const safeExt = ext && /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.png';
    const key = `${crypto.randomUUID()}_preview${safeExt}`;
    const targetPath = safeResolveKey('previews', key);
    fs.writeFileSync(targetPath, buffer);
    return { previewKey: key };
}

function fileExists(subdir, key) {
    try {
        const target = safeResolveKey(subdir, key);
        return fs.existsSync(target);
    } catch {
        return false;
    }
}

function readPrivateFile(subdir, key) {
    const target = safeResolveKey(subdir, key);
    return fs.readFileSync(target);
}

function statPrivateFile(subdir, key) {
    const target = safeResolveKey(subdir, key);
    return fs.statSync(target);
}

function createPrivateReadStream(subdir, key, options) {
    const target = safeResolveKey(subdir, key);
    return fs.createReadStream(target, options);
}

function deletePrivateFile(subdir, key) {
    if (!key) return;
    try {
        const target = safeResolveKey(subdir, key);
        if (fs.existsSync(target)) {
            fs.unlinkSync(target);
        }
    } catch {
        // Ignore missing/invalid cleanup
    }
}

function signMediaUrl(contentId, userId, ttlSeconds = 300) {
    const expires = Math.floor(Date.now() / 1000) + Number(ttlSeconds || 300);
    const payload = `${String(contentId)}:${String(userId)}:${expires}`;
    const sig = crypto
        .createHmac('sha256', getSigningSecret())
        .update(payload)
        .digest('hex');
    return `/media/signed/${encodeURIComponent(String(contentId))}?uid=${encodeURIComponent(String(userId))}&expires=${expires}&sig=${sig}`;
}

function verifyMediaSignature(contentId, userId, expires, sig) {
    if (!contentId || !userId || !expires || !sig) return false;
    const expNum = Number(expires);
    if (!Number.isFinite(expNum) || Math.floor(Date.now() / 1000) > expNum) {
        return false;
    }
    const payload = `${String(contentId)}:${String(userId)}:${expNum}`;
    const expected = crypto
        .createHmac('sha256', getSigningSecret())
        .update(payload)
        .digest('hex');
    const sigBuf = Buffer.from(String(sig), 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
}

module.exports = {
    STORAGE_ROOT,
    ORIGINALS_DIR,
    PREVIEWS_DIR,
    ALLOWED_PHOTO_MIMES,
    ALLOWED_VIDEO_MIMES,
    MAX_PHOTO_BYTES,
    MAX_VIDEO_BYTES,
    ensureStorageDirs,
    safeResolveKey,
    validateUploadedMedia,
    savePrivateOriginal,
    savePreviewFile,
    fileExists,
    readPrivateFile,
    statPrivateFile,
    createPrivateReadStream,
    deletePrivateFile,
    signMediaUrl,
    verifyMediaSignature
};
