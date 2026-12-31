const express = require('express');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const sanitizeHtml = require('sanitize-html');

const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeComment = require('../models/goodbyeComment');
const GoodbyeReadingProgress = require('../models/goodbyeReadingProgress');
const GoodbyeEvidence = require('../models/goodbyeEvidence');
const GoodbyeDpPhoto = require('../models/goodbyeDpPhoto');
const { validateUploadedMedia } = require('../services/storageService');
const {
    MAX_DP_PHOTO_BYTES,
    MAX_BULK_UPLOAD_COUNT,
    normalizeDpSchedule,
    getEffectiveDpSchedule,
    resolveActiveDp,
    removePhotoFromSchedule
} = require('../services/goodbyeDpService');
const { PERMISSIONS, ROLES, ALL_PERMISSIONS } = require('../config/permissions');
const { authorize, logAuditAction } = require('../middleware/auth');
const {
    computeVisitorKey,
    normalizeReaderUsername,
    computeGoodbyeReaderKey,
    normalizeCountryCode,
    getIpinfoToken,
    countryCodeToFlag
} = require('../services/geoService');
const {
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
} = require('../services/goodbyeAnalyticsService');
const {
    createEvidenceExport,
    verifyEvidenceExport,
    createPreservationHold,
    releasePreservationHold,
    listEvidenceRecords,
    getPrivacyAuditHistory
} = require('../services/goodbyeEvidenceService');
const {
    CURIOSITY_TIERS,
    getDefaultReadQ1Timestamp,
    sanitizeSafeHttpUrl,
    getAllQuestionsFlat,
    getQuestionByNum,
    evaluateReleaseState,
    formatDisplayDateTime
} = require('../services/goodbyeReleaseService');
const GOODBYE_CONTENT = require('../data/goodbyeQuestions');

const ALLOWED_SECTIONS = [
    'intro',
    'chapter-1',
    'chapter-2',
    'chapter-3',
    'chapter-4',
    'chapter-5',
    'chapter-6',
    'chapter-7',
    'chapter-8',
    'chapter-9',
    'questions',
    'progress',
    'comments',
    'privacy-notice'
];

const goodbyeCommentLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    message: { error: 'Too many comments submitted. Please try again later.' }
});

const goodbyeProgressLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 120,
    message: { error: 'Too many progress updates. Please slow down.' }
});

const goodbyeVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { error: 'Too many verification attempts. Please try again shortly.' }
});

const goodbyeAdminActionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: { error: 'Too many administrative export/evidence requests. Please try again shortly.' }
});

const dpPhotoUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_DP_PHOTO_BYTES,
        files: MAX_BULK_UPLOAD_COUNT
    }
});

const DEFAULT_DP_FILE = path.join(__dirname, '..', 'views', 'img', 'goodbye-eye.jpg');

function sanitizePlainText(input, maxLen = 1000) {
    const cleaned = sanitizeHtml(String(input || ''), { allowedTags: [], allowedAttributes: {} });
    return cleaned
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, '')
        .trim()
        .slice(0, maxLen);
}

