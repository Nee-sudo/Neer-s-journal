const express = require('express');
const mongoose = require('mongoose');
const Content = require('../models/content');
const User = require('../models/user');
const UserContentAccess = require('../models/userContentAccess');
const { isAuthenticated, logAuditAction } = require('../middleware/auth');
const { evaluateContentAccess, toPublicContentDTO, isAdminOrOwner } = require('../services/accessControl');
const {
    fileExistsAsync,
    getPrivateMediaInfoAsync,
    getMimeForExtension,
    readPrivateFileAsync,
    statPrivateFileAsync,
    createPrivateReadStreamAsync,
    signMediaUrl,
    verifyMediaSignature
} = require('../services/storageService');
const { generateBlurredPreviewPng } = require('../services/thumbnailService');

function createContentRouter({ getPortfolioData }) {
    const router = express.Router();

    // Public Landing Page at `/`
    router.get('/', async (req, res) => {
        try {
            const portfolio = await getPortfolioData();
            const publishedItems = await Content.find({
                published: true,
                accessLevel: { $ne: 'private' }
            }).sort({ createdAt: -1 });

            // Check which premium items current user has already unlocked (if logged in)
            const unlockedIds = new Set();
            const savedIds = new Set(
                req.user && Array.isArray(req.user.savedArticles)
                    ? req.user.savedArticles.map(id => String(id))
                    : []
            );

            if (req.user && req.user._id) {
                const accessRows = await UserContentAccess.find({
                    user: req.user._id,
                    status: 'active'
                });
                accessRows.forEach(row => unlockedIds.add(String(row.content)));
            }

            const safeDtos = (publishedItems || []).map(item => {
                const idStr = String(item._id);
                const unlocked = item.accessLevel === 'public'
                    || isAdminOrOwner(req.user, item)
                    || (item.accessLevel === 'registered' && Boolean(req.user && req.user.emailVerified))
                    || unlockedIds.has(idStr);
                return toPublicContentDTO(item, {
                    includeBody: false, // Landing page displays previews only
                    unlocked,
                    isSaved: savedIds.has(idStr)
                });
            });

            const articles = safeDtos.filter(c => ['blog', 'story', 'update', 'journal'].includes(c.contentType));
            const videos = safeDtos.filter(c => c.contentType === 'video');
            const gallery = safeDtos.filter(c => c.contentType === 'photo');

            const stats = {
                projectsCount: Array.isArray(portfolio.projects) ? portfolio.projects.length : 0,
                essaysCount: articles.length,
                videosCount: videos.length,
                photosCount: gallery.length
            };

            res.render('landing', {
                csrfToken: req.csrfToken(),
                ...portfolio,
                articles,
                videos,
                gallery,
                stats,
                error: null
            });
        } catch (err) {
            console.error('Error loading landing page:', err);
            res.status(500).render('error', {
                error: 'Unable to load the sanctuary landing page.',
                csrfToken: req.csrfToken()
            });
        }
    });

    // View Single Content Item (Enforces strict server-side authorization)
    router.get('/content/:id', async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(404).render('error', { error: 'Content not found.', csrfToken: req.csrfToken() });
            }

            const content = await Content.findById(req.params.id);
            if (!content) {
                return res.status(404).render('error', { error: 'Content not found.', csrfToken: req.csrfToken() });
            }

            const access = await evaluateContentAccess(req.user, content);

            // Private or unpublished items must not reveal metadata to unauthorized visitors
            if ((content.accessLevel === 'private' || !content.published) && !access.allowed) {
                await logAuditAction(req, 'UNAUTHORIZED_PRIVATE_CONTENT_ATTEMPT', `Content:${content._id}`, null, { accessLevel: content.accessLevel }, 'BLOCKED');
                return res.status(access.status === 401 ? 401 : 403).render('error', {
                    error: access.reason,
                    csrfToken: req.csrfToken()
                });
            }

            const savedIds = req.user && Array.isArray(req.user.savedArticles)
                ? req.user.savedArticles.map(id => String(id))
                : [];

            const dto = toPublicContentDTO(content, {
                includeBody: access.allowed,
                unlocked: access.allowed,
                isSaved: savedIds.includes(String(content._id))
            });

            let signedMediaUrl = '';
            if (access.allowed && content.privateStorageKey) {
                signedMediaUrl = signMediaUrl(content._id, req.user ? req.user._id : 'public', 300);
            }

            return res.render('content-detail', {
                csrfToken: req.csrfToken(),
                item: dto,
                access,
                signedMediaUrl,
                demoMode: process.env.PAYMENT_DEMO_MODE !== 'false'
            });
        } catch (err) {
            console.error('Error viewing content:', err);
            res.status(500).render('error', { error: 'Error loading content item.', csrfToken: req.csrfToken() });
        }
    });

    // Safe Public Blurred Preview Thumbnail Endpoint (NEVER accesses privateStorageKey)
    router.get('/media/preview/:id', async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(404).json({ error: 'Preview not found.' });
            }

            const content = await Content.findById(req.params.id);
            if (!content) {
                return res.status(404).json({ error: 'Preview not found.' });
            }

            const adminOrOwner = isAdminOrOwner(req.user, content);
            if ((!content.published || content.accessLevel === 'private') && !adminOrOwner) {
                return res.status(403).json({ error: 'Preview is not available.' });
            }

            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', 'public, max-age=300');

            if (content.previewStorageKey && await fileExistsAsync('previews', content.previewStorageKey)) {
                const info = await getPrivateMediaInfoAsync('previews', content.previewStorageKey);
                const buf = await readPrivateFileAsync('previews', content.previewStorageKey);
                res.setHeader('Content-Type', info.mimeType || getMimeForExtension(content.previewStorageKey) || 'image/png');
                return res.send(buf);
            }

            // Safe generated fallback blurred PNG (never touches original media)
            const fallbackPng = generateBlurredPreviewPng(null, String(content._id));
            res.setHeader('Content-Type', 'image/png');
            return res.send(fallbackPng);
        } catch (err) {
            console.error('Preview serve error:', err);
            return res.status(500).json({ error: 'Failed to serve preview.' });
        }
    });

    // Authorized Private Original Media Streaming (Supports direct authorized route & HMAC signed URL)
    const serveAuthorizedMedia = async (req, res, requireSignedCheck = false) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(404).json({ error: 'Media not found.' });
            }

            const content = await Content.findById(req.params.id);
            if (!content) {
                return res.status(404).json({ error: 'Media not found.' });
            }

            if (requireSignedCheck) {
                const { uid, expires, sig } = req.query;
                const expectedUid = req.user ? String(req.user._id) : 'public';
                if (String(uid || '') !== expectedUid || !verifyMediaSignature(content._id, uid, expires, sig)) {
                    await logAuditAction(req, 'INVALID_SIGNED_MEDIA_URL', `Content:${content._id}`, null, null, 'BLOCKED');
                    return res.status(403).json({ error: 'Invalid or expired signed media URL.' });
                }
            }

            const access = await evaluateContentAccess(req.user, content);
            if (!access.allowed) {
                await logAuditAction(req, 'UNAUTHORIZED_MEDIA_ACCESS', `Content:${content._id}`, null, { reason: access.reason }, 'BLOCKED');
                return res.status(access.status || 403).json({ error: access.reason });
            }

            if (!content.privateStorageKey || !(await fileExistsAsync('originals', content.privateStorageKey))) {
                return res.status(404).json({ error: 'Media asset not found in private storage.' });
            }

            const stat = await statPrivateFileAsync('originals', content.privateStorageKey);
            const mimeType = content.mediaMimeType || stat.mimeType || 'application/octet-stream';

            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', 'private, no-store, max-age=0');
            res.setHeader('Content-Disposition', 'inline');
            res.setHeader('Accept-Ranges', 'bytes');

            const range = req.headers.range;
            if (range) {
                const parts = range.replace(/bytes=/, '').split('-');
                const start = parseInt(parts[0], 10);
                const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
                if (Number.isNaN(start) || start >= stat.size || end >= stat.size || start > end) {
                    return res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
                }
                const chunkSize = (end - start) + 1;
                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
                res.setHeader('Content-Length', chunkSize);
                res.setHeader('Content-Type', mimeType);
                const rangeStream = await createPrivateReadStreamAsync('originals', content.privateStorageKey, { start, end });
                return rangeStream.pipe(res);
            }

            res.setHeader('Content-Length', stat.size);
            res.setHeader('Content-Type', mimeType);
            const fullStream = await createPrivateReadStreamAsync('originals', content.privateStorageKey);
            return fullStream.pipe(res);
        } catch (err) {
            console.error('Media streaming error:', err);
            return res.status(500).json({ error: 'Failed to stream media.' });
        }
    };

    router.get('/media/content/:id', (req, res) => serveAuthorizedMedia(req, res, false));
    router.get('/media/signed/:id', (req, res) => serveAuthorizedMedia(req, res, true));

    // Public JSON preview feed (never returns private items or bodies of protected items)
    router.get('/api/public/content', async (req, res) => {
        try {
            const filter = { published: true, accessLevel: { $ne: 'private' } };
            if (req.query.type && ['photo', 'video', 'blog', 'story', 'update'].includes(String(req.query.type))) {
                filter.contentType = String(req.query.type);
            }
            const items = await Content.find(filter).sort({ createdAt: -1 });
            res.json({
                items: (items || []).map(item => toPublicContentDTO(item, { includeBody: false }))
            });
        } catch (err) {
            console.error('Public content API error:', err);
            res.status(500).json({ error: 'Failed to load public previews.' });
        }
    });

    // Save / Unsave Article to Personal Dashboard
    router.post('/api/content/:id/save', isAuthenticated, async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({ error: 'Invalid content ID.' });
            }
            const content = await Content.findById(req.params.id);
            const access = await evaluateContentAccess(req.user, content);
            if (!access.allowed) {
                return res.status(access.status || 403).json({ error: access.reason });
            }

            const user = await User.findById(req.user._id);
            if (!user) return res.status(404).json({ error: 'User not found.' });
            user.savedArticles = Array.isArray(user.savedArticles) ? user.savedArticles : [];
            if (!user.savedArticles.some(id => String(id) === String(content._id))) {
                user.savedArticles.push(content._id);
                await user.save();
            }
            res.json({ success: 'Article saved to your dashboard.', saved: true });
        } catch (err) {
            console.error('Save article error:', err);
            res.status(500).json({ error: 'Could not save article.' });
        }
    });

    router.delete('/api/content/:id/save', isAuthenticated, async (req, res) => {
        try {
            const user = await User.findById(req.user._id);
            if (!user) return res.status(404).json({ error: 'User not found.' });
            user.savedArticles = (user.savedArticles || []).filter(id => String(id) !== String(req.params.id));
            await user.save();
            res.json({ success: 'Removed from saved articles.', saved: false });
        } catch (err) {
            console.error('Unsave article error:', err);
            res.status(500).json({ error: 'Could not remove saved article.' });
        }
    });

    return router;
}

module.exports = createContentRouter;
