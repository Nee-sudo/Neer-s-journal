const GOODBYE_CONTENT = require('../data/goodbyeQuestions');

const CURIOSITY_TIERS = [
    {
        id: 'weak',
        slug: 'weak-curiosity',
        rangeLabel: '01–20',
        min: 1,
        max: 20,
        title: 'Weak Curiosity',
        description: 'Soft thoughts, warm memories, and the little impressions that started everything.',
        accent: '#818cf8',
        accentSoft: 'rgba(129, 140, 248, 0.14)',
        accentBorder: 'rgba(129, 140, 248, 0.32)',
        icon: 'fa-feather-alt'
    },
    {
        id: 'growing',
        slug: 'growing-curiosity',
        rangeLabel: '21–40',
        min: 21,
        max: 40,
        title: 'Growing Curiosity',
        description: 'Shared conversations, late-night calls, and the future once imagined.',
        accent: '#a78bfa',
        accentSoft: 'rgba(167, 139, 250, 0.14)',
        accentBorder: 'rgba(167, 139, 250, 0.32)',
        icon: 'fa-moon'
    },
    {
        id: 'deeper',
        slug: 'deeper-curiosity',
        rangeLabel: '41–60',
        min: 41,
        max: 60,
        title: 'Deeper Curiosity',
        description: 'Silence, distance, honesty, and the weight of things left unsaid.',
        accent: '#e879f9',
        accentSoft: 'rgba(232, 121, 249, 0.12)',
        accentBorder: 'rgba(232, 121, 249, 0.30)',
        icon: 'fa-water'
    },
    {
        id: 'strong',
        slug: 'strong-curiosity',
        rangeLabel: '61–80',
        min: 61,
        max: 80,
        title: 'Strong Curiosity',
        description: 'Emotional sacrifices, reflections, and why stepping away became necessary.',
        accent: '#f59e0b',
        accentSoft: 'rgba(245, 158, 11, 0.12)',
        accentBorder: 'rgba(245, 158, 11, 0.32)',
        icon: 'fa-fire-alt'
    },
    {
        id: 'highest',
        slug: 'highest-curiosity',
        rangeLabel: '81–100',
        min: 81,
        max: 100,
        title: 'Highest Curiosity',
        description: 'Reminders for the future, final truths, and the last goodbye.',
        accent: '#e6c07b',
        accentSoft: 'rgba(230, 192, 123, 0.14)',
        accentBorder: 'rgba(230, 192, 123, 0.38)',
        icon: 'fa-crown'
    }
];

function getDefaultReadQ1Timestamp(now = new Date()) {
    const ref = now instanceof Date ? now : new Date(now);
    return new Date(ref.getTime() - 48 * 60 * 60 * 1000);
}

function getReleaseTimezone() {
    return process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata';
}

function getTierForQuestion(num) {
    const matched = CURIOSITY_TIERS.find(t => num >= t.min && num <= t.max);
    if (matched) return matched;
    if (num > CURIOSITY_TIERS[CURIOSITY_TIERS.length - 1].max) {
        return CURIOSITY_TIERS[CURIOSITY_TIERS.length - 1];
    }
    return CURIOSITY_TIERS[0];
}

function sanitizeSafeHttpUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.href;
    } catch (_) {
        return null;
    }
}

function normalizeStoredAnswer(rawAnswer, fallbackAnswer = []) {
    if (Array.isArray(rawAnswer)) {
        const normalized = [];
        for (const p of rawAnswer) {
            if (p && typeof p === 'object' && !Array.isArray(p)) {
                if (Array.isArray(p.links)) {
                    const links = p.links
                        .map(item => {
                            if (!item || typeof item !== 'object') return null;
                            const safeUrl = sanitizeSafeHttpUrl(item.link || item.url);
                            if (!safeUrl) return null;
                            const rawText = item.text !== undefined ? item.text : item.label;
                            const text = String(rawText || safeUrl).trim() || safeUrl;
                            return { link: safeUrl, text };
                        })
                        .filter(Boolean);
                    if (links.length > 0) normalized.push({ links });
                } else if (p.text !== undefined) {
                    const text = String(p.text);
                    if (text.trim()) normalized.push({ text, bold: Boolean(p.bold) });
                }
            } else if (typeof p === 'string') {
                if (p.trim()) normalized.push(p);
            }
        }
        return normalized.length > 0 ? normalized : fallbackAnswer;
    }
    if (typeof rawAnswer === 'string' && rawAnswer.trim()) {
        const parts = rawAnswer.split(/\r?\n\s*\r?\n/).map(s => s.trim()).filter(Boolean);
        return parts.length > 0 ? parts : fallbackAnswer;
    }
    return fallbackAnswer;
}

