const express = require('express');
const crypto = require('crypto');
const passport = require('passport');
const rateLimit = require('express-rate-limit');
const User = require('../models/user');
const { ROLES } = require('../config/permissions');
const { isAuthenticated, logAuditAction } = require('../middleware/auth');
const { validatePasswordStrength, isSafeRedirectUrl } = require('../middleware/security');
const emailService = require('../services/emailService');

function hashToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function getBaseUrl(req) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host') || 'localhost:3000';
    return process.env.APP_BASE_URL || `${proto}://${host}`;
}

function createAuthRouter({ getPortfolioData, loginLimiter }) {
    const router = express.Router();

    const authLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 30,
        standardHeaders: true,
        legacyHeaders: false,
        message: 'Too many authentication requests, please try again later.'
    });

    // Public Registration (Create Account)
    const renderSignup = (req, res) => {
        if (req.isAuthenticated()) {
            return res.redirect('/home');
        }
        const returnTo = isSafeRedirectUrl(req.query.returnTo) ? req.query.returnTo : '';
        res.render('signup', {
            csrfToken: req.csrfToken(),
            error: null,
            success: null,
            returnTo,
            formData: {}
        });
    };

    const handleSignup = async (req, res) => {
        try {
            const { username, email, displayName, password, confirmPassword, returnTo } = req.body;
            const cleanUsername = String(username || '').trim();
            const cleanEmail = String(email || '').trim().toLowerCase();
            const cleanDisplay = String(displayName || cleanUsername).trim().slice(0, 80);
            const safeReturnTo = isSafeRedirectUrl(returnTo) ? returnTo : '';

            const renderErr = (msg, status = 400) => res.status(status).render('signup', {
                csrfToken: req.csrfToken(),
                error: msg,
                success: null,
                returnTo: safeReturnTo,
                formData: { username: cleanUsername, email: cleanEmail, displayName: cleanDisplay }
            });

            if (!cleanUsername || !cleanEmail || !password) {
                return renderErr('Username, email address, and password are required.');
            }
            if (!/^[a-zA-Z0-9_]{3,30}$/.test(cleanUsername)) {
                return renderErr('Username must be 3-30 characters and contain only letters, numbers, or underscores.');
            }
            const emailRegex = /^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,})+$/;
            if (!emailRegex.test(cleanEmail)) {
                return renderErr('Please enter a valid email address.');
            }
            if (password !== confirmPassword) {
                return renderErr('Passwords do not match.');
            }
            const pwdCheck = validatePasswordStrength(password);
            if (!pwdCheck.valid) {
                return renderErr(pwdCheck.message);
            }

            const existing = await User.findOne({
                $or: [
                    { username: new RegExp(`^${cleanUsername}$`, 'i') },
                    { email: cleanEmail }
                ]
            });
            if (existing) {
                return renderErr('An account with that username or email already exists.', 409);
            }

            const rawVerifyToken = crypto.randomBytes(24).toString('hex');
            const newUser = new User({
                username: cleanUsername,
                email: cleanEmail,
                displayName: cleanDisplay,
                isAdmin: false,
                role: ROLES.USER,
                status: 'Active',
                emailVerified: false,
                emailVerificationToken: hashToken(rawVerifyToken),
                emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000),
                membershipTier: 'registered',
                permissions: []
            });

            User.register(newUser, password, async (err, registeredUser) => {
                if (err) {
                    return renderErr(err.message || 'Unable to create account.');
                }

                const verificationUrl = `${getBaseUrl(req)}/verify-email/${rawVerifyToken}`;
                await emailService.sendVerificationEmail({
                    to: cleanEmail,
                    name: cleanDisplay || cleanUsername,
                    verificationUrl
                });

                await logAuditAction(req, 'USER_REGISTERED', cleanUsername, null, { email: cleanEmail, role: ROLES.USER }, 'SUCCESS');

                req.logIn(registeredUser, (loginErr) => {
                    if (loginErr) {
                        return res.render('signup', {
                            csrfToken: req.csrfToken(),
                            error: null,
                            success: 'Account created! Please check your email to verify your address before signing in.',
                            returnTo: safeReturnTo,
                            formData: {}
                        });
                    }
                    req.session.save(() => {
                        return res.redirect(safeReturnTo ? `/dashboard?verifyNotice=1&returnTo=${encodeURIComponent(safeReturnTo)}` : '/dashboard?verifyNotice=1');
                    });
                });
            });
        } catch (err) {
            console.error('Signup error:', err);
            res.status(500).render('signup', {
                csrfToken: req.csrfToken(),
                error: 'An unexpected error occurred during registration.',
                success: null,
                returnTo: '',
                formData: {}
            });
        }
    };

    router.get('/signup', renderSignup);
    router.post('/signup', authLimiter, handleSignup);
    router.get('/register', renderSignup);
    router.post('/register', authLimiter, handleSignup);

    // Email Verification
    router.get('/verify-email/:token', async (req, res) => {
        try {
            const rawToken = String(req.params.token || '').trim();
            if (!rawToken) {
                return res.status(400).render('verify-email', {
                    csrfToken: req.csrfToken(),
                    success: false,
                    message: 'Missing verification token.'
                });
            }

            const hashed = hashToken(rawToken);
            const user = await User.findOne({
                emailVerificationToken: hashed,
                emailVerificationExpires: { $gt: Date.now() }
            });

            if (!user) {
                return res.status(400).render('verify-email', {
                    csrfToken: req.csrfToken(),
                    success: false,
                    message: 'This verification link is invalid or has expired.'
                });
            }

            user.emailVerified = true;
            user.emailVerificationToken = undefined;
            user.emailVerificationExpires = undefined;
            await user.save();

            await logAuditAction(req, 'EMAIL_VERIFIED', user.username, null, { email: user.email }, 'SUCCESS');

            return res.render('verify-email', {
                csrfToken: req.csrfToken(),
                success: true,
                message: 'Your email address has been verified! You now have access to registered-member content and checkout.'
            });
        } catch (err) {
            console.error('Email verification error:', err);
            res.status(500).render('verify-email', {
                csrfToken: req.csrfToken(),
                success: false,
                message: 'An error occurred while verifying your email.'
            });
        }
    });

    router.post('/resend-verification', authLimiter, isAuthenticated, async (req, res) => {
        try {
            const user = await User.findById(req.user._id);
            if (!user) return res.status(404).json({ error: 'Account not found.' });
            if (user.emailVerified) {
                return res.json({ message: 'Your email is already verified.' });
            }

            const rawVerifyToken = crypto.randomBytes(24).toString('hex');
            user.emailVerificationToken = hashToken(rawVerifyToken);
            user.emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
            await user.save();

            const verificationUrl = `${getBaseUrl(req)}/verify-email/${rawVerifyToken}`;
            await emailService.sendVerificationEmail({
                to: user.email,
                name: user.displayName || user.username,
                verificationUrl
            });

            await logAuditAction(req, 'VERIFICATION_EMAIL_RESENT', user.username, null, { email: user.email }, 'SUCCESS');
            return res.json({ message: 'Verification email dispatched. Please check your inbox.' });
        } catch (err) {
            console.error('Resend verification error:', err);
            return res.status(500).json({ error: 'Unable to resend verification email.' });
        }
    });

    // Login
    router.get('/login', async (req, res) => {
        const returnTo = isSafeRedirectUrl(req.query.returnTo) ? req.query.returnTo : '';
        if (req.isAuthenticated()) {
            return res.redirect(returnTo || '/home');
        }
        res.render('login', {
            error: null,
            verified: req.query.verified === '1',
            returnTo,
            csrfToken: req.csrfToken()
        });
    });

    router.post('/login', loginLimiter, (req, res, next) => {
        const rawReturnTo = req.body.returnTo || req.query.returnTo;
        const safeReturnTo = isSafeRedirectUrl(rawReturnTo) ? rawReturnTo : '';

        passport.authenticate('local', async (err, user, info) => {
            if (err) return next(err);
            if (!user) {
                return res.status(401).render('login', {
                    error: (info && info.message) || 'Invalid username or password',
                    verified: false,
                    returnTo: safeReturnTo,
                    csrfToken: req.csrfToken()
                });
            }
            req.logIn(user, (loginErr) => {
                if (loginErr) return next(loginErr);
                req.session.save((saveErr) => {
                    if (saveErr) return next(saveErr);
                    return res.redirect(safeReturnTo || '/home');
                });
            });
        })(req, res, next);
    });

    // Password Reset
    router.post('/forgot-password', authLimiter, async (req, res) => {
        try {
            const { email } = req.body;
            if (!email) {
                return res.status(200).json({ error: 'Please provide a valid email address.' });
            }
            const user = await User.findOne({ email: String(email).trim().toLowerCase() });
            if (!user) {
                return res.status(200).json({ error: 'No account associated with that email address exists.' });
            }

            const token = crypto.randomBytes(20).toString('hex');
            user.resetPasswordToken = token;
            user.resetPasswordExpires = Date.now() + 3600000; // 1 hour
            await user.save();

            const resetUrl = `${getBaseUrl(req)}/reset-password/${token}`;
            await emailService.sendPasswordResetEmail({
                to: user.email,
                name: user.displayName || user.username,
                resetUrl
            });

            return res.status(200).json({
                message: 'An email has been dispatched with reset instructions.'
            });
        } catch (err) {
            console.error('Error in /forgot-password:', err);
            return res.status(500).json({ error: 'An unexpected error occurred while processing password reset.' });
        }
    });

    router.get('/reset-password/:token', async (req, res) => {
        try {
            const user = await User.findOne({
                resetPasswordToken: req.params.token,
                resetPasswordExpires: { $gt: Date.now() }
            });
            if (!user) {
                return res.render('reset-password', {
                    error: 'Password reset token is invalid or has expired.',
                    token: req.params.token,
                    csrfToken: req.csrfToken()
                });
            }
            res.render('reset-password', {
                error: null,
                token: req.params.token,
                csrfToken: req.csrfToken()
            });
        } catch (err) {
            console.error('Error in GET /reset-password:', err);
            res.render('reset-password', {
                error: 'An error occurred while validating reset token.',
                token: req.params.token,
                csrfToken: req.csrfToken()
            });
        }
    });

    router.post('/reset-password/:token', authLimiter, async (req, res) => {
        try {
            const user = await User.findOne({
                resetPasswordToken: req.params.token,
                resetPasswordExpires: { $gt: Date.now() }
            });
            if (!user) {
                return res.render('reset-password', {
                    error: 'Password reset token is invalid or has expired.',
                    token: req.params.token,
                    csrfToken: req.csrfToken()
                });
            }
            if (!req.body.password || req.body.password !== req.body.confirmPassword) {
                return res.render('reset-password', {
                    error: 'Passwords do not match.',
                    token: req.params.token,
                    csrfToken: req.csrfToken()
                });
            }

            const passwordCheck = validatePasswordStrength(req.body.password);
            if (!passwordCheck.valid) {
                return res.render('reset-password', {
                    error: passwordCheck.message,
                    token: req.params.token,
                    csrfToken: req.csrfToken()
                });
            }

            user.setPassword(req.body.password, async (err) => {
                if (err) {
                    return res.render('reset-password', {
                        error: 'Failed to set new password: ' + err.message,
                        token: req.params.token,
                        csrfToken: req.csrfToken()
                    });
                }
                user.resetPasswordToken = undefined;
                user.resetPasswordExpires = undefined;
                user.failedLoginAttempts = 0;
                user.accountLocked = false;
                await user.save();
                await logAuditAction(req, 'PASSWORD_RESET_COMPLETED', user.username, null, null, 'SUCCESS');
                res.redirect('/login');
            });
        } catch (err) {
            console.error('Error in POST /reset-password:', err);
            res.render('reset-password', {
                error: 'An error occurred while resetting password.',
                token: req.params.token,
                csrfToken: req.csrfToken()
            });
        }
    });

    const handleLogout = async (req, res, next) => {
        try {
            if (req.user) {
                await logAuditAction(req, 'LOGOUT', req.user.username, null, null, 'SUCCESS');
                if (req.user._id && req.sessionID) {
                    const userDoc = await User.findById(req.user._id);
                    if (userDoc && Array.isArray(userDoc.activeSessions)) {
                        userDoc.activeSessions = userDoc.activeSessions.filter(s => s.sessionId !== req.sessionID);
                        await userDoc.save();
                    }
                }
            }
        } catch {
            // Continue logout even if session list cleanup fails
        }
        req.logout(err => {
            if (err) return next(err);
            req.session.destroy(destroyErr => {
                if (destroyErr) return res.status(500).send('Error logging out');
                res.clearCookie('connect.sid');
                res.redirect('/');
            });
        });
    };

    router.get('/logout', handleLogout);
    router.post('/logout', handleLogout);

    return router;
}

module.exports = createAuthRouter;
