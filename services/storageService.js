const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const mongoose = require('mongoose');
const PrivateMedia = require('../models/privateMedia');

const STORAGE_ROOT = process.env.PRIVATE_STORAGE_DIR
    ? path.resolve(process.env.PRIVATE_STORAGE_DIR)
    : path.resolve(__dirname, '..', 'private_storage');

const ORIGINALS_DIR = path.join(STORAGE_ROOT, 'originals');
const PREVIEWS_DIR = path.join(STORAGE_ROOT, 'previews');

const DOC_STORAGE_MAX_BYTES = 12 * 1024 * 1024; // 12 MB (safe margin under MongoDB's 16 MB BSON limit)
const GRIDFS_BUCKET_NAME = 'private_media';

function isMongoReady() {
    return mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db);
}

function getGridFsBucket() {
    return new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
        bucketName: GRIDFS_BUCKET_NAME
    });
}

function toNodeBuffer(val) {
    if (!val) return null;
    if (Buffer.isBuffer(val)) return val;
    if (val.buffer) return Buffer.from(val.buffer);
    if (val instanceof Uint8Array) return Buffer.from(val);
    return null;
}

function getMimeForExtension(key) {
    const ext = path.extname(String(key || '')).toLowerCase();
    const map = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm'
    };
    return map[ext] || 'application/octet-stream';
}

function isReadOnlyFsError(err) {
    return Boolean(err && ['EROFS', 'EACCES', 'EPERM', 'ENOENT'].includes(err.code));
}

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

async function saveBufferToStorage(subdir, key, buffer, mimeType) {
    safeResolveKey(subdir, key);
    const resolvedMime = mimeType || getMimeForExtension(key);

    if (isMongoReady()) {
        if (buffer.length > DOC_STORAGE_MAX_BYTES) {
            const bucket = getGridFsBucket();
            await new Promise((resolve, reject) => {
                const uploadStream = bucket.openUploadStream(key, {
                    contentType: resolvedMime,
                    metadata: { subdir, mimeType: resolvedMime }
                });
                uploadStream.on('error', reject);
                uploadStream.on('finish', resolve);
                Readable.from(buffer).pipe(uploadStream);
            });
            await PrivateMedia.create({
                storageKey: key,
                subdir,
                storageType: 'gridfs',
                mimeType: resolvedMime,
                sizeBytes: buffer.length,
                data: null
            });
        } else {
            await PrivateMedia.create({
                storageKey: key,
                subdir,
                storageType: 'doc',
                mimeType: resolvedMime,
                sizeBytes: buffer.length,
                data: buffer
            });
        }
        return { key, sizeBytes: buffer.length };
    }

    // Offline / in-memory mode: write to local private_storage, falling back to PrivateMedia if disk is read-only
    try {
        ensureStorageDirs();
        const targetPath = safeResolveKey(subdir, key);
        fs.writeFileSync(targetPath, buffer);
    } catch (err) {
        if (!isReadOnlyFsError(err)) throw err;
        await PrivateMedia.create({
            storageKey: key,
            subdir,
            storageType: 'doc',
            mimeType: resolvedMime,
            sizeBytes: buffer.length,
            data: buffer
        });
    }
    return { key, sizeBytes: buffer.length };
}

async function savePrivateOriginalAsync(buffer, ext, mimeType) {
    const safeExt = ext && /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.bin';
    const key = `${crypto.randomUUID()}${safeExt}`;
    await saveBufferToStorage('originals', key, buffer, mimeType);
    return { storageKey: key, sizeBytes: buffer.length };
}

async function savePreviewFileAsync(buffer, ext = '.png', mimeType) {
    const safeExt = ext && /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.png';
    const key = `${crypto.randomUUID()}_preview${safeExt}`;
    await saveBufferToStorage('previews', key, buffer, mimeType || getMimeForExtension(safeExt));
    return { previewKey: key };
}

async function findPrivateMediaMeta(subdir, key) {
    safeResolveKey(subdir, key);
    const query = PrivateMedia.findOne({ subdir, storageKey: key });
    const doc = (query && typeof query.select === 'function')
        ? await query.select('storageKey subdir storageType mimeType sizeBytes')
        : await query;
    return doc || null;
}

