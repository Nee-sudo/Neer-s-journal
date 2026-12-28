const crypto = require('crypto');
const mongoose = require('mongoose');
const GoodbyeDpPhoto = require('../models/goodbyeDpPhoto');
const GoodbyeAnalyticsConfig = require('../models/goodbyeAnalyticsConfig');

const MAX_DP_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB per icon photo (safe for MongoDB & Vercel)
const MAX_BULK_UPLOAD_COUNT = 20;
const VALID_MODES = ['schedule', 'rotate', 'schedule_then_rotate'];
const VALID_ORDERS = ['sequential', 'random'];

function isValidTimezone(tz) {
    if (!tz || typeof tz !== 'string') return false;
    try {
        Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
        return true;
    } catch (_) {
        return false;
    }
}

function getDefaultDpSchedule() {
    return {
        enabled: false,
        mode: 'schedule_then_rotate',
        timezone: process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata',
        rotateIntervalMinutes: 60,
        rotateIntervalSeconds: 3600,
        rotateHours: 1,
        rotateMinutes: 0,
        rotateSeconds: 0,
        rotateOrder: 'sequential',
        defaultPhotoId: null,
        slots: []
    };
}

function splitIntervalSeconds(totalSeconds) {
    const safe = Math.min(604800, Math.max(1, Math.floor(Number(totalSeconds) || 3600)));
    const rotateHours = Math.floor(safe / 3600);
    const rotateMinutes = Math.floor((safe % 3600) / 60);
    const rotateSeconds = safe % 60;
    return { rotateIntervalSeconds: safe, rotateHours, rotateMinutes, rotateSeconds, rotateIntervalMinutes: Math.max(1, Math.ceil(safe / 60)) };
}

function normalizeDpSchedule(raw) {
    const base = getDefaultDpSchedule();
    if (!raw || typeof raw !== 'object') return base;

    const mode = VALID_MODES.includes(raw.mode) ? raw.mode : base.mode;
    const timezone = isValidTimezone(raw.timezone) ? raw.timezone.trim() : base.timezone;

    let rawTotalSeconds = null;
    if (raw.rotateHours !== undefined || raw.rotateMinutes !== undefined || raw.rotateSeconds !== undefined) {
        const h = Math.max(0, Math.floor(Number(raw.rotateHours) || 0));
        const m = Math.max(0, Math.floor(Number(raw.rotateMinutes) || 0));
        const s = Math.max(0, Math.floor(Number(raw.rotateSeconds) || 0));
        rawTotalSeconds = h * 3600 + m * 60 + s;
    } else if (raw.rotateIntervalSeconds !== undefined && Number.isFinite(Number(raw.rotateIntervalSeconds))) {
        rawTotalSeconds = Math.floor(Number(raw.rotateIntervalSeconds));
    } else if (raw.rotateIntervalMinutes !== undefined && Number.isFinite(Number(raw.rotateIntervalMinutes))) {
        rawTotalSeconds = Math.floor(Number(raw.rotateIntervalMinutes) * 60);
    }
    const interval = splitIntervalSeconds(rawTotalSeconds === null ? base.rotateIntervalSeconds : rawTotalSeconds);
    const rotateOrder = VALID_ORDERS.includes(raw.rotateOrder) ? raw.rotateOrder : base.rotateOrder;
    const defaultPhotoId = raw.defaultPhotoId && mongoose.Types.ObjectId.isValid(String(raw.defaultPhotoId))
        ? String(raw.defaultPhotoId)
        : null;

    const slots = Array.isArray(raw.slots)
        ? raw.slots
            .slice(0, 50)
            .map((s, idx) => {
                if (!s || typeof s !== 'object') return null;
                const startTime = typeof s.startTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s.startTime.trim())
                    ? s.startTime.trim()
                    : null;
                const endTime = typeof s.endTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s.endTime.trim())
                    ? s.endTime.trim()
                    : null;
                if (!startTime || !endTime) return null;

                const days = Array.isArray(s.days)
                    ? Array.from(new Set(s.days.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))).sort()
                    : [];
                const specificDate = typeof s.specificDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.specificDate.trim())
                    ? s.specificDate.trim()
                    : '';
                const photoIds = Array.isArray(s.photoIds)
                    ? Array.from(new Set(s.photoIds.map(String).filter(id => mongoose.Types.ObjectId.isValid(id))))
                    : [];
                const slotOrder = VALID_ORDERS.includes(s.rotateOrder) ? s.rotateOrder : rotateOrder;
                const label = String(s.label || `Slot ${idx + 1}`).trim().slice(0, 60);
                const id = typeof s.id === 'string' && s.id.trim()
                    ? s.id.trim().slice(0, 40)
                    : `slot_${crypto.randomBytes(4).toString('hex')}`;

                return {
                    id,
                    label,
                    startTime,
                    endTime,
                    days,
                    specificDate,
                    photoIds,
                    rotateOrder: slotOrder,
                    enabled: s.enabled !== false
                };
            })
            .filter(Boolean)
        : [];

    return {
        enabled: Boolean(raw.enabled),
        mode,
        timezone,
        rotateIntervalMinutes: interval.rotateIntervalMinutes,
        rotateIntervalSeconds: interval.rotateIntervalSeconds,
        rotateHours: interval.rotateHours,
        rotateMinutes: interval.rotateMinutes,
        rotateSeconds: interval.rotateSeconds,
        rotateOrder,
        defaultPhotoId,
        slots
    };
}

