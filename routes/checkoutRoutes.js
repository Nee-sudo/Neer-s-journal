const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const Content = require('../models/content');
const { isAuthenticated, requireVerifiedEmail, logAuditAction } = require('../middleware/auth');
const { toPublicContentDTO } = require('../services/accessControl');
const paymentService = require('../services/paymentService');
const emailService = require('../services/emailService');

function createCheckoutRouter() {
    const router = express.Router();

    const checkoutLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 25,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many checkout requests, please wait a few minutes.' }
    });

    // Checkout Summary Page
    router.get('/checkout/:contentId', isAuthenticated, requireVerifiedEmail, async (req, res) => {
        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.contentId)) {
                return res.status(404).render('error', { error: 'Content item not found.', csrfToken: req.csrfToken() });
            }

            const content = await Content.findById(req.params.contentId);
            if (!content || !content.published || content.accessLevel !== 'premium') {
                return res.status(404).render('error', { error: 'This item is not available for purchase.', csrfToken: req.csrfToken() });
            }

            const alreadyUnlocked = await paymentService.hasExistingAccess(req.user._id, content._id);
            if (alreadyUnlocked) {
                return res.redirect(`/content/${content._id}`);
            }

            const dto = toPublicContentDTO(content, { includeBody: false, unlocked: false });
            const razorpayCfg = paymentService.getRazorpayConfig();
            const idempotencyKey = `chk_${req.user._id}_${content._id}_${crypto.randomBytes(6).toString('hex')}`;

            return res.render('checkout', {
                csrfToken: req.csrfToken(),
                item: dto,
                idempotencyKey,
                demoModeEnabled: paymentService.isDemoModeEnabled(),
                razorpayConfigured: razorpayCfg.configured
            });
        } catch (err) {
            console.error('Checkout page error:', err);
            return res.status(500).render('error', { error: 'Error loading checkout summary.', csrfToken: req.csrfToken() });
        }
    });

    // Step 1: Create Server-Side Order / PaymentTransaction
    router.post('/api/checkout/initiate', isAuthenticated, requireVerifiedEmail, checkoutLimiter, async (req, res) => {
        try {
            const { contentId, provider = 'demo', idempotencyKey } = req.body;
            if (!mongoose.Types.ObjectId.isValid(contentId)) {
                return res.status(400).json({ error: 'Invalid content ID.' });
            }

            const result = await paymentService.initiateCheckout({
                user: req.user,
                contentId,
                providerName: provider === 'razorpay' ? 'razorpay' : 'demo',
                idempotencyKey
            });

            await logAuditAction(
                req,
                result.transaction.isDemo ? 'DEMO_CHECKOUT_INITIATED' : 'LIVE_CHECKOUT_INITIATED',
                `Content:${contentId}`,
                null,
                { transactionReference: result.transaction.transactionReference, amount: result.transaction.amount, deduplicated: result.deduplicated },
                'SUCCESS'
            );

            return res.status(200).json({
                transactionId: result.transaction._id,
                transactionReference: result.transaction.transactionReference,
                isDemo: result.transaction.isDemo,
                deduplicated: result.deduplicated,
                order: result.clientPayload
            });
        } catch (err) {
            const status = err.statusCode || 500;
            return res.status(status).json({ error: err.message || 'Unable to initiate checkout.' });
        }
    });

    // Step 2A: Complete & Verify Demo Payment (Simulates Success or Failure)
    router.post('/api/checkout/demo/complete', isAuthenticated, requireVerifiedEmail, checkoutLimiter, async (req, res) => {
        try {
            const { transactionId, outcome = 'success', failureReason = '' } = req.body;
            if (!mongoose.Types.ObjectId.isValid(transactionId)) {
                return res.status(400).json({ error: 'Invalid transaction ID.' });
            }

            const result = await paymentService.verifyAndFinalizePayment({
                user: req.user,
                transactionId,
                outcome: outcome === 'failure' ? 'failure' : 'success',
                failureReason: String(failureReason || '').slice(0, 200)
            });

            if (result.transaction.status === 'failed') {
                await logAuditAction(
                    req,
                    'DEMO_PAYMENT_FAILED',
                    `Txn:${result.transaction.transactionReference}`,
                    null,
                    { reason: result.transaction.failureReason },
                    'FAILURE'
                );
                return res.status(402).json({
                    status: 'failed',
                    isDemo: true,
                    transactionReference: result.transaction.transactionReference,
                    error: result.transaction.failureReason || 'Simulated demo payment failed.'
                });
            }

            await logAuditAction(
                req,
                'DEMO_PAYMENT_SUCCEEDED',
                `Txn:${result.transaction.transactionReference}`,
                null,
                { contentId: result.transaction.content, amount: result.transaction.amount },
                'SUCCESS'
            );

            if (!result.alreadyProcessed) {
                const content = await Content.findById(result.transaction.content);
                await emailService.sendPurchaseConfirmationEmail({
                    to: req.user.email,
                    name: req.user.displayName || req.user.username,
                    contentTitle: content ? content.title : 'Premium Content',
                    amount: result.transaction.amount,
                    currency: result.transaction.currency,
                    transactionReference: result.transaction.transactionReference,
                    isDemo: true
                });
            }

            return res.status(200).json({
                status: 'succeeded',
                isDemo: true,
                unlocked: true,
                alreadyProcessed: Boolean(result.alreadyProcessed),
                transactionReference: result.transaction.transactionReference,
                contentUrl: `/content/${result.transaction.content}`
            });
        } catch (err) {
            const status = err.statusCode || 500;
            return res.status(status).json({ error: err.message || 'Demo payment verification failed.' });
        }
    });

    // Step 2B: Verify Real Razorpay Payment (Server-side HMAC + Razorpay API check)
    router.post('/api/checkout/razorpay/verify', isAuthenticated, requireVerifiedEmail, checkoutLimiter, async (req, res) => {
        try {
            const { transactionId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
            if (!mongoose.Types.ObjectId.isValid(transactionId)) {
                return res.status(400).json({ error: 'Invalid transaction ID.' });
            }

            const result = await paymentService.verifyAndFinalizePayment({
                user: req.user,
                transactionId,
                razorpayOrderId: razorpay_order_id,
                razorpayPaymentId: razorpay_payment_id,
                razorpaySignature: razorpay_signature
            });

            if (result.transaction.status !== 'succeeded') {
                await logAuditAction(req, 'RAZORPAY_VERIFICATION_FAILED', `Txn:${result.transaction.transactionReference}`, null, { reason: result.transaction.failureReason }, 'FAILURE');
                return res.status(400).json({ error: result.transaction.failureReason || 'Payment verification failed.' });
            }

            await logAuditAction(req, 'RAZORPAY_PAYMENT_VERIFIED', `Txn:${result.transaction.transactionReference}`, null, { contentId: result.transaction.content, amount: result.transaction.amount }, 'SUCCESS');
            return res.status(200).json({
                status: 'succeeded',
                isDemo: false,
                unlocked: true,
                transactionReference: result.transaction.transactionReference,
                contentUrl: `/content/${result.transaction.content}`
            });
        } catch (err) {
            const status = err.statusCode || 500;
            return res.status(status).json({ error: err.message || 'Razorpay verification failed.' });
        }
    });

    return router;
}

module.exports = createCheckoutRouter;
