const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Content = require('../models/content');
const Category = require('../models/category');
const Purchase = require('../models/purchase');
const PaymentTransaction = require('../models/paymentTransaction');
const UserContentAccess = require('../models/userContentAccess');
const User = require('../models/user');
const { PERMISSIONS } = require('../config/permissions');
const { authorize, logAuditAction } = require('../middleware/auth');
const { sanitizeRichContent, toPublicContentDTO } = require('../services/accessControl');
const {
    MAX_VIDEO_BYTES,
    validateUploadedMedia,
    savePrivateOriginalAsync,
    savePreviewFileAsync,
    readPrivateFileAsync,
    fileExistsAsync,
    deletePrivateFileAsync
} = require('../services/storageService');
const { generateBlurredPreviewPng } = require('../services/thumbnailService');

const mediaUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_VIDEO_BYTES }
});

function slugify(str) {
    return String(str || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
}

function createAdminContentRouter() {
    const router = express.Router();

    // List all content items for admin (includes private/unpublished, never leaks filesystem paths)
    router.get('/api/admin/content', authorize(PERMISSIONS.CONTENT_VIEW), async (req, res) => {
        try {
            const filter = {};
            if (req.query.type && req.query.type !== 'ALL') filter.contentType = String(req.query.type);
            if (req.query.accessLevel && req.query.accessLevel !== 'ALL') filter.accessLevel = String(req.query.accessLevel);
            if (req.query.published === 'true') filter.published = true;
            if (req.query.published === 'false') filter.published = false;

            const items = await Content.find(filter).sort({ createdAt: -1 });
            res.json({
                items: (items || []).map(item => toPublicContentDTO(item, { includeBody: true, unlocked: true }))
            });
        } catch (err) {
            console.error('Admin content list error:', err);
            res.status(500).json({ error: 'Error loading content items.' });
        }
    });

    // Create new content item (supports optional photo/video upload + custom preview upload)
    router.post(
        '/api/admin/content',
        authorize(PERMISSIONS.CONTENT_EDIT),
        mediaUpload.fields([{ name: 'mediaFile', maxCount: 1 }, { name: 'previewFile', maxCount: 1 }]),
        async (req, res) => {
            try {
                const {
                    title,
                    description,
                    body,
                    contentType = 'blog',
                    category = 'General',
                    accessLevel = 'private',
                    price = 0,
                    published = false,
                    tags = '',
                    durationSeconds = 0
                } = req.body;

                const cleanTitle = String(title || '').trim();
                const cleanDesc = String(description || '').trim();
                if (!cleanTitle || !cleanDesc) {
                    return res.status(400).json({ error: 'Title and description are required.' });
                }

                const validTypes = ['photo', 'video', 'blog', 'story', 'journal', 'update'];
                const validLevels = ['public', 'registered', 'premium', 'private'];
                if (!validTypes.includes(contentType)) {
                    return res.status(400).json({ error: 'Invalid contentType.' });
                }
                if (!validLevels.includes(accessLevel)) {
                    return res.status(400).json({ error: 'Invalid accessLevel.' });
                }

                const numPrice = Math.max(0, Number(price) || 0);
                if (accessLevel === 'premium' && numPrice <= 0) {
                    return res.status(400).json({ error: 'Premium content must have a price greater than ₹0.' });
                }

                const mediaFile = req.files && req.files.mediaFile ? req.files.mediaFile[0] : null;
                const previewFile = req.files && req.files.previewFile ? req.files.previewFile[0] : null;

                let privateStorageKey = '';
                let mediaMimeType = '';
                let mediaSizeBytes = 0;
                let previewStorageKey = '';
                let mediaBuf = null;
                let mediaVal = null;
                let previewVal = null;

                if (mediaFile) {
                    const expectedKind = contentType === 'video' ? 'video' : (contentType === 'photo' ? 'photo' : 'any');
                    mediaVal = validateUploadedMedia(mediaFile, expectedKind);
                    if (!mediaVal.valid) {
                        return res.status(400).json({ error: mediaVal.error });
                    }
                    mediaBuf = mediaFile.buffer;
                }

                if (previewFile) {
                    previewVal = validateUploadedMedia(previewFile, 'photo');
                    if (!previewVal.valid) {
                        return res.status(400).json({ error: `Preview image error: ${previewVal.error}` });
                    }
                }

                if (mediaFile && mediaVal) {
                    const saved = await savePrivateOriginalAsync(mediaFile.buffer, mediaVal.ext, mediaVal.mimeType);
                    privateStorageKey = saved.storageKey;
                    mediaMimeType = mediaVal.mimeType;
                    mediaSizeBytes = saved.sizeBytes;
                }

                if (previewFile && previewVal) {
                    const savedPrev = await savePreviewFileAsync(previewFile.buffer, previewVal.ext, previewVal.mimeType);
                    previewStorageKey = savedPrev.previewKey;
                } else {
                    const generatedPreview = generateBlurredPreviewPng(mediaBuf, cleanTitle);
                    const savedPrev = await savePreviewFileAsync(generatedPreview, '.png', 'image/png');
                    previewStorageKey = savedPrev.previewKey;
                }

                const baseSlug = slugify(cleanTitle) || 'item';
                const uniqueSlug = `${baseSlug}-${Date.now().toString(36)}`;
                const parsedTags = Array.isArray(tags)
                    ? tags.map(t => String(t).trim()).filter(Boolean)
                    : String(tags || '').split(',').map(t => t.trim()).filter(Boolean);

                const isPublished = published === true || published === 'true' || published === 'on';

                const doc = new Content({
                    title: cleanTitle,
                    slug: uniqueSlug,
                    description: cleanDesc,
                    body: sanitizeRichContent(body || ''),
                    contentType,
                    category: String(category || 'General').trim(),
                    accessLevel,
                    price: accessLevel === 'premium' ? numPrice : 0,
                    currency: 'INR',
                    previewStorageKey,
                    privateStorageKey,
                    mediaMimeType,
                    mediaSizeBytes,
                    durationSeconds: Number(durationSeconds) || 0,
                    published: isPublished,
                    owner: req.user._id,
                    tags: parsedTags
                });
                await doc.save();

                await logAuditAction(req, 'ADMIN_CONTENT_CREATED', `Content:${doc.title}`, null, {
                    id: doc._id,
                    contentType: doc.contentType,
                    accessLevel: doc.accessLevel,
                    price: doc.price,
                    published: doc.published
                }, 'SUCCESS');

                return res.status(201).json({
                    success: 'Content item created successfully.',
                    item: toPublicContentDTO(doc, { includeBody: true, unlocked: true })
                });
            } catch (err) {
                console.error('Admin create content error:', err);
                return res.status(500).json({ error: 'Error creating content item.' });
            }
        }
    );

    // Update existing content item
    router.put(
        '/api/admin/content/:id',
        authorize(PERMISSIONS.CONTENT_EDIT),
        mediaUpload.fields([{ name: 'mediaFile', maxCount: 1 }, { name: 'previewFile', maxCount: 1 }]),
        async (req, res) => {
            try {
                if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                    return res.status(400).json({ error: 'Invalid content ID.' });
                }
                const doc = await Content.findById(req.params.id);
                if (!doc) return res.status(404).json({ error: 'Content item not found.' });

                const oldState = {
                    title: doc.title,
                    accessLevel: doc.accessLevel,
                    price: doc.price,
                    published: doc.published,
                    category: doc.category
                };

                const { title, description, body, contentType, category, accessLevel, price, published, tags, durationSeconds } = req.body;
                if (title !== undefined) doc.title = String(title).trim() || doc.title;
                if (description !== undefined) doc.description = String(description).trim() || doc.description;
                if (body !== undefined) doc.body = sanitizeRichContent(body);
                if (contentType && ['photo', 'video', 'blog', 'story', 'journal', 'update'].includes(contentType)) {
                    doc.contentType = contentType;
                }
                if (category !== undefined) doc.category = String(category).trim() || 'General';
                if (accessLevel && ['public', 'registered', 'premium', 'private'].includes(accessLevel)) {
                    doc.accessLevel = accessLevel;
                }
                if (price !== undefined) {
                    doc.price = doc.accessLevel === 'premium' ? Math.max(0, Number(price) || 0) : 0;
                }
                if (doc.accessLevel === 'premium' && doc.price <= 0) {
                    return res.status(400).json({ error: 'Premium content must have a price greater than ₹0.' });
                }
                if (published !== undefined) {
                    doc.published = published === true || published === 'true' || published === 'on';
                }
                if (durationSeconds !== undefined) {
                    doc.durationSeconds = Math.max(0, Number(durationSeconds) || 0);
                }
                if (tags !== undefined) {
                    doc.tags = Array.isArray(tags)
                        ? tags.map(t => String(t).trim()).filter(Boolean)
                        : String(tags || '').split(',').map(t => t.trim()).filter(Boolean);
                }

                const mediaFile = req.files && req.files.mediaFile ? req.files.mediaFile[0] : null;
                const previewFile = req.files && req.files.previewFile ? req.files.previewFile[0] : null;

                let mediaVal = null;
                let previewVal = null;

                if (mediaFile) {
                    const expectedKind = doc.contentType === 'video' ? 'video' : (doc.contentType === 'photo' ? 'photo' : 'any');
                    mediaVal = validateUploadedMedia(mediaFile, expectedKind);
                    if (!mediaVal.valid) {
                        return res.status(400).json({ error: mediaVal.error });
                    }
                }

                if (previewFile) {
                    previewVal = validateUploadedMedia(previewFile, 'photo');
                    if (!previewVal.valid) {
                        return res.status(400).json({ error: `Preview image error: ${previewVal.error}` });
                    }
                }

                const oldKey = doc.privateStorageKey;
                const oldPrev = doc.previewStorageKey;
                let newOriginalKey = '';
                let newPreviewKey = '';

                try {
                    if (mediaFile && mediaVal) {
                        const saved = await savePrivateOriginalAsync(mediaFile.buffer, mediaVal.ext, mediaVal.mimeType);
                        newOriginalKey = saved.storageKey;
                        doc.privateStorageKey = saved.storageKey;
                        doc.mediaMimeType = mediaVal.mimeType;
                        doc.mediaSizeBytes = saved.sizeBytes;
                    }

                    if (previewFile && previewVal) {
                        const savedPrev = await savePreviewFileAsync(previewFile.buffer, previewVal.ext, previewVal.mimeType);
                        newPreviewKey = savedPrev.previewKey;
                        doc.previewStorageKey = savedPrev.previewKey;
                    } else if (mediaFile) {
                        const generatedPreview = generateBlurredPreviewPng(mediaFile.buffer, doc.title);
                        const savedPrev = await savePreviewFileAsync(generatedPreview, '.png', 'image/png');
                        newPreviewKey = savedPrev.previewKey;
                        doc.previewStorageKey = savedPrev.previewKey;
                    }

                    await doc.save();
                } catch (saveErr) {
                    if (newOriginalKey) await deletePrivateFileAsync('originals', newOriginalKey);
                    if (newPreviewKey) await deletePrivateFileAsync('previews', newPreviewKey);
                    throw saveErr;
                }

                if (newOriginalKey && oldKey && oldKey !== newOriginalKey) {
                    await deletePrivateFileAsync('originals', oldKey);
                }
                if (newPreviewKey && oldPrev && oldPrev !== newPreviewKey) {
                    await deletePrivateFileAsync('previews', oldPrev);
                }

                await logAuditAction(req, 'ADMIN_CONTENT_UPDATED', `Content:${doc.title}`, oldState, {
                    title: doc.title,
                    accessLevel: doc.accessLevel,
                    price: doc.price,
                    published: doc.published,
                    category: doc.category
                }, 'SUCCESS');

                return res.json({
                    success: 'Content updated successfully.',
                    item: toPublicContentDTO(doc, { includeBody: true, unlocked: true })
                });
            } catch (err) {
                console.error('Admin update content error:', err);
                return res.status(500).json({ error: 'Error updating content item.' });
            }
        }
    );

    // Publish / Unpublish toggle
    router.patch('/api/admin/content/:id/publish', authorize(PERMISSIONS.CONTENT_PUBLISH), async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({ error: 'Invalid content ID.' });
            }
            const doc = await Content.findById(req.params.id);
            if (!doc) return res.status(404).json({ error: 'Content item not found.' });

            const oldPub = doc.published;
            doc.published = typeof req.body.published === 'boolean' ? req.body.published : !doc.published;
            await doc.save();

            await logAuditAction(req, 'ADMIN_CONTENT_PUBLISH_TOGGLED', `Content:${doc.title}`, { published: oldPub }, { published: doc.published }, 'SUCCESS');
            res.json({ success: `Content ${doc.published ? 'published' : 'unpublished'}.`, published: doc.published });
        } catch (err) {
            console.error('Publish toggle error:', err);
            res.status(500).json({ error: 'Error toggling publish status.' });
        }
    });

    // Generate / Regenerate Blurred Preview Thumbnail
    router.post('/api/admin/content/:id/generate-preview', authorize(PERMISSIONS.CONTENT_EDIT), async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({ error: 'Invalid content ID.' });
            }
            const doc = await Content.findById(req.params.id);
            if (!doc) return res.status(404).json({ error: 'Content item not found.' });

            let sourceBuf = null;
            if (doc.privateStorageKey && await fileExistsAsync('originals', doc.privateStorageKey)) {
                sourceBuf = await readPrivateFileAsync('originals', doc.privateStorageKey);
            }

            const previewPng = generateBlurredPreviewPng(sourceBuf, `${doc.title}_${Date.now()}`);
            const oldPrev = doc.previewStorageKey;
            const { previewKey } = await savePreviewFileAsync(previewPng, '.png', 'image/png');
            doc.previewStorageKey = previewKey;
            await doc.save();
            if (oldPrev) await deletePrivateFileAsync('previews', oldPrev);

            await logAuditAction(req, 'ADMIN_PREVIEW_GENERATED', `Content:${doc.title}`, null, { contentId: doc._id }, 'SUCCESS');
            return res.json({
                success: 'Blurred preview thumbnail generated.',
                previewUrl: `/media/preview/${doc._id}?v=${Date.now()}`
            });
        } catch (err) {
            console.error('Generate preview error:', err);
            res.status(500).json({ error: 'Error generating preview thumbnail.' });
        }
    });

    // Delete Content Item
    router.delete('/api/admin/content/:id', authorize(PERMISSIONS.CONTENT_DELETE), async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({ error: 'Invalid content ID.' });
            }
            const doc = await Content.findById(req.params.id);
            if (!doc) return res.status(404).json({ error: 'Content item not found.' });

            if (doc.privateStorageKey) await deletePrivateFileAsync('originals', doc.privateStorageKey);
            if (doc.previewStorageKey) await deletePrivateFileAsync('previews', doc.previewStorageKey);

            await Content.findByIdAndDelete(doc._id);
            await UserContentAccess.deleteMany({ content: doc._id });

            await logAuditAction(req, 'ADMIN_CONTENT_DELETED', `Content:${doc.title}`, { id: doc._id }, null, 'SUCCESS');
            res.json({ success: 'Content item deleted.' });
        } catch (err) {
            console.error('Delete content error:', err);
            res.status(500).json({ error: 'Error deleting content item.' });
        }
    });

    // Manage Content Categories
    router.get('/api/admin/categories', authorize(PERMISSIONS.CONTENT_VIEW), async (req, res) => {
        try {
            const categories = await Category.find({}).sort({ name: 1 });
            res.json({ categories: categories || [] });
        } catch (err) {
            console.error('Categories list error:', err);
            res.status(500).json({ error: 'Error loading categories.' });
        }
    });

    router.post('/api/admin/categories', authorize(PERMISSIONS.CONTENT_EDIT), async (req, res) => {
        try {
            const name = String(req.body.name || '').trim();
            const description = String(req.body.description || '').trim();
            if (!name) return res.status(400).json({ error: 'Category name is required.' });

            const slug = slugify(name);
            const existing = await Category.findOne({ slug });
            if (existing) return res.status(409).json({ error: 'Category already exists.' });

            const cat = new Category({ name, slug, description });
            await cat.save();
            await logAuditAction(req, 'ADMIN_CATEGORY_CREATED', `Category:${name}`, null, { slug }, 'SUCCESS');
            res.status(201).json({ success: 'Category created.', category: cat });
        } catch (err) {
            console.error('Category create error:', err);
            res.status(500).json({ error: 'Error creating category.' });
        }
    });

    router.delete('/api/admin/categories/:id', authorize(PERMISSIONS.CONTENT_DELETE), async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({ error: 'Invalid category ID.' });
            }
            const cat = await Category.findByIdAndDelete(req.params.id);
            if (!cat) return res.status(404).json({ error: 'Category not found.' });
            await logAuditAction(req, 'ADMIN_CATEGORY_DELETED', `Category:${cat.name}`, null, null, 'SUCCESS');
            res.json({ success: 'Category deleted.' });
        } catch (err) {
            console.error('Category delete error:', err);
            res.status(500).json({ error: 'Error deleting category.' });
        }
    });

    // View Purchases & Transactions (Demo clearly separated from Real)
    router.get('/api/admin/purchases', authorize(PERMISSIONS.PURCHASES_VIEW), async (req, res) => {
        try {
            const [purchases, transactions] = await Promise.all([
                Purchase.find({}).populate('user').populate('content').sort({ purchasedAt: -1 }),
                PaymentTransaction.find({}).populate('user').populate('content').sort({ createdAt: -1 })
            ]);

            const succeededDemo = (purchases || []).filter(p => p.isDemo && p.paymentStatus === 'succeeded');
            const succeededReal = (purchases || []).filter(p => !p.isDemo && p.paymentStatus === 'succeeded');
            const failedTxns = (transactions || []).filter(t => t.status === 'failed');

            const summary = {
                demoCount: succeededDemo.length,
                demoSimulatedTotalINR: succeededDemo.reduce((acc, p) => acc + Number(p.amount || 0), 0),
                realCount: succeededReal.length,
                realTotalINR: succeededReal.reduce((acc, p) => acc + Number(p.amount || 0), 0),
                failedCount: failedTxns.length
            };

            const safePurchases = (purchases || []).map(p => ({
                _id: p._id,
                username: p.user ? p.user.username : 'Unknown',
                email: p.user ? p.user.email : '',
                contentTitle: p.content ? p.content.title : 'Deleted Content',
                amount: p.amount,
                currency: p.currency,
                paymentProvider: p.paymentProvider,
                isDemo: Boolean(p.isDemo),
                transactionReference: p.transactionReference,
                paymentStatus: p.paymentStatus,
                purchasedAt: p.purchasedAt
            }));

            const safeTransactions = (transactions || []).map(t => ({
                _id: t._id,
                username: t.user ? t.user.username : 'Unknown',
                contentTitle: t.content ? t.content.title : (t.metadata?.contentTitle || 'Content'),
                amount: t.amount,
                currency: t.currency,
                paymentProvider: t.paymentProvider,
                isDemo: Boolean(t.isDemo),
                transactionReference: t.transactionReference,
                status: t.status,
                failureReason: t.failureReason || '',
                createdAt: t.createdAt
            }));

            res.json({ summary, purchases: safePurchases, transactions: safeTransactions });
        } catch (err) {
            console.error('Admin purchases list error:', err);
            res.status(500).json({ error: 'Error loading purchase records.' });
        }
    });

    // Update User Membership Tier explicitly
    router.patch('/api/admin/users/:id/membership', authorize(PERMISSIONS.USERS_EDIT), async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({ error: 'Invalid user ID.' });
            }
            const { membershipTier, emailVerified } = req.body;
            const user = await User.findById(req.params.id);
            if (!user) return res.status(404).json({ error: 'User not found.' });

            const oldVal = { membershipTier: user.membershipTier, emailVerified: user.emailVerified };
            if (membershipTier && ['free', 'registered', 'premium'].includes(membershipTier)) {
                user.membershipTier = membershipTier;
            }
            if (typeof emailVerified === 'boolean') {
                user.emailVerified = emailVerified;
            }
            await user.save();

            await logAuditAction(req, 'ADMIN_USER_MEMBERSHIP_UPDATED', `User:${user.username}`, oldVal, {
                membershipTier: user.membershipTier,
                emailVerified: user.emailVerified
            }, 'SUCCESS');

            res.json({ success: `Updated membership for ${user.username}.`, membershipTier: user.membershipTier });
        } catch (err) {
            console.error('Membership update error:', err);
            res.status(500).json({ error: 'Error updating user membership.' });
        }
    });

    return router;
}

module.exports = createAdminContentRouter;