/**
 * Returns flattened list of all questions (base 100 plus any custom questions beyond 100)
 * preserving verbatim question/answer text along with chapter and Curiosity Category metadata.
 */
function getAllQuestionsFlat(customQuestions = null) {
    const base = [];
    for (const ch of GOODBYE_CONTENT.chapters) {
        for (const q of ch.questions) {
            base.push({
                num: q.num,
                question: q.question,
                answer: q.answer,
                chapterId: ch.id,
                chapterNumber: ch.number,
                chapterTitle: ch.title,
                chapterNote: ch.note || null,
                isFinal: Boolean(ch.isFinal),
                tier: getTierForQuestion(q.num)
            });
        }
    }
    if (!Array.isArray(customQuestions) || customQuestions.length === 0) {
        return base;
    }
    const baseNums = new Set(base.map(q => q.num));
    const overrideMap = new Map();
    for (const item of customQuestions) {
        const n = Number(item && item.num);
        if (Number.isInteger(n) && n >= 1) {
            overrideMap.set(n, item);
        }
    }

    const merged = base.map(orig => {
        const ov = overrideMap.get(orig.num);
        if (!ov) return orig;
        const normalizedAnswer = normalizeStoredAnswer(ov.answer, orig.answer);
        const chapterNumber = (Number.isInteger(Number(ov.chapterNumber)) && Number(ov.chapterNumber) >= 1)
            ? Number(ov.chapterNumber)
            : orig.chapterNumber;
        return {
            ...orig,
            chapterNumber,
            chapterId: `chapter-${chapterNumber}`,
            question: (typeof ov.question === 'string' && ov.question.trim()) ? ov.question.trim() : orig.question,
            answer: normalizedAnswer.length > 0 ? normalizedAnswer : orig.answer,
            chapterTitle: (typeof ov.chapterTitle === 'string' && ov.chapterTitle.trim()) ? ov.chapterTitle.trim() : orig.chapterTitle
        };
    });

    const lastBase = base[base.length - 1];
    const extras = [];
    for (const [n, ov] of overrideMap.entries()) {
        if (baseNums.has(n)) continue;
        const qText = (typeof ov.question === 'string') ? ov.question.trim() : '';
        const normalizedAnswer = normalizeStoredAnswer(ov.answer, []);
        if (!qText || normalizedAnswer.length === 0) continue;
        const chapterNumber = (Number.isInteger(Number(ov.chapterNumber)) && Number(ov.chapterNumber) >= 1)
            ? Number(ov.chapterNumber)
            : (lastBase ? lastBase.chapterNumber : 9);
        const chapterTitle = (typeof ov.chapterTitle === 'string' && ov.chapterTitle.trim())
            ? ov.chapterTitle.trim()
            : (lastBase ? lastBase.chapterTitle : 'The Last Question');
        extras.push({
            num: n,
            question: qText,
            answer: normalizedAnswer,
            chapterId: `chapter-${chapterNumber}`,
            chapterNumber,
            chapterTitle,
            chapterNote: null,
            isFinal: true,
            tier: getTierForQuestion(n)
        });
    }

    if (extras.length > 0) {
        extras.sort((a, b) => a.num - b.num);
        return [...merged, ...extras].sort((a, b) => a.num - b.num);
    }
    return merged;
}

function getQuestionByNum(num, customQuestions = null) {
    const n = Number(num);
    if (!Number.isInteger(n) || n < 1) return null;
    return getAllQuestionsFlat(customQuestions).find(q => q.num === n) || null;
}

/**
 * Computes the next 11:00 PM (23:00) local release timestamp in the configured timezone
 * strictly after the provided reference date.
 * Uses pure Intl.DateTimeFormat offset math so zero extra dependencies are needed.
 */
function getTimezoneOffsetMs(date, timeZone) {
    try {
        const dtf = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });
        const parts = dtf.formatToParts(date);
        const map = {};
        for (const p of parts) map[p.type] = p.value;
        const h = map.hour === '24' ? '00' : map.hour;
        const tzAsUtc = Date.UTC(
            Number(map.year),
            Number(map.month) - 1,
            Number(map.day),
            Number(h),
            Number(map.minute),
            Number(map.second)
        );
        return tzAsUtc - date.getTime();
    } catch (_) {
        // Fallback to IST (+05:30) if timezone string is invalid
        return (5 * 60 + 30) * 60 * 1000;
    }
}

