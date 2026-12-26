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
 * Computes the next 12:30 AM (00:30) local release timestamp in the configured timezone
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

    // Candidate: 00:30:00 local time on the same calendar day
    let candidateLocalMs = Date.UTC(
        localDate.getUTCFullYear(),
        localDate.getUTCMonth(),
        localDate.getUTCDate(),
        0, 30, 0, 0
    );

    // If 12:30 AM today has already passed or equals now, move to 12:30 AM tomorrow
    if (candidateLocalMs <= localMs) {
        candidateLocalMs += 24 * 60 * 60 * 1000;
    }

    return new Date(candidateLocalMs - offsetMs);
}

/**
 * Evaluates sequential 12:30 AM release status for all 100 questions based on
 * the visitor's existing reading progress record.
 * - Question 1 is always unlocked.
 * - Question N (N > 1) unlocks only after Question N-1 has been read AND
 *   the next 12:30 AM release window after Question N-1's readAt has arrived.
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

    const allQuestions = getAllQuestionsFlat(customQuestions);
    let highestUnlocked = 1;
    let nextUnlockAt = null;
    const statuses = [];

    for (let i = 0; i < allQuestions.length; i++) {
        const q = allQuestions[i];
        const readAt = readMap.get(q.num) || null;
        const isRead = readMap.has(q.num);

        let unlocked = false;
        let unlocksAt = null;

        if (q.num === 1) {
            unlocked = true;
        } else {
            const prevReadAt = readMap.get(q.num - 1) || null;
            if (prevReadAt) {
                const candidateUnlock = getNextReleaseAt(prevReadAt, timeZone);
                if (now.getTime() >= candidateUnlock.getTime()) {
                    unlocked = true;
                } else {
                    unlocksAt = candidateUnlock;
                    if (!nextUnlockAt) nextUnlockAt = candidateUnlock;
                }
            }
        }

        if (unlocked && q.num > highestUnlocked) {
            highestUnlocked = q.num;
        }

        statuses.push({
            num: q.num,
            question: q.question,
            chapterId: q.chapterId,
            chapterNumber: q.chapterNumber,
            chapterTitle: q.chapterTitle,
            isFinal: q.isFinal,
            tier: q.tier,
            status: isRead ? 'read' : (unlocked ? 'unlocked' : 'locked'),
            unlocked,
            isRead,
            readAt,
            unlocksAt
        });
    }

    // Build neutral visitor groups (01–20, 21–40, etc.) WITHOUT exposing curiosity ranking labels
    const neutralSections = CURIOSITY_TIERS.map((tier, idx) => ({
        id: `part-${idx + 1}`,
        rangeLabel: tier.rangeLabel,
        partNumber: idx + 1,
        accent: tier.accent,
        accentSoft: tier.accentSoft,
        accentBorder: tier.accentBorder,
        questions: statuses
            .filter(s => s.num >= tier.min && s.num <= tier.max)
            .map(s => ({
                num: s.num,
                question: s.question,
                chapterNumber: s.chapterNumber,
                status: s.status,
                unlocked: s.unlocked,
                isRead: s.isRead,
                readAt: s.readAt,
                unlocksAt: s.unlocksAt
            }))
    }));

    const readCount = readMap.size;
    const remainingCount = Math.max(0, 100 - readCount);
    const percentComplete = Math.min(100, Math.round((readCount / 100) * 100));
    const currentQuestionNum = Math.min(100, highestUnlocked);

    // Display timestamp for "Next answer available at 12:30 AM"
    const upcomingReleaseAt = nextUnlockAt || getNextReleaseAt(now, timeZone);

    return {
        timeZone,
        releaseLabel: '12:30 AM',
        readCount,
        remainingCount,
        percentComplete,
        highestUnlocked,
        currentQuestionNum,
        nextUnlockAt: nextUnlockAt ? nextUnlockAt.toISOString() : null,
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
    evaluateReleaseState,
    formatDisplayDateTime
};
