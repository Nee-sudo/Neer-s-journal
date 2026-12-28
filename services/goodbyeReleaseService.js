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

function getReleaseTimezone() {
    return process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata';
}

function getTierForQuestion(num) {
    return CURIOSITY_TIERS.find(t => num >= t.min && num <= t.max) || CURIOSITY_TIERS[0];
}

/**
 * Returns flattened list of all 100 questions preserving verbatim question/answer text
 * along with original chapter metadata and Curiosity Category metadata.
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
    const overrideMap = new Map();
    for (const item of customQuestions) {
        const n = Number(item && item.num);
        if (Number.isInteger(n) && n >= 1 && n <= 100) {
            overrideMap.set(n, item);
        }
    }
    return base.map(orig => {
        const ov = overrideMap.get(orig.num);
        if (!ov) return orig;
        const normalizedAnswer = Array.isArray(ov.answer)
            ? ov.answer.map(p => (p && typeof p === 'object' && p.text)
                ? { text: String(p.text), bold: Boolean(p.bold) }
                : String(p ?? ''))
            : (typeof ov.answer === 'string' && ov.answer.trim()
                ? ov.answer.split(/\r?\n\s*\r?\n/).map(s => s.trim()).filter(Boolean)
                : orig.answer);
        return {
            ...orig,
            question: (typeof ov.question === 'string' && ov.question.trim()) ? ov.question.trim() : orig.question,
            answer: normalizedAnswer.length > 0 ? normalizedAnswer : orig.answer,
            chapterTitle: (typeof ov.chapterTitle === 'string' && ov.chapterTitle.trim()) ? ov.chapterTitle.trim() : orig.chapterTitle
        };
    });
}

function getQuestionByNum(num, customQuestions = null) {
    const n = Number(num);
    if (!Number.isInteger(n) || n < 1 || n > 100) return null;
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
 * Evaluates sequential daily window release & 6:30 AM re-lock state:
 * - Questions are unblocked strictly between 11:00 PM and 6:30 AM (in configured timezone).
 * - A question that has been READ is automatically locked again at the next 6:30 AM after it was read
 *   (stays readable for the remainder of that same 11:00 PM – 6:30 AM window, then locks permanently).
 * - The next unread sequential question unlocks at the next 11:00 PM after the previous question was read.
 */
function evaluateReleaseState(progressRecord, now = new Date(), customTimezone = null, customQuestions = null) {
    const timeZone = customTimezone || getReleaseTimezone();
    const rawReads = (progressRecord && Array.isArray(progressRecord.questionsRead))
        ? progressRecord.questionsRead
        : [];
    const readMap = new Map();
    for (const r of rawReads) {
        if (r && Number.isInteger(Number(r.num)) && Number(r.num) >= 1 && Number(r.num) <= 100) {
            readMap.set(Number(r.num), r.readAt ? new Date(r.readAt) : null);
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

        if (isRead && readAt) {
            // Read questions re-lock permanently at the 6:30 AM following their readAt
            const relockTime = getNextLockAt(readAt, timeZone);
            if (now.getTime() >= relockTime.getTime()) {
                unlocked = false;
                relocked = true;
            } else if (windowOpen) {
                unlocked = true;
                locksAt = relockTime;
            } else {
                // Read outside window (rare edge case) -> locked once 6:30 AM arrives or immediately outside window
                unlocked = false;
                relocked = true;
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
            const prevReadAt = readMap.get(q.num - 1) || null;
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
    const neutralSections = CURIOSITY_TIERS.map((tier, idx) => ({
        id: `part-${idx + 1}`,
        partNumber: idx + 1,
        accent: tier.accent,
        accentSoft: tier.accentSoft,
        accentBorder: tier.accentBorder,
        questions: statuses
            .filter(s => s.num >= tier.min && s.num <= tier.max)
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
    }));

    const readCount = readMap.size;
    const remainingCount = Math.max(0, 100 - readCount);
    const percentComplete = Math.min(100, Math.round((readCount / 100) * 100));
    const currentQuestionNum = highestUnlocked || firstEligibleUnread || 1;
    const upcomingReleaseAt = nextUnlockAt || getNextReleaseAt(now, timeZone);

    return {
        timeZone,
        windowOpen,
        releaseLabel: '11:00 PM',
        lockLabel: '6:30 AM',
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