function getNextReleaseAt(afterDate = new Date(), timeZone = getReleaseTimezone()) {
    const ref = afterDate instanceof Date ? afterDate : new Date(afterDate);
    const offsetMs = getTimezoneOffsetMs(ref, timeZone);
    const localMs = ref.getTime() + offsetMs;
    const localDate = new Date(localMs);

    // Candidate: 23:00:00 (11:00 PM) local time on the same calendar day
    let candidateLocalMs = Date.UTC(
        localDate.getUTCFullYear(),
        localDate.getUTCMonth(),
        localDate.getUTCDate(),
        23, 0, 0, 0
    );

    if (candidateLocalMs <= localMs) {
        candidateLocalMs += 24 * 60 * 60 * 1000;
    }

    return new Date(candidateLocalMs - offsetMs);
}

/**
 * Computes the next 6:30 AM (06:30) local re-lock timestamp strictly after the given date.
 */
function getNextLockAt(afterDate = new Date(), timeZone = getReleaseTimezone()) {
    const ref = afterDate instanceof Date ? afterDate : new Date(afterDate);
    const offsetMs = getTimezoneOffsetMs(ref, timeZone);
    const localMs = ref.getTime() + offsetMs;
    const localDate = new Date(localMs);

    // Candidate: 06:30:00 (6:30 AM) local time on the same calendar day
    let candidateLocalMs = Date.UTC(
        localDate.getUTCFullYear(),
        localDate.getUTCMonth(),
        localDate.getUTCDate(),
        6, 30, 0, 0
    );

    if (candidateLocalMs <= localMs) {
        candidateLocalMs += 24 * 60 * 60 * 1000;
    }

    return new Date(candidateLocalMs - offsetMs);
}

/**
 * Returns true strictly during the daily reading window: 11:00 PM (inclusive) to 6:30 AM (exclusive).
 */
function isInsideReadingWindow(date = new Date(), timeZone = getReleaseTimezone()) {
    const ref = date instanceof Date ? date : new Date(date);
    const offsetMs = getTimezoneOffsetMs(ref, timeZone);
    const localDate = new Date(ref.getTime() + offsetMs);
    const mins = localDate.getUTCHours() * 60 + localDate.getUTCMinutes();
    return mins >= 23 * 60 || mins < 6 * 60 + 30;
}

/**
 * Evaluates sequential daily window release & 6:30 AM lock state:
 * - Questions (including already-read questions) are accessible strictly between 11:00 PM and 6:30 AM
 *   (in configured timezone).
 * - Already-read questions lock outside that window and reopen every night at 11:00 PM – 6:30 AM.
 * - The next unread sequential question unlocks at the next 11:00 PM after the previous question was read.
 */