async function getEffectiveDpSchedule() {
    let cfg = await GoodbyeAnalyticsConfig.findOne({ key: 'default' });
    if (!cfg) {
        cfg = await GoodbyeAnalyticsConfig.create({
            key: 'default',
            updatedBy: 'system'
        });
    }
    return { cfg, schedule: normalizeDpSchedule(cfg.dpSchedule) };
}

function getLocalClockParts(date, timeZone) {
    const d = date instanceof Date ? date : new Date(date);
    const tz = isValidTimezone(timeZone) ? timeZone : 'Asia/Kolkata';
    const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });
    const parts = {};
    for (const p of dtf.formatToParts(d)) {
        parts[p.type] = p.value;
    }
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const hourNum = parts.hour === '24' ? 0 : Number(parts.hour);
    const minNum = Number(parts.minute);
    return {
        dateStr: `${parts.year}-${parts.month}-${parts.day}`,
        dayOfWeek: dayMap[parts.weekday] !== undefined ? dayMap[parts.weekday] : d.getUTCDay(),
        minutesOfDay: hourNum * 60 + minNum,
        clockLabel: `${String(hourNum).padStart(2, '0')}:${String(minNum).padStart(2, '0')}`
    };
}

function parseTimeToMinutes(hhmm) {
    if (typeof hhmm !== 'string') return null;
    const m = hhmm.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

function isMinutesInWindow(nowMins, startMins, endMins) {
    if (startMins === null || endMins === null) return false;
    if (startMins === endMins) return true; // full 24h slot
    if (startMins < endMins) return nowMins >= startMins && nowMins < endMins;
    // Midnight-crossing window (e.g., 23:00 -> 06:30)
    return nowMins >= startMins || nowMins < endMins;
}

function matchesSlotAt(slot, localParts) {
    if (!slot || slot.enabled === false) return false;
    const startMins = parseTimeToMinutes(slot.startTime);
    const endMins = parseTimeToMinutes(slot.endTime);
    if (!isMinutesInWindow(localParts.minutesOfDay, startMins, endMins)) {
        return false;
    }
    if (slot.specificDate) {
        return slot.specificDate === localParts.dateStr;
    }
    if (Array.isArray(slot.days) && slot.days.length > 0) {
        // For midnight-crossing windows in the post-midnight half, check the day the window started
        const checkDay = (startMins > endMins && localParts.minutesOfDay < endMins)
            ? (localParts.dayOfWeek + 6) % 7
            : localParts.dayOfWeek;
        return slot.days.includes(checkDay);
    }
    return true;
}

function pickFromCandidates(candidates, { now, intervalSeconds, intervalMinutes, order, salt = 'pool' }) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const secs = Number.isFinite(Number(intervalSeconds)) && Number(intervalSeconds) >= 1
        ? Number(intervalSeconds)
        : Math.max(1, Number(intervalMinutes) || 60) * 60;
    const intervalMs = secs * 1000;
    const bucket = Math.floor((now instanceof Date ? now.getTime() : new Date(now).getTime()) / intervalMs);
    if (order === 'random') {
        const digest = crypto.createHash('sha256').update(`${salt}:${bucket}`).digest();
        const idx = digest.readUInt32BE(0) % candidates.length;
        return candidates[idx];
    }
    return candidates[bucket % candidates.length];
}

function computeVersionTag(photoId, mimeType, sha256) {
    if (!photoId) return 'default';
    return crypto
        .createHash('sha256')
        .update(`${photoId}|${mimeType || ''}|${sha256 || ''}`)
        .digest('hex')
        .slice(0, 12);
}

/**
 * Resolves the SINGLE active DP photo for the given timestamp purely on the backend.
 * Bulk photos stay completely private in MongoDB; only the active photo is returned.
 */
