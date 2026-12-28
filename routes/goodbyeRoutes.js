const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const sanitizeHtml = require('sanitize-html');

const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeComment = require('../models/goodbyeComment');
const GoodbyeReadingProgress = require('../models/goodbyeReadingProgress');
const { PERMISSIONS, ROLES, ALL_PERMISSIONS } = require('../config/permissions');
const { authorize, logAuditAction } = require('../middleware/auth');
const { computeVisitorKey, normalizeCountryCode, normalizeIp, isPrivateOrLocalIp, getIpinfoToken } = require('../services/geoService');
const {
    getAnalyticsConfig,
    purgeExpiredVisits,
    recordGoodbyeVisit,
    appendPageVisited,
    buildGeographicAnalytics,
    buildCombinedVisitorView
} = require('../services/goodbyeAnalyticsService');
const {
    CURIOSITY_TIERS,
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

function sanitizeAnswerInput(rawAnswer) {
    if (Array.isArray(rawAnswer)) {
        return rawAnswer
            .map(part => {
                if (part && typeof part === 'object' && part.text !== undefined) {
                    const clean = sanitizePlainText(part.text, 5000);
                    return clean ? { text: clean, bold: Boolean(part.bold) } : null;
                }
                const clean = sanitizePlainText(part, 5000);
                return clean || null;
            })
            .filter(Boolean);
    }
    if (typeof rawAnswer === 'string') {
        const blocks = rawAnswer.split(/\r?\n\s*\r?\n/).map(b => sanitizePlainText(b, 5000)).filter(Boolean);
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
            if (Number.isInteger(num) && num >= 1 && num <= 100) {
                readCounts.set(num, (readCounts.get(num) || 0) + 1);
            }
        }
    }

    const commentDocs = await GoodbyeComment.find({});
    const commentCounts = new Map();
    for (const c of commentDocs || []) {
        const num = Number(c && c.questionNum);
        if (Number.isInteger(num) && num >= 1 && num <= 100) {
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
            const [analytics, commentsCount, progressCount, questionsSummary] = await Promise.all([
                buildGeographicAnalytics({ limit: 100 }),
                GoodbyeComment.countDocuments({}),
                GoodbyeReadingProgress.countDocuments({}),
                buildAdminQuestionsSummary(cfg && cfg.customQuestions)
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
            if (!Number.isInteger(num) || num < 1 || num > 100) {
                return res.status(400).json({ error: 'Question number must be between 1 and 100.' });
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
                    if (Number.isInteger(n) && n >= 1 && n <= 100) existingMap.set(n, item);
                }
            }
            const chapterTitle = req.body && req.body.chapterTitle !== undefined
                ? sanitizePlainText(req.body.chapterTitle, 160)
                : (existingMap.get(num)?.chapterTitle || undefined);
            existingMap.set(num, {
                num,
                question: questionText,
                answer: answerParts,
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

            if (rawList) {
                const map = new Map();
                if (!replaceAll && Array.isArray(cfg.customQuestions)) {
                    for (const item of cfg.customQuestions) {
                        const n = Number(item && item.num);
                        if (Number.isInteger(n) && n >= 1 && n <= 100) map.set(n, item);
                    }
                }
                for (const item of rawList) {
                    const num = Number(item && item.num);
                    if (!Number.isInteger(num) || num < 1 || num > 100) continue;
                    const qText = sanitizePlainText(item.question, 600);
                    const ansParts = sanitizeAnswerInput(item.answer);
                    if (!qText || !ansParts.length) continue;
                    const chTitle = item.chapterTitle ? sanitizePlainText(item.chapterTitle, 160) : undefined;
                    map.set(num, {
                        num,
                        question: qText,
                        answer: ansParts,
                        ...(chTitle ? { chapterTitle: chTitle } : {})
                    });
                    importedCount++;
                }
                if (importedCount === 0 && !rawMessages) {
                    return res.status(400).json({ error: 'No valid questions (num 1–100 with non-empty question & answer) found in import.' });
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
                updatedMessages: Boolean(rawMessages),
                replaceAll
            }, 'SUCCESS');

            const questions = await buildAdminQuestionsSummary(cfg.customQuestions);
            return res.json({
                success: `Import complete: ${importedCount} question(s) imported${rawMessages ? ' and page messages updated' : ''}.`,
                importedCount,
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
                    deviceType: req.query.deviceType,
                    loginStatus: req.query.loginStatus,
                    days: req.query.days,
                    limit: req.query.limit || 100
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

    router.get('/api/goodbye/admin/analytics/export', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const analytics = await buildGeographicAnalytics({ limit: 500 });
            await logAuditAction(req, 'EXPORT_GOODBYE_ANALYTICS', '/goodbye/admin', null, {
                totalVisits: analytics.summary.totalVisits
            }, 'SUCCESS');

            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="goodbye-geo-analytics-${new Date().toISOString().slice(0, 10)}.json"`);
            return res.send(JSON.stringify({
                exportedAt: new Date().toISOString(),
                privacyNote: 'Approximate IP-based country analytics only. Full raw IP addresses are not stored or exported.',
                ...analytics
            }, null, 2));
        } catch (err) {
            console.error('[GoodbyeAdmin] Error exporting analytics:', err);
            return res.status(500).json({ error: 'Failed to export analytics.' });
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
            return res.json({
                success: outcome.retentionDays === 0
                    ? 'Automatic retention is disabled (0 days). No records were purged.'
                    : `Purged ${outcome.purgedCount} visit record(s) older than ${outcome.retentionDays} day(s).`,
                ...outcome
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error purging expired visits:', err);
            return res.status(500).json({ error: 'Failed to purge expired analytics records.' });
        }
    });

    router.delete('/api/goodbye/admin/analytics/visits/:id', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid visit record ID.' });
            }
            const deleted = await GoodbyeVisit.findByIdAndDelete(id);
            if (!deleted) {
                return res.status(404).json({ error: 'Visit record not found.' });
            }
            await logAuditAction(req, 'DELETE_GOODBYE_VISIT', `GoodbyeVisit:${id}`, { country: deleted.country, visitedAt: deleted.visitedAt }, null, 'SUCCESS');
            return res.json({ success: 'Visit record deleted.' });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error deleting visit:', err);
            return res.status(500).json({ error: 'Failed to delete visit record.' });
        }
    });

    router.delete('/api/goodbye/admin/analytics', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const { olderThanDays, countryCode, all } = req.query;
            let filter = null;
            let description = '';

            if (all === 'true') {
                filter = {};
                description = 'all visit analytics records';
            } else if (olderThanDays !== undefined) {
                const days = Number(olderThanDays);
                if (!Number.isFinite(days) || days <= 0 || days > 3650) {
                    return res.status(400).json({ error: 'olderThanDays must be a positive number between 1 and 3650.' });
                }
                const cutoff = new Date(Date.now() - Math.floor(days) * 24 * 60 * 60 * 1000);
                filter = { visitedAt: { $lt: cutoff } };
                description = `visit records older than ${Math.floor(days)} day(s)`;
            } else if (countryCode) {
                if (String(countryCode).toUpperCase() === 'UNKNOWN') {
                    filter = { country: 'Unknown' };
                    description = 'Unknown country visit records';
                } else {
                    const code = normalizeCountryCode(countryCode);
                    if (!code) {
                        return res.status(400).json({ error: 'Invalid countryCode parameter.' });
                    }
                    filter = { countryCode: code };
                    description = `visit records for country ${code}`;
                }
            } else {
                return res.status(400).json({ error: 'Specify all=true, olderThanDays=<N>, or countryCode=<ISO>.' });
            }

            const result = await GoodbyeVisit.deleteMany(filter);
            const deletedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : 0;

            await logAuditAction(req, 'BULK_DELETE_GOODBYE_VISITS', 'GoodbyeVisit', { description }, { deletedCount }, 'SUCCESS');
            return res.json({ success: `Deleted ${deletedCount} ${description}.`, deletedCount });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error bulk deleting analytics:', err);
            return res.status(500).json({ error: 'Failed to delete analytics records.' });
        }
    });

    router.get('/api/goodbye/admin/comments', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
        try {
            const filter = {};
            const qNum = Number(req.query.questionNum);
            if (Number.isInteger(qNum) && qNum >= 1 && qNum <= 100) {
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
                records: (records || []).map(r => ({
                    _id: r._id,
                    visitorKey: r.visitorKey,
                    readerLabel: r.readerLabel,
                    loginStatus: r.loginStatus,
                    percentComplete: r.percentComplete,
                    sectionsRead: Array.isArray(r.sectionsRead) ? r.sectionsRead : [],
                    questionsReadCount: Array.isArray(r.questionsRead) ? r.questionsRead.length : 0,
                    lastSection: r.lastSection,
                    completedAt: r.completedAt || null,
                    updatedAt: r.updatedAt
                }))
            });
        } catch (err) {
            console.error('[GoodbyeAdmin] Error fetching reading progress:', err);
            return res.status(500).json({ error: 'Failed to load reading progress.' });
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

    // ==================== 1. PUBLIC WELCOME & DOB GATE (/goodbye) ====================
    // STRICT SECURITY: Returns ZERO question data, progress, comments, or categories before DOB verification.
    router.get('/goodbye', async (req, res) => {
        try {
            if (req.session) {
                req.session.goodbyeVisited = true;
            }

            // Record anonymized geographic visit analytics
            await recordGoodbyeVisit(req, { pagePath: '/goodbye' });

            // Verified visitors go straight to the question library
            if (req.session && req.session.goodbyeVerified === true) {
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

    // Backend DOB Verification (creates authenticated session for /goodbye/questions)
    router.post('/api/goodbye/verify', goodbyeVerifyLimiter, async (req, res) => {
        try {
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

            if (req.session) {
                req.session.goodbyeVisited = true;
                req.session.goodbyeVerified = true;
                req.session.goodbyeVerifiedAt = new Date().toISOString();
            }

            const visitorKey = computeVisitorKey(req);
            const isLoggedIn = Boolean(req.isAuthenticated && req.isAuthenticated() && req.user);
            await GoodbyeReadingProgress.findOneAndUpdate(
                { visitorKey },
                {
                    $set: { dobVerified: true, updatedAt: new Date() },
                    $setOnInsert: {
                        visitorKey,
                        loginStatus: isLoggedIn ? 'logged_in' : 'guest',
                        userId: isLoggedIn && req.user._id ? req.user._id : null,
                        readerLabel: isLoggedIn ? sanitizePlainText(req.user.displayName || req.user.username, 80) : 'Guest Reader',
                        percentComplete: 0,
                        sectionsRead: [],
                        questionsRead: []
                    }
                },
                { new: true, upsert: true }
            );

            // Track country & visit specifically upon SUCCESSFUL DOB login using server-side ipinfo.io token
            // (never exposes the token to frontend JS; stores only truncated IP)
            const clientPublicIpRaw = req.body && req.body.clientPublicIp ? normalizeIp(String(req.body.clientPublicIp)) : '';
            const safeOverrideIp = (clientPublicIpRaw && !isPrivateOrLocalIp(clientPublicIpRaw)) ? clientPublicIpRaw : null;
            const useIpinfoProvider = Boolean(getIpinfoToken()) && process.env.NODE_ENV !== 'test';
            await recordGoodbyeVisit(req, {
                pagePath: '/goodbye/login-success',
                overrideIp: safeOverrideIp,
                dobVerifiedLogin: true,
                geoOptions: useIpinfoProvider ? { provider: 'ipinfo' } : {}
            }).catch((trackErr) => {
                console.error('[Goodbye] Error tracking verified DOB login:', trackErr.message);
            });

            const finish = () => res.json({
                success: 'Verification successful. Opening your questions...',
                verified: true,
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

    // Clear DOB session (logout from /goodbye experience)
    const handleGoodbyeLogout = (req, res) => {
        if (req.session) {
            delete req.session.goodbyeVerified;
            delete req.session.goodbyeVerifiedAt;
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
            if (!Number.isInteger(num) || num < 1 || num > 100) {
                return res.status(404).render('error', {
                    error: 'Question not found. Choose a question between 1 and 100.',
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
            const currentStatus = releaseState.statuses.find(s => s.num === num);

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
                    prevNum: (num > 1 && releaseState.statuses[num - 2]?.unlocked) ? num - 1 : null,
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

                const computedPercent = Math.min(100, Math.round((nextReads.length / 100) * 100));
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
            const nextStatus = num < 100 ? releaseState.statuses.find(s => s.num === num + 1) : null;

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
                prevNum: (num > 1 && releaseState.statuses[num - 2]?.unlocked) ? num - 1 : null,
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

            const rawName = isLoggedIn
                ? (req.body && req.body.authorName) || req.user.displayName || req.user.username
                : (req.body && req.body.authorName) || 'Anonymous Visitor';
            const authorName = sanitizePlainText(rawName, 80) || 'Anonymous Visitor';

            let questionNum = null;
            if (req.body && req.body.questionNum !== undefined && req.body.questionNum !== null && req.body.questionNum !== '') {
                const parsedQ = Number(req.body.questionNum);
                if (Number.isInteger(parsedQ) && parsedQ >= 1 && parsedQ <= 100) {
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