function evaluateReleaseState(progressRecord, now = new Date(), customTimezone = null, customQuestions = null) {
    const timeZone = customTimezone || getReleaseTimezone();
    const rawReads = (progressRecord && Array.isArray(progressRecord.questionsRead))
        ? progressRecord.questionsRead
        : [];
    const readMap = new Map();
    for (const r of rawReads) {
        const rNum = Number(r && r.num);
        if (r && Number.isInteger(rNum) && rNum >= 1) {
            readMap.set(rNum, r.readAt ? new Date(r.readAt) : null);
        }
    }

    const windowOpen = isInsideReadingWindow(now, timeZone);
    const nextWindowOpenAt = windowOpen ? null : getNextReleaseAt(now, timeZone);
    const currentWindowCloseAt = windowOpen ? getNextLockAt(now, timeZone) : null;

    const allQuestions = getAllQuestionsFlat(customQuestions);
    let highestUnlocked = null;
    let firstEligibleUnread = null;
    let nextUnlockAt = null;
    const statuses = [];

    for (let i = 0; i < allQuestions.length; i++) {
        const q = allQuestions[i];
        const readAt = readMap.get(q.num) || null;
        const isRead = readMap.has(q.num);

        let unlocked = false;
        let relocked = false;
        let unlocksAt = null;
        let locksAt = null;

        if (isRead) {
            // Already-read questions are unlocked every night between 11:00 PM and 6:30 AM,
            // and locked outside that window until the next 11:00 PM.
            if (windowOpen) {
                unlocked = true;
                relocked = false;
                locksAt = currentWindowCloseAt;
            } else {
                unlocked = false;
                relocked = true;
                unlocksAt = nextWindowOpenAt;
                if (!nextUnlockAt) nextUnlockAt = unlocksAt;
            }
        } else if (q.num === 1) {
            if (windowOpen) {
                unlocked = true;
                locksAt = currentWindowCloseAt;
            } else {
                unlocked = false;
                unlocksAt = nextWindowOpenAt;
                if (!nextUnlockAt) nextUnlockAt = unlocksAt;
            }
            if (firstEligibleUnread === null) firstEligibleUnread = q.num;
        } else {
            const prevQuestion = allQuestions[i - 1];
            const prevReadAt = prevQuestion ? (readMap.get(prevQuestion.num) || null) : null;
            if (prevReadAt) {
                const candidateUnlock = getNextReleaseAt(prevReadAt, timeZone);
                if (now.getTime() >= candidateUnlock.getTime()) {
                    if (windowOpen) {
                        unlocked = true;
                        locksAt = currentWindowCloseAt;
                    } else {
                        unlocked = false;
                        unlocksAt = nextWindowOpenAt;
                        if (!nextUnlockAt) nextUnlockAt = unlocksAt;
                    }
                } else {
                    unlocked = false;
                    unlocksAt = candidateUnlock;
                    if (!nextUnlockAt) nextUnlockAt = unlocksAt;
                }
                if (firstEligibleUnread === null) firstEligibleUnread = q.num;
            } else {
                unlocked = false;
            }
        }

        if (unlocked) {
            highestUnlocked = q.num;
        }

        const status = relocked
            ? 'relocked'
            : (isRead ? (unlocked ? 'read' : 'locked') : (unlocked ? 'unlocked' : 'locked'));

        statuses.push({
            num: q.num,
            question: q.question,
            chapterId: q.chapterId,
            chapterNumber: q.chapterNumber,
            chapterTitle: q.chapterTitle,
            isFinal: q.isFinal,
            tier: q.tier,
            status,
            unlocked,
            isRead,
            relocked,
            readAt,
            unlocksAt,
            locksAt
        });
    }

    // Build neutral visitor groups WITHOUT exposing curiosity ranking labels or question counts/ranges
    const neutralSections = CURIOSITY_TIERS.map((tier, idx) => {
        const isLastTier = idx === CURIOSITY_TIERS.length - 1;
        return {
            id: `part-${idx + 1}`,
            partNumber: idx + 1,
            accent: tier.accent,
            accentSoft: tier.accentSoft,
            accentBorder: tier.accentBorder,
            questions: statuses
                .filter(s => isLastTier ? s.num >= tier.min : (s.num >= tier.min && s.num <= tier.max))
                .map(s => ({
                    num: s.num,
                    question: s.question,
                    status: s.status,
                    unlocked: s.unlocked,
                    isRead: s.isRead,
                    relocked: s.relocked,
                    readAt: s.readAt,
                    unlocksAt: s.unlocksAt,
                    locksAt: s.locksAt
                }))
        };
    });

    const totalQuestions = allQuestions.length;
    const readCount = readMap.size;
    const remainingCount = Math.max(0, totalQuestions - readCount);
    const percentComplete = Math.min(100, Math.round((readCount / Math.max(1, totalQuestions)) * 100));
    const currentQuestionNum = highestUnlocked || firstEligibleUnread || 1;
    const upcomingReleaseAt = nextUnlockAt || getNextReleaseAt(now, timeZone);

    return {
        timeZone,
        windowOpen,
        releaseLabel: '11:00 PM',
        lockLabel: '6:30 AM',
        totalQuestions,
        readCount,
        remainingCount,
        percentComplete,
        highestUnlocked: highestUnlocked || 0,
        currentQuestionNum,
        nextUnlockAt: nextUnlockAt ? nextUnlockAt.toISOString() : null,
        windowCloseAt: currentWindowCloseAt ? currentWindowCloseAt.toISOString() : null,
        upcomingReleaseAt: upcomingReleaseAt.toISOString(),
        statuses,
        neutralSections
    };
}

/**
 * Formats a date neatly for display in the reader UI.
 */
function formatDisplayDateTime(dateInput, timeZone = getReleaseTimezone()) {
    if (!dateInput) return null;
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(d.getTime())) return null;
    try {
        return d.toLocaleString('en-US', {
            timeZone,
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
        });
    } catch (_) {
        return d.toLocaleString('en-US');
    }
}

module.exports = {
    CURIOSITY_TIERS,
    getDefaultReadQ1Timestamp,
    sanitizeSafeHttpUrl,
    getReleaseTimezone,
    getTierForQuestion,
    getAllQuestionsFlat,
    getQuestionByNum,
    getNextReleaseAt,
    getNextLockAt,
    isInsideReadingWindow,
    evaluateReleaseState,
    formatDisplayDateTime
};