async function resolveActiveDp(now = new Date(), { includeData = true } = {}) {
    const { schedule } = await getEffectiveDpSchedule();
    const localParts = getLocalClockParts(now, schedule.timezone);

    if (!schedule.enabled) {
        return {
            source: 'default',
            photoId: null,
            mimeType: 'image/jpeg',
            data: null,
            versionTag: 'default',
            matchedSlotLabel: null,
            matchedReason: 'schedule_disabled',
            timezone: schedule.timezone,
            localClock: localParts.clockLabel,
            localDate: localParts.dateStr
        };
    }

    const enabledPhotos = await GoodbyeDpPhoto.find({ enabled: true }).sort({ createdAt: 1 });
    const photos = Array.isArray(enabledPhotos) ? enabledPhotos : [];
    const photoMap = new Map(photos.map(p => [String(p._id), p]));

    let selected = null;
    let matchedSlotLabel = null;
    let matchedReason = 'fallback_default';

    // 1. Check custom time slots first when mode is 'schedule' or 'schedule_then_rotate'
    if (schedule.mode === 'schedule' || schedule.mode === 'schedule_then_rotate') {
        const activeSlots = (schedule.slots || []).filter(s => matchesSlotAt(s, localParts));
        // Specific-date slots take priority over recurring slots
        activeSlots.sort((a, b) => (b.specificDate ? 1 : 0) - (a.specificDate ? 1 : 0));

        for (const slot of activeSlots) {
            const assigned = (slot.photoIds || [])
                .map(id => photoMap.get(String(id)))
                .filter(Boolean);
            const pool = assigned.length > 0 ? assigned : [];
            if (pool.length > 0) {
                selected = pickFromCandidates(pool, {
                    now,
                    intervalSeconds: schedule.rotateIntervalSeconds,
                    order: slot.rotateOrder || schedule.rotateOrder,
                    salt: `slot:${slot.id}`
                });
                matchedSlotLabel = slot.label;
                matchedReason = slot.specificDate ? 'date_slot' : 'time_slot';
                break;
            }
        }
    }

    // 2. Dynamic backend pool rotation when mode is 'rotate' or fallback in 'schedule_then_rotate'
    if (!selected && photos.length > 0 && (schedule.mode === 'rotate' || schedule.mode === 'schedule_then_rotate')) {
        selected = pickFromCandidates(photos, {
            now,
            intervalSeconds: schedule.rotateIntervalSeconds,
            order: schedule.rotateOrder,
            salt: 'global_pool'
        });
        matchedReason = 'auto_rotate';
    }

    // 3. Configured default photo fallback
    if (!selected && schedule.defaultPhotoId && photoMap.has(String(schedule.defaultPhotoId))) {
        selected = photoMap.get(String(schedule.defaultPhotoId));
        matchedReason = 'default_photo';
    }

    if (!selected) {
        return {
            source: 'default',
            photoId: null,
            mimeType: 'image/jpeg',
            data: null,
            versionTag: 'default',
            matchedSlotLabel: null,
            matchedReason: 'static_eye_emblem',
            timezone: schedule.timezone,
            localClock: localParts.clockLabel,
            localDate: localParts.dateStr
        };
    }

    const photoId = String(selected._id);
    const intervalMs = Math.max(1, Number(schedule.rotateIntervalSeconds) || 3600) * 1000;
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const nextChangeInMs = Math.max(1000, intervalMs - (nowMs % intervalMs));
    return {
        source: 'photo',
        photoId,
        label: selected.label,
        mimeType: selected.mimeType,
        data: includeData ? selected.data : null,
        versionTag: computeVersionTag(photoId, selected.mimeType, selected.sha256),
        nextChangeInMs,
        matchedSlotLabel,
        matchedReason,
        timezone: schedule.timezone,
        localClock: localParts.clockLabel,
        localDate: localParts.dateStr
    };
}

/**
 * Removes any deleted photo ID from dpSchedule.slots and defaultPhotoId cleanly.
 */
async function removePhotoFromSchedule(photoId) {
    const cleanId = String(photoId || '');
    if (!cleanId) return;
    const { cfg, schedule } = await getEffectiveDpSchedule();
    let changed = false;
    if (schedule.defaultPhotoId === cleanId) {
        schedule.defaultPhotoId = null;
        changed = true;
    }
    const nextSlots = (schedule.slots || []).map(slot => {
        const filtered = (slot.photoIds || []).filter(id => id !== cleanId);
        if (filtered.length !== (slot.photoIds || []).length) changed = true;
        return { ...slot, photoIds: filtered };
    });
    if (changed) {
        cfg.dpSchedule = { ...schedule, slots: nextSlots };
        if (typeof cfg.markModified === 'function') cfg.markModified('dpSchedule');
        if (typeof cfg.save === 'function') await cfg.save();
    }
}

module.exports = {
    MAX_DP_PHOTO_BYTES,
    MAX_BULK_UPLOAD_COUNT,
    VALID_MODES,
    VALID_ORDERS,
    isValidTimezone,
    getDefaultDpSchedule,
    normalizeDpSchedule,
    getEffectiveDpSchedule,
    getLocalClockParts,
    parseTimeToMinutes,
    isMinutesInWindow,
    matchesSlotAt,
    pickFromCandidates,
    resolveActiveDp,
    removePhotoFromSchedule
};
