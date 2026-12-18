const express = require('express');
const Content = require('../models/content');
const User = require('../models/user');
const Purchase = require('../models/purchase');
const PaymentTransaction = require('../models/paymentTransaction');
const UserContentAccess = require('../models/userContentAccess');
const { isAuthenticated, checkAccountStatus, logAuditAction } = require('../middleware/auth');
const { validatePasswordStrength } = require('../middleware/security');
const { toPublicContentDTO } = require('../services/accessControl');

function createDashboardRouter() {
    const router = express.Router();

    // Personal Member Dashboard
    router.get('/dashboard', isAuthenticated, checkAccountStatus, async (req, res) => {
        try {
            const user = await User.findById(req.user._id);
            if (!user) {
                return res.redirect('/login');
            }

            // Strictly scoped to req.user._id (IDOR protection)
            const [accessRecords, purchases, memberContent] = await Promise.all([
                UserContentAccess.find({ user: user._id, status: 'active' }).populate('content'),
                Purchase.find({ user: user._id }).populate('content').sort({ purchasedAt: -1 }),
                user.emailVerified
                    ? Content.find({ published: true, accessLevel: 'registered' }).sort({ createdAt: -1 })
                    : Promise.resolve([])
            ]);

            const unlockedContent = (accessRecords || [])
                .filter(rec => rec.content)
                .map(rec => toPublicContentDTO(rec.content, { includeBody: false, unlocked: true }));

            const myPhotos = unlockedContent.filter(c => c.contentType === 'photo');
            const myVideos = unlockedContent.filter(c => c.contentType === 'video');
            const unlockedArticles = unlockedContent.filter(c => ['blog', 'story', 'update', 'journal'].includes(c.contentType));

            const savedIds = Array.isArray(user.savedArticles) ? user.savedArticles : [];
            let savedArticles = [];
            if (savedIds.length > 0) {
                const rawSaved = await Content.find({
                    _id: { $in: savedIds },
                    published: true,
                    accessLevel: { $ne: 'private' }
                });
                savedArticles = (rawSaved || []).map(item => toPublicContentDTO(item, { includeBody: false, unlocked: true, isSaved: true }));
            }

            const memberReadable = (memberContent || []).map(item =>
                toPublicContentDTO(item, { includeBody: false, unlocked: true })
            );

            const purchaseHistory = (purchases || []).map(p => ({
                _id: p._id,
                contentId: p.content ? p.content._id : null,
                contentTitle: p.content ? p.content.title : 'Content Item',
                contentType: p.content ? p.content.contentType : 'item',
                amount: p.amount,
                currency: p.currency,
                paymentProvider: p.paymentProvider,
                isDemo: Boolean(p.isDemo),
                transactionReference: p.transactionReference,
                paymentStatus: p.paymentStatus,
                purchasedAt: p.purchasedAt
            }));

            const safeUser = {
                _id: user._id,
                username: user.username,
                displayName: user.displayName || user.username,
                email: user.email,
                bio: user.bio || '',
                role: user.role,
                status: user.status,
                emailVerified: Boolean(user.emailVerified),
                membershipTier: user.membershipTier || 'registered',
                createdAt: user.createdAt,
                activeSessions: Array.isArray(user.activeSessions) ? user.activeSessions : []
            };

            return res.render('dashboard', {
                csrfToken: req.csrfToken(),
                profile: safeUser,
                myPhotos,
                myVideos,
                unlockedArticles,
                unlockedContent,
                savedArticles,
                memberReadable,
                purchaseHistory,
                currentSessionId: req.sessionID,
                verifyNotice: req.query.verifyNotice === '1',
                verifyRequired: req.query.verifyRequired === '1'
            });
        } catch (err) {
            console.error('Error loading personal dashboard:', err);
            return res.status(500).render('error', {
                error: 'Unable to load your personal dashboard.',
                csrfToken: req.csrfToken()
            });
        }
    });

    router.get('/account', isAuthenticated, (req, res) => res.redirect('/dashboard'));

    // Update Own Profile
    router.post('/api/account/profile', isAuthenticated, checkAccountStatus, async (req, res) => {
        try {
            const user = await User.findById(req.user._id);
            if (!user) return res.status(404).json({ error: 'Account not found.' });

            const displayName = String(req.body.displayName || '').trim().slice(0, 80);
            const bio = String(req.body.bio || '').trim().slice(0, 500);

            user.displayName = displayName || user.username;
            user.bio = bio;
            await user.save();

            await logAuditAction(req, 'ACCOUNT_PROFILE_UPDATED', user.username, null, { displayName: user.displayName }, 'SUCCESS');
            return res.json({ success: 'Profile updated successfully.', displayName: user.displayName, bio: user.bio });
        } catch (err) {
            console.error('Profile update error:', err);
            return res.status(500).json({ error: 'Error updating profile.' });
        }
    });

    // Change Own Password
    router.post('/api/account/change-password', isAuthenticated, checkAccountStatus, async (req, res) => {
        try {
            const { currentPassword, newPassword, confirmPassword } = req.body;
            if (!currentPassword || !newPassword) {
                return res.status(400).json({ error: 'Current and new password are required.' });
            }
            if (newPassword !== confirmPassword) {
                return res.status(400).json({ error: 'New passwords do not match.' });
            }
            const pwdCheck = validatePasswordStrength(newPassword);
            if (!pwdCheck.valid) {
                return res.status(400).json({ error: pwdCheck.message });
            }

            const user = await User.findById(req.user._id);
            if (!user) return res.status(404).json({ error: 'User not found.' });

            user.authenticate(currentPassword, async (err, authenticatedUser) => {
                if (err || !authenticatedUser) {
                    return res.status(401).json({ error: 'Current password is incorrect.' });
                }
                user.setPassword(newPassword, async (setErr) => {
                    if (setErr) return res.status(500).json({ error: 'Unable to update password.' });
                    await user.save();
                    await logAuditAction(req, 'ACCOUNT_PASSWORD_CHANGED', user.username, null, null, 'SUCCESS');
                    return res.json({ success: 'Password changed successfully.' });
                });
            });
        } catch (err) {
            console.error('Change password error:', err);
            return res.status(500).json({ error: 'Error changing password.' });
        }
    });

    // User's Own Purchase History JSON (strictly scoped to req.user._id)
    router.get('/api/account/purchases', isAuthenticated, checkAccountStatus, async (req, res) => {
        try {
            const purchases = await Purchase.find({ user: req.user._id }).populate('content').sort({ purchasedAt: -1 });
            res.json({
                purchases: (purchases || []).map(p => ({
                    _id: p._id,
                    contentId: p.content ? p.content._id : null,
                    contentTitle: p.content ? p.content.title : 'Content',
                    amount: p.amount,
                    currency: p.currency,
                    paymentProvider: p.paymentProvider,
                    isDemo: Boolean(p.isDemo),
                    transactionReference: p.transactionReference,
                    paymentStatus: p.paymentStatus,
                    purchasedAt: p.purchasedAt
                }))
            });
        } catch (err) {
            console.error('Account purchases error:', err);
            res.status(500).json({ error: 'Failed to load purchases.' });
        }
    });

    // User's Own Session Management
    router.delete('/api/account/sessions/:sessionId', isAuthenticated, checkAccountStatus, async (req, res) => {
        try {
            const user = await User.findById(req.user._id);
            if (user && Array.isArray(user.activeSessions)) {
                user.activeSessions = user.activeSessions.filter(s => s.sessionId !== req.params.sessionId);
                await user.save();
                await logAuditAction(req, 'USER_TERMINATE_SESSION', `Session:${req.params.sessionId}`, null, null, 'SUCCESS');
            }
            res.json({ success: 'Session terminated.' });
        } catch (err) {
            console.error('Terminate own session error:', err);
            res.status(500).json({ error: 'Error terminating session.' });
        }
    });

    router.delete('/api/account/sessions', isAuthenticated, checkAccountStatus, async (req, res) => {
        try {
            const user = await User.findById(req.user._id);
            if (user) {
                user.sessionVersion = (user.sessionVersion || 1) + 1;
                user.activeSessions = Array.isArray(user.activeSessions)
                    ? user.activeSessions.filter(s => s.sessionId === req.sessionID)
                    : [];
                await user.save();
                await logAuditAction(req, 'USER_TERMINATE_OTHER_SESSIONS', user.username, null, null, 'SUCCESS');
            }
            res.json({ success: 'All other sessions terminated.' });
        } catch (err) {
            console.error('Terminate other sessions error:', err);
            res.status(500).json({ error: 'Error terminating other sessions.' });
        }
    });

    return router;
}

module.exports = createDashboardRouter;