async function fileExistsAsync(subdir, key) {
    if (!key) return false;
    try {
        safeResolveKey(subdir, key);
        const doc = await findPrivateMediaMeta(subdir, key);
        if (doc) return true;
        return fileExists(subdir, key);
    } catch {
        return false;
    }
}

async function getPrivateMediaInfoAsync(subdir, key) {
    safeResolveKey(subdir, key);
    const doc = await findPrivateMediaMeta(subdir, key);
    if (doc) {
        return {
            source: doc.storageType === 'gridfs' ? 'gridfs' : 'doc',
            mimeType: doc.mimeType || getMimeForExtension(key),
            size: Number(doc.sizeBytes || 0)
        };
    }
    const stat = statPrivateFile(subdir, key);
    return {
        source: 'disk',
        mimeType: getMimeForExtension(key),
        size: stat.size
    };
}

async function statPrivateFileAsync(subdir, key) {
    return getPrivateMediaInfoAsync(subdir, key);
}

async function readPrivateFileAsync(subdir, key) {
    safeResolveKey(subdir, key);
    const doc = await PrivateMedia.findOne({ subdir, storageKey: key });
    if (doc) {
        if (doc.storageType === 'gridfs' && isMongoReady()) {
            const bucket = getGridFsBucket();
            const chunks = [];
            await new Promise((resolve, reject) => {
                const stream = bucket.openDownloadStreamByName(key);
                stream.on('data', chunk => chunks.push(chunk));
                stream.on('error', reject);
                stream.on('end', resolve);
            });
            return Buffer.concat(chunks);
        }
        const buf = toNodeBuffer(doc.data);
        if (buf) return buf;
    }
    return readPrivateFile(subdir, key);
}

async function createPrivateReadStreamAsync(subdir, key, options) {
    safeResolveKey(subdir, key);
    const doc = await PrivateMedia.findOne({ subdir, storageKey: key });
    if (doc) {
        if (doc.storageType === 'gridfs' && isMongoReady()) {
            const bucket = getGridFsBucket();
            const streamOpts = {};
            if (options && typeof options.start === 'number') {
                streamOpts.start = options.start;
            }
            if (options && typeof options.end === 'number') {
                // GridFS end offset is exclusive, whereas fs.createReadStream end is inclusive
                streamOpts.end = options.end + 1;
            }
            return bucket.openDownloadStreamByName(key, streamOpts);
        }
        const buf = toNodeBuffer(doc.data);
        if (buf) {
            if (options && (typeof options.start === 'number' || typeof options.end === 'number')) {
                const start = typeof options.start === 'number' ? options.start : 0;
                const end = typeof options.end === 'number' ? options.end + 1 : buf.length;
                return Readable.from(buf.subarray(start, end));
            }
            return Readable.from(buf);
        }
    }
    return createPrivateReadStream(subdir, key, options);
}

async function deletePrivateFileAsync(subdir, key) {
    if (!key) return;
    try {
        safeResolveKey(subdir, key);
        const doc = await findPrivateMediaMeta(subdir, key);
        if (doc) {
            if (doc.storageType === 'gridfs' && isMongoReady()) {
                const bucket = getGridFsBucket();
                const files = await bucket.find({ filename: key }).toArray();
                for (const file of files) {
                    await bucket.delete(file._id).catch(() => {});
                }
            }
            await PrivateMedia.deleteOne({ subdir, storageKey: key });
        }
    } catch {
        // Ignore missing/invalid DB cleanup
    }
    deletePrivateFile(subdir, key);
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
    getMimeForExtension,
    validateUploadedMedia,
    savePrivateOriginal,
    savePreviewFile,
    fileExists,
    readPrivateFile,
    statPrivateFile,
    createPrivateReadStream,
    deletePrivateFile,
    savePrivateOriginalAsync,
    savePreviewFileAsync,
    fileExistsAsync,
    getPrivateMediaInfoAsync,
    readPrivateFileAsync,
    statPrivateFileAsync,
    createPrivateReadStreamAsync,
    deletePrivateFileAsync,
    signMediaUrl,
    verifyMediaSignature
};