function timingSafeMatch(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function isValidTimezone(tz) {
    if (!tz || typeof tz !== 'string') return false;
    try {
        Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Backend enforcement gate: prevents unauthenticated visitors from viewing
 * any question data, reading progress, comments, or answers.
 */
function requireGoodbyeVerified(req, res, next) {
    const isVerified = Boolean(req.session && req.session.goodbyeVerified === true);
    if (isVerified) {
        return next();
    }
    if (req.originalUrl.startsWith('/api/') || req.xhr || (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers.accept.includes('text/html'))) {
        return res.status(401).json({ error: 'Date-of-birth verification required before accessing questions.' });
    }
    return res.redirect('/goodbye');
}

async function getEffectiveReleaseTimezone() {
    const cfg = await getAnalyticsConfig();
    if (cfg && cfg.releaseTimezone && isValidTimezone(cfg.releaseTimezone)) {
        return cfg.releaseTimezone;
    }
    return process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata';
}

function sanitizeLinksBlock(rawLinks) {
    if (!Array.isArray(rawLinks)) return null;
    const links = rawLinks
        .map(item => {
            if (!item || typeof item !== 'object') return null;
            const safeUrl = sanitizeSafeHttpUrl(item.link || item.url);
            if (!safeUrl) return null;
            const rawText = item.text !== undefined ? item.text : item.label;
            const text = sanitizePlainText(rawText, 200) || safeUrl;
            return { link: safeUrl, text };
        })
        .filter(Boolean);
    return links.length > 0 ? { links } : null;
}

function parseMarkdownLinksBlock(block) {
    const lines = String(block || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return null;
    const links = [];
    for (const line of lines) {
        const match = line.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/i);
        if (!match) return null;
        const safeUrl = sanitizeSafeHttpUrl(match[2]);
        const text = sanitizePlainText(match[1], 200) || safeUrl;
        if (!safeUrl) return null;
        links.push({ link: safeUrl, text });
    }
    return links.length > 0 ? { links } : null;
}

function sanitizeAnswerInput(rawAnswer) {
    if (Array.isArray(rawAnswer)) {
        return rawAnswer
            .map(part => {
                if (part && typeof part === 'object' && !Array.isArray(part)) {
                    if (Array.isArray(part.links)) {
                        return sanitizeLinksBlock(part.links);
                    }
                    if (part.text !== undefined) {
                        const clean = sanitizePlainText(part.text, 5000);
                        return clean ? { text: clean, bold: Boolean(part.bold) } : null;
                    }
                    return null;
                }
                if (typeof part === 'string') {
                    const clean = sanitizePlainText(part, 5000);
                    return clean || null;
                }
                return null;
            })
            .filter(Boolean);
    }
    if (typeof rawAnswer === 'string') {
        const blocks = rawAnswer
            .split(/\r?\n\s*\r?\n/)
            .map(b => {
                const parsedLinks = parseMarkdownLinksBlock(b);
                if (parsedLinks) return parsedLinks;
                return sanitizePlainText(b, 5000);
            })
            .filter(Boolean);
        return blocks.length > 0 ? blocks : [];
    }
    return [];
}

async function buildAdminQuestionsSummary(customQuestions = null) {
    const progressDocs = await GoodbyeReadingProgress.find({});
    const readCounts = new Map();
    for (const p of progressDocs || []) {
        const list = Array.isArray(p.questionsRead) ? p.questionsRead : [];
        for (const r of list) {
            const num = Number(r && r.num);
            if (Number.isInteger(num) && num >= 1) {
                readCounts.set(num, (readCounts.get(num) || 0) + 1);
            }
        }
    }

    const commentDocs = await GoodbyeComment.find({});
    const commentCounts = new Map();
    for (const c of commentDocs || []) {
        const num = Number(c && c.questionNum);
        if (Number.isInteger(num) && num >= 1) {
            commentCounts.set(num, (commentCounts.get(num) || 0) + 1);
        }
    }

    return getAllQuestionsFlat(customQuestions).map(q => ({
        num: q.num,
        question: q.question,
        answer: q.answer,
        chapterNumber: q.chapterNumber,
        chapterTitle: q.chapterTitle,
        chapterNote: q.chapterNote,
        isFinal: q.isFinal,
        tierTitle: q.tier.title,
        tierRange: q.tier.rangeLabel,
        tierAccent: q.tier.accent,
        readCount: readCounts.get(q.num) || 0,
        commentCount: commentCounts.get(q.num) || 0
    }));
}

function createGoodbyeRouter() {
    const router = express.Router();

    // ==================== PROTECTED ADMIN DASHBOARD (/goodbye/admin) ====================
    router.get('/goodbye/admin', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const user = req.user;
            const effectivePerms = typeof user.getEffectivePermissions === 'function'
                ? user.getEffectivePermissions()
                : (user.permissions || ALL_PERMISSIONS);

            const cfg = await getAnalyticsConfig();
            const [analytics, commentsCount, progressCount, questionsSummary, evidenceSummary, privacyHistory] = await Promise.all([
                buildGeographicAnalytics({ pageSize: 25 }),
                GoodbyeComment.countDocuments({}),
                GoodbyeReadingProgress.countDocuments({}),
                buildAdminQuestionsSummary(cfg && cfg.customQuestions),
                listEvidenceRecords({ limit: 50 }),
                getPrivacyAuditHistory({ limit: 50 })
            ]);

            return res.render('goodbye-admin', {
                csrfToken: req.csrfToken ? req.csrfToken() : '',
                currentUser: {
                    _id: user._id,
                    username: user.username,
                    displayName: user.displayName || user.username,
                    role: user.role || ROLES.ADMIN,
                    permissions: effectivePerms
                },
                initialAnalytics: {
                    ...analytics,
                    config: {
                        ...analytics.config,
                        releaseTimezone: (cfg && cfg.releaseTimezone) || process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata',
                        accessDobConfigured: Boolean((cfg && cfg.accessDob) || process.env.GOODBYE_ACCESS_DOB)
                    }
                },
                initialEvidence: evidenceSummary,
                initialPrivacyHistory: privacyHistory,
                initialMessages: {
                    preLoginMessage: (cfg && cfg.preLoginMessage) || '',
                    postLoginMessage: (cfg && cfg.postLoginMessage) || '',
                    readerNoteMessage: (cfg && cfg.readerNoteMessage) || '',
                    hasCustomQuestions: Boolean(cfg && Array.isArray(cfg.customQuestions) && cfg.customQuestions.length > 0)
                },
                commentsCount,
                progressCount,
                questionsCount: questionsSummary.length,
                initialQuestions: questionsSummary,
                curiosityTiers: CURIOSITY_TIERS
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error rendering dashboard:', err);
            return res.status(500).render('error', {
                error: 'Unable to load the /goodbye Geographic Analytics dashboard.',
                csrfToken: req.csrfToken ? req.csrfToken() : ''
            });
        }
    });

    router.get('/api/goodbye/admin/questions', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const cfg = await getAnalyticsConfig();
            const questions = await buildAdminQuestionsSummary(cfg && cfg.customQuestions);
            return res.json({
                questions,
                total: questions.length,
                messages: {
                    preLoginMessage: (cfg && cfg.preLoginMessage) || '',
                    postLoginMessage: (cfg && cfg.postLoginMessage) || '',
                    readerNoteMessage: (cfg && cfg.readerNoteMessage) || ''
                },
                hasCustomQuestions: Boolean(cfg && Array.isArray(cfg.customQuestions) && cfg.customQuestions.length > 0)
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error loading questions:', err);
            return res.status(500).json({ error: 'Failed to load questions overview.' });
        }
    });

    // --- Export Questions, Answers & Page Messages (JSON) ---
    router.get('/api/goodbye/admin/content/export', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const cfg = await getAnalyticsConfig();
            const effective = getAllQuestionsFlat(cfg && cfg.customQuestions);
            const payload = {
                exportedAt: new Date().toISOString(),
                messages: {
                    preLoginMessage: (cfg && cfg.preLoginMessage) || '',
                    postLoginMessage: (cfg && cfg.postLoginMessage) || '',
                    readerNoteMessage: (cfg && cfg.readerNoteMessage) || ''
                },
                questions: effective.map(q => ({
                    num: q.num,
                    chapterNumber: q.chapterNumber,
                    chapterTitle: q.chapterTitle,
                    question: q.question,
                    answer: q.answer
                }))
            };
            await logAuditAction(req, 'EXPORT_GOODBYE_CONTENT', '/goodbye/admin', null, { questionsCount: payload.questions.length }, 'SUCCESS');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="goodbye-questions-answers-${new Date().toISOString().slice(0, 10)}.json"`);
            return res.send(JSON.stringify(payload, null, 2));
        } catch (err) {
            console.error('[GoodbyeAdmin] Error exporting content:', err);
            return res.status(500).json({ error: 'Failed to export questions and answers.' });
        }
    });

    // --- Update Before-Login, After-Login & Answer-Reader Messages ---
    router.put('/api/goodbye/admin/content/messages', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const cfg = await getAnalyticsConfig();
            const body = req.body || {};
            if (body.preLoginMessage !== undefined) {
                cfg.preLoginMessage = sanitizePlainText(body.preLoginMessage, 2000);
            }
            if (body.postLoginMessage !== undefined) {
                cfg.postLoginMessage = sanitizePlainText(body.postLoginMessage, 2000);
            }
            if (body.readerNoteMessage !== undefined) {
                cfg.readerNoteMessage = sanitizePlainText(body.readerNoteMessage, 2000);
            }
            cfg.updatedBy = req.user ? (req.user.username || 'admin') : 'admin';
            if (typeof cfg.save === 'function') await cfg.save();

            await logAuditAction(req, 'UPDATE_GOODBYE_MESSAGES', 'GoodbyeAnalyticsConfig', null, {
                preLen: (cfg.preLoginMessage || '').length,
                postLen: (cfg.postLoginMessage || '').length,
                readerLen: (cfg.readerNoteMessage || '').length
            }, 'SUCCESS');

            return res.json({
                success: 'Page messages saved and updated live.',
                messages: {
                    preLoginMessage: cfg.preLoginMessage || '',
                    postLoginMessage: cfg.postLoginMessage || '',
                    readerNoteMessage: cfg.readerNoteMessage || ''
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error saving messages:', err);
            return res.status(500).json({ error: 'Failed to save page messages.' });
        }
    });

    // --- Edit Single Question & Answer ---
    router.put('/api/goodbye/admin/content/questions/:num', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const num = Number(req.params.num);
            if (!Number.isInteger(num) || num < 1) {
                return res.status(400).json({ error: 'Question number must be a positive integer.' });
            }
            const questionText = sanitizePlainText(req.body && req.body.question, 600);
            const answerParts = sanitizeAnswerInput(req.body && req.body.answer);
            if (!questionText) {
                return res.status(400).json({ error: 'Question text cannot be empty.' });
            }
            if (!answerParts.length) {
                return res.status(400).json({ error: 'Answer text cannot be empty.' });
            }

            const cfg = await getAnalyticsConfig();
            const existingMap = new Map();
            if (Array.isArray(cfg.customQuestions)) {
                for (const item of cfg.customQuestions) {
                    const n = Number(item && item.num);
                    if (Number.isInteger(n) && n >= 1) existingMap.set(n, item);
                }
            }
            const existing = existingMap.get(num);
            const chapterNumber = (req.body && Number.isInteger(Number(req.body.chapterNumber)) && Number(req.body.chapterNumber) >= 1)
                ? Number(req.body.chapterNumber)
                : existing?.chapterNumber;
            const chapterTitle = req.body && req.body.chapterTitle !== undefined
                ? sanitizePlainText(req.body.chapterTitle, 160)
                : (existing?.chapterTitle || undefined);
            existingMap.set(num, {
                num,
                question: questionText,
                answer: answerParts,
                ...(chapterNumber ? { chapterNumber } : {}),
                ...(chapterTitle ? { chapterTitle } : {})
            });
            cfg.customQuestions = Array.from(existingMap.values()).sort((a, b) => a.num - b.num);
            cfg.updatedBy = req.user ? (req.user.username || 'admin') : 'admin';
            if (typeof cfg.save === 'function') await cfg.save();

            await logAuditAction(req, 'EDIT_GOODBYE_QUESTION', `Question:${num}`, null, { num }, 'SUCCESS');
            const updatedQuestions = await buildAdminQuestionsSummary(cfg.customQuestions);
            return res.json({
                success: `Question ${String(num).padStart(2, '0')} saved successfully.`,
                question: updatedQuestions.find(q => q.num === num),
                questions: updatedQuestions
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error editing question:', err);
            return res.status(500).json({ error: 'Failed to save question changes.' });
        }
    });

    // --- Import Questions, Answers & Optional Page Messages (JSON) ---
    router.post('/api/goodbye/admin/content/import', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const payload = req.body;
            if (!payload || typeof payload !== 'object') {
                return res.status(400).json({ error: 'Invalid JSON import payload.' });
            }

            const rawList = Array.isArray(payload)
                ? payload
                : (Array.isArray(payload.questions) ? payload.questions : null);
            const rawMessages = (!Array.isArray(payload) && payload.messages && typeof payload.messages === 'object')
                ? payload.messages
                : null;
            const replaceAll = Boolean(!Array.isArray(payload) && payload.replaceAll);

            if (!rawList && !rawMessages) {
                return res.status(400).json({ error: 'Provide a "questions" array and/or a "messages" object to import.' });
            }

            const cfg = await getAnalyticsConfig();
            let importedCount = 0;
            const skipped = [];

            if (rawList) {
                const map = new Map();
                if (!replaceAll && Array.isArray(cfg.customQuestions)) {
                    for (const item of cfg.customQuestions) {
                        const n = Number(item && item.num);
                        if (Number.isInteger(n) && n >= 1) map.set(n, item);
                    }
                }
                for (const item of rawList) {
                    const num = Number(item && item.num);
                    if (!Number.isInteger(num) || num < 1) {
                        skipped.push({ num: item && item.num !== undefined ? item.num : null, reason: 'Invalid question number (must be a positive integer)' });
                        continue;
                    }
                    const qText = sanitizePlainText(item.question, 600);
                    const ansParts = sanitizeAnswerInput(item.answer);
                    if (!qText) {
                        skipped.push({ num, reason: 'Empty question text' });
                        continue;
                    }
                    if (!ansParts.length) {
                        skipped.push({ num, reason: 'Empty or invalid answer content' });
                        continue;
                    }
                    const chNum = (Number.isInteger(Number(item.chapterNumber)) && Number(item.chapterNumber) >= 1)
                        ? Number(item.chapterNumber)
                        : undefined;
                    const chTitle = item.chapterTitle ? sanitizePlainText(item.chapterTitle, 160) : undefined;
                    map.set(num, {
                        num,
                        question: qText,
                        answer: ansParts,
                        ...(chNum ? { chapterNumber: chNum } : {}),
                        ...(chTitle ? { chapterTitle: chTitle } : {})
                    });
                    importedCount++;
                }
                if (importedCount === 0 && !rawMessages) {
                    const detail = skipped.length
                        ? ` Skipped: ${skipped.slice(0, 5).map(s => `Q${s.num ?? '?'} (${s.reason})`).join(', ')}.`
                        : '';
                    return res.status(400).json({
                        error: `No valid questions with positive integer num and non-empty question & answer found in import.${detail}`,
                        skipped,
                        skippedCount: skipped.length
                    });
                }
                cfg.customQuestions = Array.from(map.values()).sort((a, b) => a.num - b.num);
            }

            if (rawMessages) {
                if (rawMessages.preLoginMessage !== undefined) {
                    cfg.preLoginMessage = sanitizePlainText(rawMessages.preLoginMessage, 2000);
                }
                if (rawMessages.postLoginMessage !== undefined) {
                    cfg.postLoginMessage = sanitizePlainText(rawMessages.postLoginMessage, 2000);
                }
                if (rawMessages.readerNoteMessage !== undefined) {
                    cfg.readerNoteMessage = sanitizePlainText(rawMessages.readerNoteMessage, 2000);
                }
            }

            cfg.updatedBy = req.user ? (req.user.username || 'admin') : 'admin';
            if (typeof cfg.save === 'function') await cfg.save();

            await logAuditAction(req, 'IMPORT_GOODBYE_CONTENT', '/goodbye/admin', null, {
                importedCount,
                skippedCount: skipped.length,
                updatedMessages: Boolean(rawMessages),
                replaceAll
            }, 'SUCCESS');

            const questions = await buildAdminQuestionsSummary(cfg.customQuestions);
            const skippedSummary = skipped.length > 0
                ? ` Skipped ${skipped.length}: ${skipped.slice(0, 5).map(s => `Q${s.num ?? '?'} (${s.reason})`).join(', ')}${skipped.length > 5 ? '…' : ''}.`
                : '';
            return res.json({
                success: `Import complete: ${importedCount} question(s) imported${rawMessages ? ' and page messages updated' : ''}.${skippedSummary}`,
                importedCount,
                skipped,
                skippedCount: skipped.length,
                messages: {
                    preLoginMessage: cfg.preLoginMessage || '',
                    postLoginMessage: cfg.postLoginMessage || '',
                    readerNoteMessage: cfg.readerNoteMessage || ''
                },
                hasCustomQuestions: Boolean(cfg.customQuestions && cfg.customQuestions.length > 0),
                questions
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error importing content:', err);
            return res.status(500).json({ error: 'Failed to import questions and answers.' });
        }
    });

    // --- Reset Custom Q&As (and optionally messages) back to original defaults ---
    router.post('/api/goodbye/admin/content/reset', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const cfg = await getAnalyticsConfig();
            const resetMessages = Boolean(req.body && req.body.resetMessages);
            cfg.customQuestions = [];
            if (resetMessages) {
                cfg.preLoginMessage = '';
                cfg.postLoginMessage = '';
                cfg.readerNoteMessage = '';
            }
            cfg.updatedBy = req.user ? (req.user.username || 'admin') : 'admin';
            if (typeof cfg.save === 'function') await cfg.save();
            await logAuditAction(req, 'RESET_GOODBYE_CONTENT', '/goodbye/admin', null, { resetMessages }, 'SUCCESS');
            const questions = await buildAdminQuestionsSummary([]);
            return res.json({
                success: resetMessages
                    ? 'Questions, answers, and page messages reset to defaults.'
                    : 'Questions and answers reset to original defaults.',
                messages: {
                    preLoginMessage: cfg.preLoginMessage || '',
                    postLoginMessage: cfg.postLoginMessage || '',
                    readerNoteMessage: cfg.readerNoteMessage || ''
                },
                hasCustomQuestions: false,
                questions
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error resetting content:', err);
            return res.status(500).json({ error: 'Failed to reset content.' });
        }
    });

    router.get('/api/goodbye/admin/analytics', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const [analytics, cfg] = await Promise.all([
                buildGeographicAnalytics({
                    countryCode: req.query.countryCode,
                    region: req.query.region,
                    deviceType: req.query.deviceType,
                    browser: req.query.browser,
                    loginStatus: req.query.loginStatus,
                    authStatus: req.query.authStatus,
                    visitorType: req.query.visitorType,
                    sessionStatus: req.query.sessionStatus,
                    networkRef: req.query.networkRef,
                    sessionRef: req.query.sessionRef,
                    holdOnly: req.query.holdOnly,
                    days: req.query.days,
                    from: req.query.from,
                    to: req.query.to,
                    sort: req.query.sort,
                    page: req.query.page,
                    pageSize: req.query.pageSize || req.query.limit
                }),
                getAnalyticsConfig()
            ]);
            return res.json({
                ...analytics,
                config: {
                    ...analytics.config,
                    releaseTimezone: (cfg && cfg.releaseTimezone) || process.env.GOODBYE_RELEASE_TIMEZONE || 'Asia/Kolkata',
                    accessDobConfigured: Boolean((cfg && cfg.accessDob) || process.env.GOODBYE_ACCESS_DOB)
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error fetching analytics:', err);
            return res.status(500).json({ error: 'Failed to load geographic analytics.' });
        }
    });

    router.get('/api/goodbye/admin/analytics/visits/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid visit record ID.' });
            }
            const visit = await GoodbyeVisit.findById(id);
            if (!visit) {
                return res.status(404).json({ error: 'Visit record not found.' });
            }
            const relatedDocs = visit.truncatedIp && visit.truncatedIp !== 'Unknown'
                ? await GoodbyeVisit.find({ truncatedIp: visit.truncatedIp }).sort({ visitedAt: -1 }).limit(25)
                : [visit];
            const conflicts = detectGeoConflicts(relatedDocs || [visit]);
            return res.json({
                visit: {
                    _id: visit._id,
                    visitedAt: visit.visitedAt,
                    lastSeenAt: visit.lastSeenAt || visit.visitedAt,
                    createdAt: visit.createdAt,
                    country: visit.country || 'Unknown',
                    countryCode: normalizeCountryCode(visit.countryCode),
                    flag: countryCodeToFlag(visit.countryCode),
                    region: visit.region || null,
                    city: visit.city || null,
                    timezone: visit.timezone || null,
                    geoSource: visit.geoSource || 'unavailable',
                    geoStatus: conflicts.length > 0 ? 'conflicting' : (visit.geoStatus || (visit.countryCode ? 'estimated' : 'unavailable')),
                    geoObservations: Array.isArray(visit.geoObservations) ? visit.geoObservations : [],
                    truncatedIp: visit.truncatedIp || 'Unknown',
                    networkRange: visit.networkRange || null,
                    ipVersion: visit.ipVersion || 'Unknown',
                    ispOrg: visit.ispOrg || null,
                    asn: visit.asn || null,
                    deviceType: visit.deviceType || 'unknown',
                    browserType: visit.browserType || 'Unknown',
                    loginStatus: visit.loginStatus || 'guest',
                    accountRef: visit.userId ? `acct_${String(visit.userId).slice(-6)}` : (visit.username === 'DOB Verified' ? 'dob_verified' : null),
                    sessionRef: visit.sessionRef || null,
                    visitorKey: visit.visitorKey || null,
                    incompleteSessionRecord: !visit.sessionRef,
                    isReturningSession: typeof visit.isReturningSession === 'boolean' ? visit.isReturningSession : null,
                    requestPath: visit.requestPath || '/goodbye',
                    requestMethod: visit.requestMethod || 'GET',
                    httpStatus: typeof visit.httpStatus === 'number' ? visit.httpStatus : null,
                    pagesVisited: Array.isArray(visit.pagesVisited) ? visit.pagesVisited : ['/goodbye'],
                    preservationHold: Boolean(visit.preservationHold),
                    holdId: visit.holdId || null,
                    holdReason: visit.holdReason || null,
                    heldAt: visit.heldAt || null,
                    heldBy: visit.heldBy || null
                },
                conflicts
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error fetching visit detail:', err);
            return res.status(500).json({ error: 'Failed to load visit detail.' });
        }
    });

    router.get('/api/goodbye/admin/analytics/sessions/:sessionRef', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const timeline = await getSessionTimeline(req.params.sessionRef);
            return res.json(timeline);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error fetching session timeline:', err);
            return res.status(500).json({ error: 'Failed to load session timeline.' });
        }
    });

    router.get('/api/goodbye/admin/analytics/networks/compare', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const result = await compareNetworkRanges(req.query.ranges || '');
            return res.json(result);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error comparing network ranges:', err);
            return res.status(500).json({ error: 'Failed to compare network ranges.' });
        }
    });

    router.get('/api/goodbye/admin/analytics/export', authorize(PERMISSIONS.ANALYTICS_VIEW), goodbyeAdminActionLimiter, async (req, res) => {
        try {
            const format = String(req.query.format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
            const { filter, applied, dateRange } = buildVisitFilter(req.query);
            const result = await createEvidenceExport({
                filter,
                filtersSummary: applied,
                format,
                dateRange,
                adminUser: req.user
            });

            await logAuditAction(req, 'EXPORT_GOODBYE_ANALYTICS', '/goodbye/admin', null, {
                evidenceId: result.manifest.evidenceId,
                format,
                recordCount: result.manifest.recordCount,
                sha256: result.sha256,
                filters: applied
            }, 'SUCCESS');

            res.setHeader('Content-Type', result.contentType);
            res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
            res.setHeader('X-Evidence-Id', result.manifest.evidenceId);
            res.setHeader('X-Evidence-SHA256', result.sha256);
            return res.send(result.content);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error exporting analytics:', err);
            return res.status(500).json({ error: 'Failed to export analytics.' });
        }
    });

    // ==================== EVIDENCE & INTEGRITY ENDPOINTS ====================
    router.get('/api/goodbye/admin/evidence', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const data = await listEvidenceRecords({ limit: req.query.limit || 100 });
            return res.json(data);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error listing evidence records:', err);
            return res.status(500).json({ error: 'Failed to load evidence records.' });
        }
    });

    router.post('/api/goodbye/admin/evidence/verify', authorize(PERMISSIONS.ANALYTICS_VIEW), goodbyeAdminActionLimiter, async (req, res) => {
        try {
            const outcome = await verifyEvidenceExport({
                evidenceId: req.body && req.body.evidenceId,
                providedHash: req.body && req.body.sha256,
                fileContent: req.body && req.body.fileContent,
                adminUser: req.user
            });
            if (!outcome.ok) {
                return res.status(outcome.status || 400).json({ error: outcome.error });
            }
            await logAuditAction(req, 'VERIFY_GOODBYE_EVIDENCE', `GoodbyeEvidence:${outcome.evidenceId}`, null, {
                verified: outcome.verified,
                computedSha256: outcome.computedSha256
            }, outcome.verified ? 'SUCCESS' : 'WARNING');
            return res.json(outcome);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error verifying evidence:', err);
            return res.status(500).json({ error: 'Failed to verify evidence hash.' });
        }
    });

    router.post('/api/goodbye/admin/evidence/holds', authorize(PERMISSIONS.ANALYTICS_VIEW), goodbyeAdminActionLimiter, async (req, res) => {
        try {
            const body = req.body || {};
            const { filter, dateRange } = buildVisitFilter(body);
            const outcome = await createPreservationHold({
                visitIds: body.visitIds,
                filter: Object.keys(filter).length > 0 ? filter : null,
                reason: body.reason,
                dateRange,
                adminUser: req.user
            });
            if (!outcome.ok) {
                return res.status(outcome.status || 400).json({ error: outcome.error });
            }
            await logAuditAction(req, 'CREATE_PRESERVATION_HOLD', `GoodbyeEvidence:${outcome.hold.evidenceId}`, null, {
                affectedCount: outcome.hold.affectedCount,
                reason: outcome.hold.reason
            }, 'SUCCESS');
            return res.status(201).json({
                success: `Preservation hold ${outcome.hold.evidenceId} placed on ${outcome.hold.affectedCount} record(s).`,
                hold: outcome.hold
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error creating preservation hold:', err);
            return res.status(500).json({ error: 'Failed to create preservation hold.' });
        }
    });

    router.post('/api/goodbye/admin/evidence/holds/:holdId/release', authorize(PERMISSIONS.ANALYTICS_VIEW), goodbyeAdminActionLimiter, async (req, res) => {
        try {
            const outcome = await releasePreservationHold({
                holdId: req.params.holdId,
                releaseNote: req.body && req.body.releaseNote,
                adminUser: req.user
            });
            if (!outcome.ok) {
                return res.status(outcome.status || 400).json({ error: outcome.error });
            }
            await logAuditAction(req, 'RELEASE_PRESERVATION_HOLD', `GoodbyeEvidence:${outcome.hold.evidenceId}`, null, {
                releasedRecordCount: outcome.releasedRecordCount,
                releaseNote: outcome.hold.releaseNote
            }, 'SUCCESS');
            return res.json({
                success: `Hold ${outcome.hold.evidenceId} released (${outcome.releasedRecordCount} record(s) eligible for ordinary retention again).`,
                hold: outcome.hold,
                releasedRecordCount: outcome.releasedRecordCount
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error releasing preservation hold:', err);
            return res.status(500).json({ error: 'Failed to release preservation hold.' });
        }
    });

    router.get('/api/goodbye/admin/privacy/history', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const [history, heldVisitCount, activeHoldsCount] = await Promise.all([
                getPrivacyAuditHistory({ limit: req.query.limit || 50 }),
                GoodbyeVisit.countDocuments({ preservationHold: true }),
                GoodbyeEvidence.countDocuments({ recordType: 'hold', status: 'active' })
            ]);
            return res.json({
                ...history,
                privacyStatus: {
                    rawIpStorage: false,
                    truncationFormat: 'IPv4 /24, IPv6 /48',
                    pseudonymizationActive: true,
                    pseudonymizationMethod: 'HMAC-SHA256 (salted, monthly rotated visitorHash + opaque sessionRef)',
                    fingerprintingUsed: false,
                    collectionCategories: [
                        'Approximate IP geolocation (country/region/city estimate)',
                        'Truncated IP / CIDR network prefix',
                        'Coarse browser & device category from User-Agent',
                        'Pseudonymous session reference & auth status',
                        'Requested /goodbye path & HTTP response status',
                        'Optional ISP/ASN when verified by provider'
                    ],
                    heldVisitCount,
                    activeHoldsCount
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error loading privacy history:', err);
            return res.status(500).json({ error: 'Failed to load privacy and audit history.' });
        }
    });

    router.put('/api/goodbye/admin/analytics/config', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const cfg = await getAnalyticsConfig();
            const oldState = {
                retentionDays: cfg.retentionDays,
                releaseTimezone: cfg.releaseTimezone || 'Asia/Kolkata',
                accessDobConfigured: Boolean(cfg.accessDob || process.env.GOODBYE_ACCESS_DOB)
            };

            if (req.body && req.body.retentionDays !== undefined) {
                const parsedDays = Number(req.body.retentionDays);
                if (!Number.isFinite(parsedDays) || parsedDays < 0 || parsedDays > 3650) {
                    return res.status(400).json({ error: 'retentionDays must be a number between 0 and 3650 (0 = manual only).' });
                }
                cfg.retentionDays = Math.floor(parsedDays);
            }

            if (req.body && req.body.releaseTimezone !== undefined) {
                const tz = String(req.body.releaseTimezone || '').trim();
                if (!isValidTimezone(tz)) {
                    return res.status(400).json({ error: 'Invalid releaseTimezone. Use an IANA timezone like Asia/Kolkata.' });
                }
                cfg.releaseTimezone = tz;
            }

            if (req.body && req.body.accessDob !== undefined) {
                const dobVal = String(req.body.accessDob || '').trim();
                if (dobVal !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(dobVal)) {
                    return res.status(400).json({ error: 'accessDob must be YYYY-MM-DD or empty to use GOODBYE_ACCESS_DOB env var.' });
                }
                cfg.accessDob = dobVal;
            }

            cfg.updatedBy = req.user ? (req.user.username || 'admin') : 'admin';
            if (typeof cfg.save === 'function') {
                await cfg.save();
            }

            await logAuditAction(
                req,
                'UPDATE_GOODBYE_RETENTION_CONFIG',
                'GoodbyeAnalyticsConfig',
                oldState,
                {
                    retentionDays: cfg.retentionDays,
                    releaseTimezone: cfg.releaseTimezone,
                    accessDobConfigured: Boolean(cfg.accessDob || process.env.GOODBYE_ACCESS_DOB)
                },
                'SUCCESS'
            );

            return res.json({
                success: 'Settings updated successfully.',
                config: {
                    retentionDays: cfg.retentionDays,
                    releaseTimezone: cfg.releaseTimezone || 'Asia/Kolkata',
                    accessDobConfigured: Boolean(cfg.accessDob || process.env.GOODBYE_ACCESS_DOB),
                    lastPurgeAt: cfg.lastPurgeAt || null,
                    lastPurgeCount: cfg.lastPurgeCount || 0,
                    updatedBy: cfg.updatedBy
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error updating config:', err);
            return res.status(500).json({ error: 'Failed to update retention configuration.' });
        }
    });

    router.post('/api/goodbye/admin/analytics/purge-expired', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const outcome = await purgeExpiredVisits({ force: true });
            await logAuditAction(req, 'PURGE_EXPIRED_GOODBYE_VISITS', 'GoodbyeVisit', null, outcome, 'SUCCESS');
            const heldNote = outcome.skippedHeldCount > 0
                ? ` (${outcome.skippedHeldCount} preservation-held record(s) skipped and protected.)`
                : '';
            return res.json({
                success: outcome.retentionDays === 0
                    ? 'Automatic retention is disabled (0 days). No records were purged.'
                    : `Purged ${outcome.purgedCount} visit record(s) older than ${outcome.retentionDays} day(s).${heldNote}`,
                ...outcome
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error purging expired visits:', err);
            return res.status(500).json({ error: 'Failed to purge expired analytics records.' });
        }
    });

    router.post('/api/goodbye/admin/analytics/visits/bulk-delete', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const rawIds = req.body && Array.isArray(req.body.visitIds) ? req.body.visitIds : null;
            if (!rawIds || rawIds.length === 0) {
                return res.status(400).json({ error: 'Select at least one visit record to delete.' });
            }
            if (rawIds.length > 500) {
                return res.status(400).json({ error: 'You can delete at most 500 visit records at once.' });
            }

            const validIds = Array.from(new Set(
                rawIds
                    .map(id => String(id || '').trim())
                    .filter(id => mongoose.Types.ObjectId.isValid(id))
            ));
            if (validIds.length === 0) {
                return res.status(400).json({ error: 'No valid visit record IDs provided.' });
            }

            const baseFilter = { _id: { $in: validIds } };
            const skippedHeldCount = await GoodbyeVisit.countDocuments({ ...baseFilter, preservationHold: true });
            const result = await GoodbyeVisit.deleteMany({ ...baseFilter, preservationHold: { $ne: true } });
            const deletedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : 0;

            if (deletedCount === 0 && skippedHeldCount > 0) {
                return res.status(409).json({
                    error: `None deleted — all ${skippedHeldCount} selected record(s) are protected by an active preservation hold. Release the hold before deleting.`,
                    deletedCount: 0,
                    skippedHeldCount
                });
            }

            await logAuditAction(
                req,
                'BULK_DELETE_SELECTED_GOODBYE_VISITS',
                'GoodbyeVisit',
                { requestedCount: validIds.length },
                { deletedCount, skippedHeldCount },
                'SUCCESS'
            );

            const heldNote = skippedHeldCount > 0
                ? ` (${skippedHeldCount} preservation-held record(s) skipped.)`
                : '';
            return res.json({
                success: `Deleted ${deletedCount} selected visit record(s).${heldNote}`,
                deletedCount,
                skippedHeldCount
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error bulk deleting selected visits:', err);
            return res.status(500).json({ error: 'Failed to delete selected visit records.' });
        }
    });

    router.delete('/api/goodbye/admin/analytics/visits/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid visit record ID.' });
            }
            const existing = await GoodbyeVisit.findById(id);
            if (!existing) {
                return res.status(404).json({ error: 'Visit record not found.' });
            }
            if (existing.preservationHold === true) {
                return res.status(409).json({
                    error: `Record is protected by active preservation hold${existing.holdId ? ' (' + existing.holdId + ')' : ''}. Release the hold before deleting.`
                });
            }
            await GoodbyeVisit.findByIdAndDelete(id);
            await logAuditAction(req, 'DELETE_GOODBYE_VISIT', `GoodbyeVisit:${id}`, { country: existing.country, visitedAt: existing.visitedAt }, null, 'SUCCESS');
            return res.json({ success: 'Visit record deleted.' });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error deleting visit:', err);
            return res.status(500).json({ error: 'Failed to delete visit record.' });
        }
    });

    router.delete('/api/goodbye/admin/analytics', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { olderThanDays, countryCode, all } = req.query;
            let baseFilter = null;
            let description = '';

            if (all === 'true') {
                baseFilter = {};
                description = 'all eligible visit analytics records';
            } else if (olderThanDays !== undefined) {
                const days = Number(olderThanDays);
                if (!Number.isFinite(days) || days <= 0 || days > 3650) {
                    return res.status(400).json({ error: 'olderThanDays must be a positive number between 1 and 3650.' });
                }
                const cutoff = new Date(Date.now() - Math.floor(days) * 24 * 60 * 60 * 1000);
                baseFilter = { visitedAt: { $lt: cutoff } };
                description = `eligible visit records older than ${Math.floor(days)} day(s)`;
            } else if (countryCode) {
                if (String(countryCode).toUpperCase() === 'UNKNOWN') {
                    baseFilter = { country: 'Unknown' };
                    description = 'eligible Unknown country visit records';
                } else {
                    const code = normalizeCountryCode(countryCode);
                    if (!code) {
                        return res.status(400).json({ error: 'Invalid countryCode parameter.' });
                    }
                    baseFilter = { countryCode: code };
                    description = `eligible visit records for country ${code}`;
                }
            } else {
                return res.status(400).json({ error: 'Specify all=true, olderThanDays=<N>, or countryCode=<ISO>.' });
            }

            const skippedHeldCount = await GoodbyeVisit.countDocuments({ ...baseFilter, preservationHold: true });
            const result = await GoodbyeVisit.deleteMany({ ...baseFilter, preservationHold: { $ne: true } });
            const deletedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : 0;

            await logAuditAction(req, 'BULK_DELETE_GOODBYE_VISITS', 'GoodbyeVisit', { description }, { deletedCount, skippedHeldCount }, 'SUCCESS');
            const heldNote = skippedHeldCount > 0 ? ` (${skippedHeldCount} preservation-held record(s) skipped.)` : '';
            return res.json({ success: `Deleted ${deletedCount} ${description}.${heldNote}`, deletedCount, skippedHeldCount });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error bulk deleting analytics:', err);
            return res.status(500).json({ error: 'Failed to delete analytics records.' });
        }
    });

    router.get('/api/goodbye/admin/comments', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const filter = {};
            const qNum = Number(req.query.questionNum);
            if (Number.isInteger(qNum) && qNum >= 1) {
                filter.questionNum = qNum;
            }
            const comments = await GoodbyeComment.find(filter).sort({ createdAt: -1 }).limit(200);
            return res.json({
                comments: (comments || []).map(c => ({
                    _id: c._id,
                    visitorKey: c.visitorKey,
                    authorName: c.authorName,
                    message: c.message,
                    loginStatus: c.loginStatus,
                    questionNum: c.questionNum || null,
                    createdAt: c.createdAt
                }))
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error fetching comments:', err);
            return res.status(500).json({ error: 'Failed to load comments.' });
        }
    });

    router.delete('/api/goodbye/admin/comments/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid comment ID.' });
            }
            const deleted = await GoodbyeComment.findByIdAndDelete(id);
            if (!deleted) return res.status(404).json({ error: 'Comment not found.' });
            await logAuditAction(req, 'DELETE_GOODBYE_COMMENT', `GoodbyeComment:${id}`, null, null, 'SUCCESS');
            return res.json({ success: 'Comment deleted.' });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error deleting comment:', err);
            return res.status(500).json({ error: 'Failed to delete comment.' });
        }
    });

    router.get('/api/goodbye/admin/reading-progress', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const records = await GoodbyeReadingProgress.find({}).sort({ updatedAt: -1 }).limit(200);
            return res.json({
                records: (records || []).map(r => {
                    const reads = Array.isArray(r.questionsRead)
                        ? r.questionsRead
                            .map(item => ({ num: Number(item && item.num), readAt: item && item.readAt ? item.readAt : null }))
                            .filter(item => Number.isInteger(item.num) && item.num >= 1)
                            .sort((a, b) => a.num - b.num)
                        : [];
                    return {
                        _id: r._id,
                        visitorKey: r.visitorKey,
                        readerLabel: r.readerUsername || r.readerLabel,
                        readerUsername: r.readerUsername || null,
                        loginStatus: r.loginStatus,
                        loginCount: Number(r.loginCount) || 0,
                        firstLoginAt: r.firstLoginAt || null,
                        lastLoginAt: r.lastLoginAt || null,
                        dobVerified: Boolean(r.dobVerified),
                        locationPrompted: Boolean(r.locationPrompted),
                        locationStatus: r.locationStatus || 'not_asked',
                        locationCoords: (r.locationCoords && typeof r.locationCoords.latitude === 'number' && typeof r.locationCoords.longitude === 'number')
                            ? {
                                latitude: r.locationCoords.latitude,
                                longitude: r.locationCoords.longitude,
                                accuracy: typeof r.locationCoords.accuracy === 'number' ? r.locationCoords.accuracy : null,
                                capturedAt: r.locationCoords.capturedAt || null
                            }
                            : null,
                        percentComplete: r.percentComplete,
                        sectionsRead: Array.isArray(r.sectionsRead) ? r.sectionsRead : [],
                        questionsRead: reads,
                        questionsReadCount: reads.length,
                        lastSection: r.lastSection,
                        completedAt: r.completedAt || null,
                        updatedAt: r.updatedAt
                    };
                })
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error fetching reading progress:', err);
            return res.status(500).json({ error: 'Failed to load reading progress.' });
        }
    });

    router.post('/api/goodbye/admin/reading-progress/:id/questions', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid progress record ID.' });
            }
            const num = Number(req.body && req.body.num);
            if (!Number.isInteger(num) || num < 1) {
                return res.status(400).json({ error: 'Question number must be a positive integer.' });
            }
            const action = String((req.body && req.body.action) || 'mark_read').toLowerCase();
            if (action !== 'mark_read' && action !== 'mark_unread') {
                return res.status(400).json({ error: 'Action must be mark_read or mark_unread.' });
            }

            const existing = await GoodbyeReadingProgress.findById(id);
            if (!existing) {
                return res.status(404).json({ error: 'Reading progress record not found.' });
            }

            const cfg = await getAnalyticsConfig();
            const totalQuestions = Math.max(1, getAllQuestionsFlat(cfg && cfg.customQuestions).length);
            const currentReads = Array.isArray(existing.questionsRead)
                ? existing.questionsRead
                    .map(r => ({ num: Number(r && r.num), readAt: r && r.readAt ? new Date(r.readAt) : new Date() }))
                    .filter(r => Number.isInteger(r.num) && r.num >= 1)
                : [];

            let nextReads;
            if (action === 'mark_read') {
                const rawReadAt = req.body && req.body.readAt ? new Date(req.body.readAt) : new Date();
                const readAt = Number.isNaN(rawReadAt.getTime()) ? new Date() : rawReadAt;
                const filtered = currentReads.filter(r => r.num !== num);
                nextReads = [...filtered, { num, readAt }].sort((a, b) => a.num - b.num);
            } else {
                nextReads = currentReads.filter(r => r.num !== num).sort((a, b) => a.num - b.num);
            }

            const percentComplete = Math.min(100, Math.round((nextReads.length / totalQuestions) * 100));
            const updated = await GoodbyeReadingProgress.findByIdAndUpdate(
                id,
                {
                    $set: {
                        questionsRead: nextReads,
                        percentComplete,
                        completedAt: percentComplete >= 100 ? (existing.completedAt || new Date()) : null,
                        updatedAt: new Date()
                    }
                },
                { new: true }
            );

            await logAuditAction(req, action === 'mark_read' ? 'MARK_GOODBYE_QUESTION_READ' : 'MARK_GOODBYE_QUESTION_UNREAD', `GoodbyeReadingProgress:${id}`, null, {
                num,
                percentComplete,
                readerUsername: existing.readerUsername || existing.readerLabel || null
            }, 'SUCCESS');

            return res.json({
                success: action === 'mark_read'
                    ? `Question ${num} marked as read.`
                    : `Question ${num} marked as unread.`,
                record: {
                    _id: updated._id,
                    percentComplete: updated.percentComplete,
                    questionsRead: nextReads,
                    questionsReadCount: nextReads.length
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error updating reader question progress:', err);
            return res.status(500).json({ error: 'Failed to update reading progress.' });
        }
    });

    router.delete('/api/goodbye/admin/reading-progress/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid progress record ID.' });
            }
            const deleted = await GoodbyeReadingProgress.findByIdAndDelete(id);
            if (!deleted) return res.status(404).json({ error: 'Reading progress record not found.' });
            await logAuditAction(req, 'DELETE_GOODBYE_PROGRESS', `GoodbyeReadingProgress:${id}`, null, null, 'SUCCESS');
            return res.json({ success: 'Reading progress record deleted.' });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error deleting reading progress:', err);
            return res.status(500).json({ error: 'Failed to delete reading progress record.' });
        }
    });

    router.get('/api/goodbye/admin/combined', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const data = await buildCombinedVisitorView({ limit: req.query.limit || 100 });
            return res.json(data);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error loading combined view:', err);
            return res.status(500).json({ error: 'Failed to load combined visitor view.' });
        }
    });

    // ==================== DYNAMIC GOODBYE DP (ACTIVE-ONLY PUBLIC STREAM) ====================
    // Strictly returns ONLY the single currently scheduled active photo bytes.
    // Bulk uploaded photos stay private in MongoDB and are NEVER listed or exposed publicly.
    router.get('/goodbye/dp', async (req, res) => {
        try {
            const active = await resolveActiveDp(new Date(), { includeData: true });
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('X-Goodbye-DP-Version', active.versionTag || 'default');

            if (active.source === 'photo' && active.data) {
                const buf = Buffer.isBuffer(active.data)
                    ? active.data
                    : Buffer.from(active.data.buffer || active.data);
                res.setHeader('Content-Type', active.mimeType || 'image/jpeg');
                res.setHeader('Content-Length', buf.length);
                return res.send(buf);
            }
            return res.sendFile(DEFAULT_DP_FILE);
        } catch (err) {
            console.error('[GoodbyeDP] Error serving active DP:', err.message);
            res.setHeader('Cache-Control', 'no-store, private');
            return res.sendFile(DEFAULT_DP_FILE);
        }
    });

    // Minimal opaque version tag so frontend swaps <img> ONLY when schedule switches.
    // Never leaks photo IDs, filenames, counts, or schedule rules.
    router.get('/api/goodbye/dp/status', async (req, res) => {
        try {
            const active = await resolveActiveDp(new Date(), { includeData: false });
            res.setHeader('Cache-Control', 'no-store, private');
            return res.json({
                versionTag: active.versionTag || 'default',
                ...(active.nextChangeInMs ? { nextChangeInMs: active.nextChangeInMs } : {})
            });
        } catch (_) {
            return res.json({ versionTag: 'default' });
        }
    });

    // ==================== ADMIN-ONLY BULK DP PHOTO & SCHEDULE MANAGEMENT ====================
    router.get('/api/goodbye/admin/dp', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const [{ schedule }, photos, active] = await Promise.all([
                getEffectiveDpSchedule(),
                GoodbyeDpPhoto.find({}).sort({ createdAt: 1 }),
                resolveActiveDp(new Date(), { includeData: false })
            ]);
            return res.json({
                schedule,
                photos: (photos || []).map(p => ({
                    _id: String(p._id),
                    label: p.label,
                    mimeType: p.mimeType,
                    sizeBytes: p.sizeBytes,
                    enabled: p.enabled !== false,
                    uploadedBy: p.uploadedBy || 'admin',
                    createdAt: p.createdAt,
                    previewUrl: `/api/goodbye/admin/dp/photos/${encodeURIComponent(String(p._id))}`
                })),
                activePreview: {
                    source: active.source,
                    photoId: active.photoId,
                    label: active.label || 'Default Eye Emblem',
                    matchedSlotLabel: active.matchedSlotLabel,
                    matchedReason: active.matchedReason,
                    versionTag: active.versionTag,
                    timezone: active.timezone,
                    localClock: active.localClock,
                    localDate: active.localDate
                },
                limits: {
                    maxFileBytes: MAX_DP_PHOTO_BYTES,
                    maxBulkCount: MAX_BULK_UPLOAD_COUNT,
                    allowedTypes: ['image/jpeg', 'image/png', 'image/webp']
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error loading DP config:', err);
            return res.status(500).json({ error: 'Failed to load DP schedule configuration.' });
        }
    });

    router.get('/api/goodbye/admin/dp/photos/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid photo ID.' });
            }
            const photo = await GoodbyeDpPhoto.findById(id);
            if (!photo || !photo.data) {
                return res.status(404).json({ error: 'DP photo not found.' });
            }
            const buf = Buffer.isBuffer(photo.data)
                ? photo.data
                : Buffer.from(photo.data.buffer || photo.data);
            res.setHeader('Content-Type', photo.mimeType || 'image/jpeg');
            res.setHeader('Cache-Control', 'private, max-age=300');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            return res.send(buf);
        } catch (err) {
            console.error('[GoodbyeAdmin] Error serving DP preview:', err);
            return res.status(500).json({ error: 'Failed to load DP photo preview.' });
        }
    });

    router.post('/api/goodbye/admin/dp/photos', authorize(PERMISSIONS.ANALYTICS_VIEW), goodbyeAdminActionLimiter, (req, res) => {
        dpPhotoUpload.array('photos', MAX_BULK_UPLOAD_COUNT)(req, res, async (uploadErr) => {
            if (uploadErr) {
                const msg = uploadErr.code === 'LIMIT_FILE_SIZE'
                    ? `Each photo must be ${Math.round(MAX_DP_PHOTO_BYTES / (1024 * 1024))} MB or smaller.`
                    : (uploadErr.code === 'LIMIT_FILE_COUNT'
                        ? `Upload up to ${MAX_BULK_UPLOAD_COUNT} photos at a time.`
                        : uploadErr.message || 'Invalid file upload.');
                return res.status(400).json({ error: msg });
            }
            try {
                const files = Array.isArray(req.files) ? req.files : [];
                if (files.length === 0) {
                    return res.status(400).json({ error: 'Select one or more JPEG, PNG, or WebP photos to upload.' });
                }

                const actor = req.user ? (req.user.username || 'admin') : 'admin';
                const saved = [];
                const rejected = [];

                for (const file of files) {
                    const check = validateUploadedMedia(file, 'photo');
                    if (!check.valid || file.size > MAX_DP_PHOTO_BYTES) {
                        rejected.push({
                            name: sanitizePlainText(file.originalname || 'file', 80),
                            reason: file.size > MAX_DP_PHOTO_BYTES ? 'Exceeds 2 MB limit' : (check.error || 'Invalid image')
                        });
                        continue;
                    }
                    const baseLabel = sanitizePlainText(
                        String(file.originalname || 'DP Photo').replace(/\.[^.]+$/, ''),
                        80
                    ) || `DP Photo ${saved.length + 1}`;
                    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

                    const doc = await GoodbyeDpPhoto.create({
                        label: baseLabel,
                        mimeType: check.mimeType || file.mimetype,
                        data: file.buffer,
                        sizeBytes: file.buffer.length,
                        sha256,
                        enabled: true,
                        uploadedBy: actor
                    });
                    saved.push({
                        _id: String(doc._id),
                        label: doc.label,
                        mimeType: doc.mimeType,
                        sizeBytes: doc.sizeBytes,
                        enabled: true,
                        previewUrl: `/api/goodbye/admin/dp/photos/${encodeURIComponent(String(doc._id))}`
                    });
                }

                if (saved.length === 0) {
                    return res.status(400).json({
                        error: 'No valid photos were uploaded.',
                        rejected
                    });
                }

                await logAuditAction(req, 'UPLOAD_GOODBYE_DP_PHOTOS', 'GoodbyeDpPhoto', null, {
                    uploadedCount: saved.length,
                    rejectedCount: rejected.length
                }, 'SUCCESS');

                return res.status(201).json({
                    success: `Uploaded ${saved.length} photo(s) to private backend storage${rejected.length ? ` (${rejected.length} skipped)` : ''}.`,
                    uploaded: saved,
                    rejected
                });
            } catch (err) {
                console.error('[GoodbyeAdmin] Error saving DP photos:', err);
                return res.status(500).json({ error: 'Failed to save uploaded DP photos.' });
            }
        });
    });

    router.patch('/api/goodbye/admin/dp/photos/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid photo ID.' });
            }
            const update = {};
            if (req.body && req.body.label !== undefined) {
                const cleanLabel = sanitizePlainText(req.body.label, 80);
                if (!cleanLabel) return res.status(400).json({ error: 'Label cannot be empty.' });
                update.label = cleanLabel;
            }
            if (req.body && typeof req.body.enabled === 'boolean') {
                update.enabled = req.body.enabled;
            }
            const updated = await GoodbyeDpPhoto.findByIdAndUpdate(id, { $set: update }, { new: true });
            if (!updated) return res.status(404).json({ error: 'DP photo not found.' });
            return res.json({
                success: 'Photo updated.',
                photo: {
                    _id: String(updated._id),
                    label: updated.label,
                    enabled: updated.enabled !== false
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error updating DP photo:', err);
            return res.status(500).json({ error: 'Failed to update DP photo.' });
        }
    });

    router.delete('/api/goodbye/admin/dp/photos/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid photo ID.' });
            }
            const deleted = await GoodbyeDpPhoto.findByIdAndDelete(id);
            if (!deleted) return res.status(404).json({ error: 'DP photo not found.' });
            await removePhotoFromSchedule(id);
            await logAuditAction(req, 'DELETE_GOODBYE_DP_PHOTO', `GoodbyeDpPhoto:${id}`, { label: deleted.label }, null, 'SUCCESS');
            return res.json({ success: 'Photo removed from backend pool and schedule.' });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error deleting DP photo:', err);
            return res.status(500).json({ error: 'Failed to delete DP photo.' });
        }
    });

    router.put('/api/goodbye/admin/dp/schedule', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { cfg } = await getEffectiveDpSchedule();
            const normalized = normalizeDpSchedule(req.body || {});
            cfg.dpSchedule = normalized;
            cfg.updatedBy = req.user ? (req.user.username || 'admin') : 'admin';
            if (typeof cfg.markModified === 'function') cfg.markModified('dpSchedule');
            if (typeof cfg.save === 'function') await cfg.save();

            const active = await resolveActiveDp(new Date(), { includeData: false });
            await logAuditAction(req, 'UPDATE_GOODBYE_DP_SCHEDULE', 'GoodbyeAnalyticsConfig', null, {
                enabled: normalized.enabled,
                mode: normalized.mode,
                timezone: normalized.timezone,
                slotsCount: normalized.slots.length,
                rotateIntervalMinutes: normalized.rotateIntervalMinutes
            }, 'SUCCESS');

            return res.json({
                success: 'DP schedule saved and applied live.',
                schedule: normalized,
                activePreview: {
                    source: active.source,
                    photoId: active.photoId,
                    label: active.label || 'Default Eye Emblem',
                    matchedSlotLabel: active.matchedSlotLabel,
                    matchedReason: active.matchedReason,
                    versionTag: active.versionTag,
                    timezone: active.timezone,
                    localClock: active.localClock,
                    localDate: active.localDate
                }
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error saving DP schedule:', err);
            return res.status(500).json({ error: 'Failed to save DP schedule.' });
        }
    });

    // ==================== 1. PUBLIC WELCOME & DOB GATE (/goodbye) ====================
    // STRICT SECURITY: Returns ZERO question data, progress, comments, or categories before DOB verification.
    router.get('/goodbye', async (req, res) => {
        try {
            if (req.session) {
                req.session.goodbyeVisited = true;
            }

            // Verified visitors go straight to the question library
            const isVerifiedRedirect = Boolean(req.session && req.session.goodbyeVerified === true);

            // Record anonymized geographic visit analytics (never breaks navigation on error)
            await recordGoodbyeVisit(req, { pagePath: '/goodbye', httpStatus: isVerifiedRedirect ? 302 : 200 });

            if (isVerifiedRedirect) {
                return res.redirect('/goodbye/questions');
            }

            const cfg = await getAnalyticsConfig();
            return res.render('goodbye', {
                csrfToken: req.csrfToken ? req.csrfToken() : '',
                introText: (cfg && cfg.preLoginMessage) ? cfg.preLoginMessage : GOODBYE_CONTENT.intro,
                retentionDays: cfg ? cfg.retentionDays : 90
            });
        } catch (err) {
            console.error('[Goodbye] Error rendering /goodbye gate:', err);
            return res.status(500).render('error', {
                error: 'Unable to load the welcome page.',
                csrfToken: req.csrfToken ? req.csrfToken() : ''
            });
        }
    });

    // Backend DOB + Username Verification (creates persistent reader record keyed by username)
    router.post('/api/goodbye/verify', goodbyeVerifyLimiter, async (req, res) => {
        try {
            const { display: rawDisplay, normalized: normalizedUsername } = normalizeReaderUsername(req.body && req.body.username);
            const cleanUsername = sanitizePlainText(rawDisplay, 40);
            if (!cleanUsername || cleanUsername.length < 2) {
                return res.status(400).json({ error: 'Please enter a username (at least 2 characters).' });
            }

            const rawDob = String((req.body && req.body.dob) || '').trim();
            if (!rawDob || !/^\d{4}-\d{2}-\d{2}$/.test(rawDob)) {
                return res.status(400).json({ error: 'Please select a valid date of birth.' });
            }

            const cfg = await getAnalyticsConfig();
            const expectedDob = String((cfg && cfg.accessDob) || process.env.GOODBYE_ACCESS_DOB || '').trim();
            if (!expectedDob) {
                return res.status(503).json({
                    error: 'Verification date is not configured yet. Please set GOODBYE_ACCESS_DOB or configure it in /goodbye/admin.'
                });
            }

            if (!timingSafeMatch(rawDob, expectedDob)) {
                if (req.session) {
                    req.session.goodbyeVerified = false;
                }
                return res.status(403).json({ error: 'Incorrect date of birth. Access was not granted.' });
            }

            const readerKey = computeGoodbyeReaderKey(normalizedUsername);
            if (req.session) {
                req.session.goodbyeVisited = true;
                req.session.goodbyeVerified = true;
                req.session.goodbyeVerifiedAt = new Date().toISOString();
                req.session.goodbyeReaderUsername = cleanUsername;
                req.session.goodbyeReaderKey = readerKey;
            }

            const now = new Date();
            const isLoggedIn = Boolean(req.isAuthenticated && req.isAuthenticated() && req.user);
            const existingProgress = await GoodbyeReadingProgress.findOne({ visitorKey: readerKey });
            const isReturningReader = Boolean(existingProgress);
            const effectiveUsername = (existingProgress && existingProgress.readerUsername)
                ? existingProgress.readerUsername
                : cleanUsername;
            if (req.session) {
                req.session.goodbyeReaderUsername = effectiveUsername;
            }
            const totalQuestions = Math.max(1, getAllQuestionsFlat(cfg && cfg.customQuestions).length);
            const defaultQ1Percent = Math.min(100, Math.round((1 / totalQuestions) * 100));
            const defaultQ1ReadAt = getDefaultReadQ1Timestamp(now);
            const nextLoginCount = (existingProgress ? (Number(existingProgress.loginCount) || 0) : 0) + 1;

            const progressDoc = await GoodbyeReadingProgress.findOneAndUpdate(
                { visitorKey: readerKey },
                {
                    $set: {
                        dobVerified: true,
                        readerUsername: effectiveUsername,
                        readerUsernameNormalized: normalizedUsername,
                        readerLabel: effectiveUsername,
                        loginCount: nextLoginCount,
                        lastLoginAt: now,
                        updatedAt: now
                    },
                    $setOnInsert: {
                        visitorKey: readerKey,
                        loginStatus: isLoggedIn ? 'logged_in' : 'guest',
                        userId: isLoggedIn && req.user._id ? req.user._id : null,
                        firstLoginAt: now,
                        percentComplete: defaultQ1Percent,
                        sectionsRead: ['chapter-1'],
                        questionsRead: [{ num: 1, readAt: defaultQ1ReadAt }],
                        seededFirstQuestionRead: true,
                        locationPrompted: false,
                        locationStatus: 'not_asked'
                    }
                },
                { new: true, upsert: true }
            );

            // Track country & visit specifically upon SUCCESSFUL DOB login using trusted ingress IP
            // (never trusts visitor-supplied req.body.clientPublicIp; stores only truncated IP)
            const useIpinfoProvider = Boolean(getIpinfoToken()) && process.env.NODE_ENV !== 'test';
            await recordGoodbyeVisit(req, {
                pagePath: '/goodbye/login-success',
                dobVerifiedLogin: true,
                httpStatus: 200,
                geoOptions: useIpinfoProvider ? { provider: 'ipinfo' } : {}
            }).catch((trackErr) => {
                console.error('[Goodbye] Error tracking verified DOB login:', trackErr.message);
            });

            const needsLocationPrompt = !Boolean(progressDoc && progressDoc.locationPrompted);
            const questionsReadCount = progressDoc && Array.isArray(progressDoc.questionsRead)
                ? progressDoc.questionsRead.length
                : 0;

            const finish = () => res.json({
                success: isReturningReader
                    ? `Welcome back, ${cleanUsername}. Resuming your reading progress...`
                    : `Welcome, ${cleanUsername}. Verification successful.`,
                verified: true,
                readerUsername: cleanUsername,
                isReturningReader,
                questionsReadCount,
                needsLocationPrompt,
                redirectUrl: '/goodbye/questions'
            });

            if (req.session && typeof req.session.save === 'function') {
                return req.session.save(() => finish());
            }
            return finish();
        } catch (err) {
            console.error('[Goodbye] Error verifying DOB access:', err);
            return res.status(500).json({ error: 'Unable to verify access right now.' });
        }
    });

    // Save optional first-time browser location consent for the verified reader
    router.post('/api/goodbye/location', requireGoodbyeVerified, goodbyeProgressLimiter, async (req, res) => {
        try {
            const visitorKey = computeVisitorKey(req);
            const allowedStatuses = ['granted', 'denied', 'skipped', 'unavailable'];
            const status = String((req.body && req.body.status) || '').toLowerCase();
            if (!allowedStatuses.includes(status)) {
                return res.status(400).json({ error: 'Invalid location status.' });
            }

            const now = new Date();
            const updateSet = {
                locationPrompted: true,
                locationStatus: status,
                updatedAt: now
            };

            if (status === 'granted') {
                const lat = Number(req.body && req.body.latitude);
                const lng = Number(req.body && req.body.longitude);
                const rawAcc = req.body && req.body.accuracy !== undefined ? Number(req.body.accuracy) : null;
                if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
                    return res.status(400).json({ error: 'Invalid coordinates provided.' });
                }
                const accuracy = (rawAcc !== null && Number.isFinite(rawAcc) && rawAcc >= 0)
                    ? Math.round(rawAcc)
                    : null;
                updateSet.locationCoords = {
                    latitude: Math.round(lat * 1e6) / 1e6,
                    longitude: Math.round(lng * 1e6) / 1e6,
                    accuracy,
                    capturedAt: now
                };
            }

            await GoodbyeReadingProgress.findOneAndUpdate(
                { visitorKey },
                {
                    $set: updateSet,
                    $setOnInsert: {
                        visitorKey,
                        readerUsername: (req.session && req.session.goodbyeReaderUsername) || null,
                        readerLabel: (req.session && req.session.goodbyeReaderUsername) || 'Guest Reader',
                        loginStatus: (req.isAuthenticated && req.isAuthenticated() && req.user) ? 'logged_in' : 'guest'
                    }
                },
                { new: true, upsert: true }
            );

            return res.json({
                success: status === 'granted' ? 'Location saved. Thank you.' : 'Location preference saved.',
                status
            });
        } catch (err) {
            console.error('[Goodbye] Error saving optional location consent:', err);
            return res.status(500).json({ error: 'Unable to save location preference.' });
        }
    });

    // Clear DOB session (logout from /goodbye experience — asks username + DOB again next login)
    const handleGoodbyeLogout = (req, res) => {
        if (req.session) {
            delete req.session.goodbyeVerified;
            delete req.session.goodbyeVerifiedAt;
            delete req.session.goodbyeReaderUsername;
            delete req.session.goodbyeReaderKey;
        }
        const respond = () => {
            if (req.method === 'POST') {
                return res.json({ success: true, redirectUrl: '/goodbye' });
            }
            return res.redirect('/goodbye');
        };
        if (req.session && typeof req.session.save === 'function') {
            return req.session.save(() => respond());
        }
        return respond();
    };
    router.post('/api/goodbye/logout', handleGoodbyeLogout);
    router.get('/goodbye/logout', handleGoodbyeLogout);

    // ==================== 2. PROTECTED QUESTION LIBRARY (/goodbye/questions) ====================
    // Shows ALL 100 question texts after DOB verification.
    // ZERO answers, ZERO comments section, ZERO curiosity ranking labels!
    router.get('/goodbye/questions', requireGoodbyeVerified, async (req, res) => {
        try {
            const visitorKey = computeVisitorKey(req);
            const [progressDoc, timeZone, cfg] = await Promise.all([
                GoodbyeReadingProgress.findOne({ visitorKey }),
                getEffectiveReleaseTimezone(),
                getAnalyticsConfig()
            ]);

            const existingVisit = await GoodbyeVisit.find({ visitorKey }).sort({ visitedAt: -1 }).limit(1);
            if (!existingVisit || existingVisit.length === 0) {
                await recordGoodbyeVisit(req, { pagePath: '/goodbye/questions' });
            } else {
                await appendPageVisited(visitorKey, '/goodbye/questions');
            }

            const releaseState = evaluateReleaseState(progressDoc, new Date(), timeZone, cfg && cfg.customQuestions);

            return res.render('goodbye-questions', {
                csrfToken: req.csrfToken ? req.csrfToken() : '',
                postLoginMessage: (cfg && cfg.postLoginMessage) ? cfg.postLoginMessage : '',
                readerUsername: (req.session && req.session.goodbyeReaderUsername) || (progressDoc && progressDoc.readerUsername) || '',
                needsLocationPrompt: !Boolean(progressDoc && progressDoc.locationPrompted),
                progressSummary: {
                    currentQuestionNum: releaseState.currentQuestionNum,
                    windowOpen: releaseState.windowOpen,
                    percentComplete: releaseState.percentComplete,
                    readCount: releaseState.readCount,
                    nextUnlockAt: releaseState.nextUnlockAt,
                    windowCloseAt: releaseState.windowCloseAt,
                    timeZone: releaseState.timeZone,
                    releaseLabel: releaseState.releaseLabel,
                    lockLabel: releaseState.lockLabel
                },
                sections: releaseState.neutralSections
            });
        } catch (err) {
            console.error('[Goodbye] Error rendering /goodbye/questions:', err);
            return res.status(500).render('error', {
                error: 'Unable to load the question library.',
                csrfToken: req.csrfToken ? req.csrfToken() : ''
            });
        }
    });

    // Protected Questions API — returns HTTP 401 when unauthenticated, NEVER leaks answers or ranking labels
    router.get('/api/goodbye/questions', requireGoodbyeVerified, async (req, res) => {
        try {
            const visitorKey = computeVisitorKey(req);
            const [progressDoc, timeZone, cfg] = await Promise.all([
                GoodbyeReadingProgress.findOne({ visitorKey }),
                getEffectiveReleaseTimezone(),
                getAnalyticsConfig()
            ]);
            const releaseState = evaluateReleaseState(progressDoc, new Date(), timeZone, cfg && cfg.customQuestions);

            const questions = releaseState.statuses.map(s => ({
                num: s.num,
                question: s.question,
                status: s.status,
                unlocked: s.unlocked,
                isRead: s.isRead,
                relocked: Boolean(s.relocked),
                unlocksAt: s.unlocksAt ? s.unlocksAt.toISOString() : null,
                locksAt: s.locksAt ? s.locksAt.toISOString() : null
            }));

            return res.json({
                questions,
                progress: {
                    currentQuestionNum: releaseState.currentQuestionNum,
                    windowOpen: releaseState.windowOpen,
                    nextUnlockAt: releaseState.nextUnlockAt,
                    windowCloseAt: releaseState.windowCloseAt,
                    releaseLabel: releaseState.releaseLabel,
                    lockLabel: releaseState.lockLabel,
                    timeZone: releaseState.timeZone
                }
            });
        } catch (err) {
            console.error('[Goodbye] Error fetching questions API:', err);
            return res.status(500).json({ error: 'Unable to load questions.' });
        }
    });

    // ==================== 3. SEPARATE ANSWER READING PAGE (/goodbye/question/:num) ====================
    router.get('/goodbye/question/:num', requireGoodbyeVerified, async (req, res) => {
        try {
            const num = Number(req.params.num);
            if (!Number.isInteger(num) || num < 1) {
                return res.status(404).render('error', {
                    error: 'Question not found.',
                    csrfToken: req.csrfToken ? req.csrfToken() : ''
                });
            }

            const visitorKey = computeVisitorKey(req);
            const isLoggedIn = Boolean(req.isAuthenticated && req.isAuthenticated() && req.user);
            const cfg = await getAnalyticsConfig();
            const customQuestions = cfg && cfg.customQuestions;
            const questionData = getQuestionByNum(num, customQuestions);
            if (!questionData) {
                return res.status(404).render('error', {
                    error: 'Question not found.',
                    csrfToken: req.csrfToken ? req.csrfToken() : ''
                });
            }

            const existingVisit = await GoodbyeVisit.find({ visitorKey }).sort({ visitedAt: -1 }).limit(1);
            if (!existingVisit || existingVisit.length === 0) {
                await recordGoodbyeVisit(req, { pagePath: `/goodbye/question/${num}` });
            } else {
                await appendPageVisited(visitorKey, `/goodbye/question/${num}`);
            }

            const timeZone = await getEffectiveReleaseTimezone();
            let progressDoc = await GoodbyeReadingProgress.findOne({ visitorKey });
            let releaseState = evaluateReleaseState(progressDoc, new Date(), timeZone, customQuestions);
            const currentIdx = releaseState.statuses.findIndex(s => s.num === num);
            const currentStatus = currentIdx >= 0 ? releaseState.statuses[currentIdx] : null;
            const prevStatus = currentIdx > 0 ? releaseState.statuses[currentIdx - 1] : null;

            // Strictly block future/skipped answers (HTTP 403, ZERO answer text sent!)
            if (!currentStatus || !currentStatus.unlocked) {
                const unlockTimeLabel = currentStatus && currentStatus.unlocksAt
                    ? formatDisplayDateTime(currentStatus.unlocksAt, releaseState.timeZone)
                    : null;

                return res.status(403).render('goodbye-question', {
                    csrfToken: req.csrfToken ? req.csrfToken() : '',
                    locked: true,
                    relocked: Boolean(currentStatus && currentStatus.relocked),
                    questionMeta: {
                        num: questionData.num,
                        question: questionData.question,
                        chapterNumber: questionData.chapterNumber,
                        chapterTitle: questionData.chapterTitle,
                        isFinal: questionData.isFinal
                    },
                    answer: null,
                    readAtLabel: null,
                    locksAtIso: null,
                    locksAtLabel: null,
                    unlocksAtIso: currentStatus && currentStatus.unlocksAt ? currentStatus.unlocksAt.toISOString() : null,
                    unlockTimeLabel,
                    nextQuestionStatus: null,
                    prevNum: (prevStatus && prevStatus.unlocked) ? prevStatus.num : null,
                    progressSummary: {
                        currentQuestionNum: releaseState.currentQuestionNum,
                        windowOpen: releaseState.windowOpen,
                        percentComplete: releaseState.percentComplete,
                        releaseLabel: releaseState.releaseLabel,
                        lockLabel: releaseState.lockLabel,
                        timeZone: releaseState.timeZone
                    },
                    comments: []
                });
            }

            // Record first reading timestamp atomically so next 11:00 PM window stays anchored
            const now = new Date();
            const existingReadEntry = progressDoc && Array.isArray(progressDoc.questionsRead)
                ? progressDoc.questionsRead.find(r => Number(r.num) === num)
                : null;
            const readAtDate = existingReadEntry && existingReadEntry.readAt ? new Date(existingReadEntry.readAt) : now;

            if (!existingReadEntry) {
                const nextReads = (progressDoc && Array.isArray(progressDoc.questionsRead))
                    ? [...progressDoc.questionsRead.map(r => ({ num: Number(r.num), readAt: r.readAt || now })), { num, readAt: now }]
                    : [{ num, readAt: now }];

                const totalQuestions = Math.max(1, releaseState.statuses.length);
                const computedPercent = Math.min(100, Math.round((nextReads.length / totalQuestions) * 100));
                progressDoc = await GoodbyeReadingProgress.findOneAndUpdate(
                    { visitorKey },
                    {
                        $set: {
                            questionsRead: nextReads,
                            lastSection: questionData.chapterId,
                            updatedAt: now
                        },
                        $setOnInsert: {
                            visitorKey,
                            loginStatus: isLoggedIn ? 'logged_in' : 'guest',
                            userId: isLoggedIn && req.user._id ? req.user._id : null,
                            readerLabel: isLoggedIn ? sanitizePlainText(req.user.displayName || req.user.username, 80) : 'Guest Reader',
                            completedAt: null
                        },
                        $addToSet: { sectionsRead: questionData.chapterId },
                        $max: { percentComplete: computedPercent }
                    },
                    { new: true, upsert: true }
                );
            }

            releaseState = evaluateReleaseState(progressDoc, now, timeZone, customQuestions);
            const updatedCurrentIdx = releaseState.statuses.findIndex(s => s.num === num);
            const nextStatus = (updatedCurrentIdx >= 0 && updatedCurrentIdx < releaseState.statuses.length - 1)
                ? releaseState.statuses[updatedCurrentIdx + 1]
                : null;
            const updatedPrevStatus = updatedCurrentIdx > 0 ? releaseState.statuses[updatedCurrentIdx - 1] : null;

            // Strictly scope comments to THIS question only
            const comments = await GoodbyeComment.find({ questionNum: num }).sort({ createdAt: -1 }).limit(50);

            const updatedCurrentStatus = releaseState.statuses.find(s => s.num === num);
            return res.render('goodbye-question', {
                csrfToken: req.csrfToken ? req.csrfToken() : '',
                locked: false,
                relocked: false,
                readerNoteMessage: (cfg && cfg.readerNoteMessage) ? cfg.readerNoteMessage : '',
                questionMeta: {
                    num: questionData.num,
                    question: questionData.question,
                    chapterNumber: questionData.chapterNumber,
                    chapterTitle: questionData.chapterTitle,
                    chapterNote: questionData.chapterNote,
                    isFinal: questionData.isFinal
                },
                answer: questionData.answer,
                readAtLabel: formatDisplayDateTime(readAtDate, releaseState.timeZone),
                locksAtIso: updatedCurrentStatus && updatedCurrentStatus.locksAt ? updatedCurrentStatus.locksAt.toISOString() : releaseState.windowCloseAt,
                locksAtLabel: updatedCurrentStatus && updatedCurrentStatus.locksAt
                    ? formatDisplayDateTime(updatedCurrentStatus.locksAt, releaseState.timeZone)
                    : (releaseState.windowCloseAt ? formatDisplayDateTime(releaseState.windowCloseAt, releaseState.timeZone) : null),
                unlocksAtIso: nextStatus && nextStatus.unlocksAt ? nextStatus.unlocksAt.toISOString() : null,
                unlockTimeLabel: nextStatus && nextStatus.unlocksAt
                    ? formatDisplayDateTime(nextStatus.unlocksAt, releaseState.timeZone)
                    : null,
                nextQuestionStatus: nextStatus ? {
                    num: nextStatus.num,
                    unlocked: nextStatus.unlocked,
                    isRead: nextStatus.isRead,
                    unlocksAtIso: nextStatus.unlocksAt ? nextStatus.unlocksAt.toISOString() : null,
                    unlockTimeLabel: nextStatus.unlocksAt
                        ? formatDisplayDateTime(nextStatus.unlocksAt, releaseState.timeZone)
                        : null
                } : null,
                prevNum: (updatedPrevStatus && updatedPrevStatus.unlocked) ? updatedPrevStatus.num : null,
                progressSummary: {
                    currentQuestionNum: releaseState.currentQuestionNum,
                    windowOpen: releaseState.windowOpen,
                    percentComplete: releaseState.percentComplete,
                    releaseLabel: releaseState.releaseLabel,
                    lockLabel: releaseState.lockLabel,
                    timeZone: releaseState.timeZone
                },
                comments: (comments || []).map(c => ({
                    _id: c._id,
                    authorName: c.authorName,
                    message: c.message,
                    loginStatus: c.loginStatus,
                    questionNum: c.questionNum,
                    createdAt: c.createdAt
                }))
            });
        } catch (err) {
            console.error('[Goodbye] Error rendering question reader:', err);
            return res.status(500).render('error', {
                error: 'Unable to load this question right now.',
                csrfToken: req.csrfToken ? req.csrfToken() : ''
            });
        }
    });

    // Protected Progress Update API
    router.post('/api/goodbye/progress', requireGoodbyeVerified, goodbyeProgressLimiter, async (req, res) => {
        try {
            const visitorKey = computeVisitorKey(req);
            const isLoggedIn = Boolean(req.isAuthenticated && req.isAuthenticated() && req.user);

            const rawPercent = Number(req.body && req.body.percentComplete);
            const percentComplete = Number.isFinite(rawPercent)
                ? Math.min(100, Math.max(0, Math.round(rawPercent)))
                : 0;

            const requestedSection = sanitizePlainText(req.body && req.body.section, 60).toLowerCase();
            const validSection = ALLOWED_SECTIONS.includes(requestedSection) ? requestedSection : 'intro';

            const now = new Date();
            const setFields = { lastSection: validSection, updatedAt: now };
            const setOnInsertFields = {
                visitorKey,
                loginStatus: isLoggedIn ? 'logged_in' : 'guest',
                userId: isLoggedIn && req.user._id ? req.user._id : null,
                readerLabel: isLoggedIn ? sanitizePlainText(req.user.displayName || req.user.username, 80) : 'Guest Reader',
                completedAt: null
            };
            if (isLoggedIn && req.user) {
                setFields.loginStatus = 'logged_in';
                setFields.userId = req.user._id || null;
                setFields.readerLabel = sanitizePlainText(req.user.displayName || req.user.username, 80);
            }

            let record = await GoodbyeReadingProgress.findOneAndUpdate(
                { visitorKey },
                {
                    $set: setFields,
                    $setOnInsert: setOnInsertFields,
                    $addToSet: { sectionsRead: validSection },
                    $max: { percentComplete }
                },
                { new: true, upsert: true }
            );

            if (record && record.percentComplete >= 100 && !record.completedAt) {
                record = await GoodbyeReadingProgress.findByIdAndUpdate(
                    record._id,
                    { $set: { completedAt: now } },
                    { new: true }
                ) || record;
            }

            await appendPageVisited(visitorKey, `/goodbye#${validSection}`);

            return res.json({
                success: true,
                progress: {
                    percentComplete: record.percentComplete,
                    sectionsRead: record.sectionsRead,
                    lastSection: record.lastSection,
                    completedAt: record.completedAt || null
                }
            });
        } catch (err) {
            console.error('[Goodbye] Error saving reading progress:', err);
            return res.status(500).json({ error: 'Unable to save reading progress.' });
        }
    });

    // Protected Per-Question Comment API
    router.post('/api/goodbye/comments', requireGoodbyeVerified, goodbyeCommentLimiter, async (req, res) => {
        try {
            const visitorKey = computeVisitorKey(req);
            const isLoggedIn = Boolean(req.isAuthenticated && req.isAuthenticated() && req.user);

            const message = sanitizePlainText(req.body && req.body.message, 2000);
            if (!message || message.length < 2) {
                return res.status(400).json({ error: 'Please enter a message before posting.' });
            }

            const rawName = (req.session && req.session.goodbyeReaderUsername)
                ? ((req.body && req.body.authorName) || req.session.goodbyeReaderUsername)
                : (isLoggedIn
                    ? ((req.body && req.body.authorName) || req.user.displayName || req.user.username)
                    : ((req.body && req.body.authorName) || 'Anonymous Visitor'));
            const authorName = sanitizePlainText(rawName, 80) || 'Anonymous Visitor';

            let questionNum = null;
            if (req.body && req.body.questionNum !== undefined && req.body.questionNum !== null && req.body.questionNum !== '') {
                const parsedQ = Number(req.body.questionNum);
                if (Number.isInteger(parsedQ) && parsedQ >= 1) {
                    questionNum = parsedQ;
                }
            }

            const comment = await GoodbyeComment.create({
                visitorKey,
                userId: isLoggedIn && req.user._id ? req.user._id : null,
                authorName,
                message,
                loginStatus: isLoggedIn ? 'logged_in' : 'guest',
                questionNum,
                createdAt: new Date()
            });

            await appendPageVisited(visitorKey, questionNum ? `/goodbye/question/${questionNum}#comments` : '/goodbye#comments');

            return res.status(201).json({
                success: 'Thank you for leaving a note.',
                comment: {
                    _id: comment._id,
                    authorName: comment.authorName,
                    message: comment.message,
                    loginStatus: comment.loginStatus,
                    questionNum: comment.questionNum || null,
                    createdAt: comment.createdAt
                }
            });
        } catch (err) {
            console.error('[Goodbye] Error saving comment:', err);
            return res.status(500).json({ error: 'Unable to post comment.' });
        }
    });

    return router;
}

module.exports = createGoodbyeRouter;
