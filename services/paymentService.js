const crypto = require('crypto');
const https = require('https');
const Content = require('../models/content');
const Purchase = require('../models/purchase');
const PaymentTransaction = require('../models/paymentTransaction');
const UserContentAccess = require('../models/userContentAccess');

class PaymentConfigurationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PaymentConfigurationError';
        this.statusCode = 503;
    }
}

class PaymentValidationError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = 'PaymentValidationError';
        this.statusCode = statusCode;
    }
}

function isDemoModeEnabled() {
    if (process.env.PAYMENT_DEMO_MODE === 'false') return false;
    return true; // Default to DEMO mode unless explicitly disabled with real credentials
}

function getRazorpayConfig() {
    const keyId = process.env.RAZORPAY_KEY_ID || '';
    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
    return {
        configured: Boolean(keyId && keySecret),
        keyId,
        keySecret,
        webhookSecret
    };
}

function razorpayRequest(method, apiPath, bodyObj, keyId, keySecret) {
    return new Promise((resolve, reject) => {
        const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const payload = bodyObj ? JSON.stringify(bodyObj) : null;
        const req = https.request({
            hostname: 'api.razorpay.com',
            port: 443,
            path: apiPath,
            method,
            headers: {
                Authorization: `Basic ${auth}`,
                'Content-Type': 'application/json',
                ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
            }
        }, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try {
                    const parsed = data ? JSON.parse(data) : {};
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(parsed);
                    } else {
                        reject(new Error(parsed.error?.description || `Razorpay API error (${res.statusCode})`));
                    }
                } catch (err) {
                    reject(err);
                }
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

class DemoPaymentProvider {
    constructor() {
        this.name = 'demo';
        this.isDemo = true;
    }

    async createOrder({ content, amount, currency, idempotencyKey }) {
        const ref = `DEMO-TXN-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const orderId = `demo_order_${crypto.randomBytes(8).toString('hex')}`;
        return {
            paymentProvider: 'demo',
            isDemo: true,
            transactionReference: ref,
            providerOrderId: orderId,
            status: 'pending',
            clientPayload: {
                mode: 'DEMO',
                orderId,
                amount,
                currency,
                contentTitle: content.title,
                idempotencyKey
            }
        };
    }

    async verifyTransaction({ transaction, outcome, failureReason }) {
        if (outcome === 'failure') {
            return {
                verified: false,
                status: 'failed',
                providerPaymentId: `demo_pay_fail_${crypto.randomBytes(4).toString('hex')}`,
                failureReason: failureReason || 'Simulated payment decline in Demo Mode'
            };
        }
        return {
            verified: true,
            status: 'succeeded',
            providerPaymentId: `demo_pay_${crypto.randomBytes(6).toString('hex')}`,
            failureReason: ''
        };
    }
}

class RazorpayPaymentProvider {
    constructor() {
        this.name = 'razorpay';
        this.isDemo = false;
    }

    async createOrder({ content, amount, currency, idempotencyKey }) {
        const cfg = getRazorpayConfig();
        if (!cfg.configured) {
            throw new PaymentConfigurationError('Razorpay credentials are not configured on the server. Use Demo Payment Mode or configure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.');
        }

        const amountPaise = Math.round(Number(amount) * 100);
        const receipt = String(idempotencyKey).slice(0, 40);
        const order = await razorpayRequest('POST', '/v1/orders', {
            amount: amountPaise,
            currency: currency || 'INR',
            receipt,
            notes: {
                contentId: String(content._id),
                contentTitle: String(content.title).slice(0, 100)
            }
        }, cfg.keyId, cfg.keySecret);

        return {
            paymentProvider: 'razorpay',
            isDemo: false,
            transactionReference: `RZP-ORD-${order.id}`,
            providerOrderId: order.id,
            status: 'pending',
            clientPayload: {
                mode: 'LIVE',
                keyId: cfg.keyId,
                orderId: order.id,
                amount: amountPaise,
                currency: order.currency || 'INR',
                contentTitle: content.title
            }
        };
    }

    async verifyTransaction({ transaction, razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
        const cfg = getRazorpayConfig();
        if (!cfg.configured) {
            throw new PaymentConfigurationError('Razorpay credentials are not configured.');
        }
        if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
            return { verified: false, status: 'failed', failureReason: 'Missing Razorpay verification parameters.' };
        }
        if (razorpayOrderId !== transaction.providerOrderId) {
            return { verified: false, status: 'failed', failureReason: 'Order ID mismatch.' };
        }

        const expectedSig = crypto
            .createHmac('sha256', cfg.keySecret)
            .update(`${razorpayOrderId}|${razorpayPaymentId}`)
            .digest('hex');

        const providedBuf = Buffer.from(String(razorpaySignature), 'utf8');
        const expectedBuf = Buffer.from(expectedSig, 'utf8');
        if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
            return { verified: false, status: 'failed', failureReason: 'Invalid Razorpay signature.' };
        }

        // Server-side verification via Razorpay Payments API (never trust client callback alone)
        const paymentDetails = await razorpayRequest('GET', `/v1/payments/${encodeURIComponent(razorpayPaymentId)}`, null, cfg.keyId, cfg.keySecret);
        const expectedPaise = Math.round(Number(transaction.amount) * 100);
        if (
            paymentDetails.status !== 'captured' ||
            paymentDetails.order_id !== transaction.providerOrderId ||
            Number(paymentDetails.amount) !== expectedPaise ||
            paymentDetails.currency !== transaction.currency
        ) {
            return {
                verified: false,
                status: 'failed',
                providerPaymentId: razorpayPaymentId,
                failureReason: `Server-side Razorpay verification failed (status=${paymentDetails.status}).`
            };
        }

        return {
            verified: true,
            status: 'succeeded',
            providerPaymentId: razorpayPaymentId,
            providerSignature: razorpaySignature,
            failureReason: ''
        };
    }
}

function getProvider(providerName) {
    if (providerName === 'razorpay') {
        return new RazorpayPaymentProvider();
    }
    if (!isDemoModeEnabled()) {
        throw new PaymentConfigurationError('Demo payment mode is disabled.');
    }
    return new DemoPaymentProvider();
}

async function hasExistingAccess(userId, contentId) {
    const access = await UserContentAccess.findOne({
        user: userId,
        content: contentId,
        status: 'active'
    });
    if (!access) return false;
    if (access.expiresAt && new Date(access.expiresAt) < new Date()) return false;
    return true;
}

async function grantContentAccessAndRecordPurchase(transaction) {
    // Prevent duplicate Purchase creation for the same transactionReference
    let purchase = await Purchase.findOne({ transactionReference: transaction.transactionReference });
    if (!purchase) {
        purchase = new Purchase({
            user: transaction.user,
            content: transaction.content,
            transaction: transaction._id,
            amount: transaction.amount,
            currency: transaction.currency,
            paymentProvider: transaction.paymentProvider,
            isDemo: transaction.isDemo,
            transactionReference: transaction.transactionReference,
            paymentStatus: 'succeeded',
            purchasedAt: new Date()
        });
        await purchase.save();
    }

    // Upsert unique UserContentAccess record (never create duplicates)
    let access = await UserContentAccess.findOne({
        user: transaction.user,
        content: transaction.content
    });
    if (!access) {
        access = new UserContentAccess({
            user: transaction.user,
            content: transaction.content,
            grantType: transaction.isDemo ? 'demo_purchase' : 'purchase',
            isDemo: transaction.isDemo,
            purchase: purchase._id,
            status: 'active',
            grantedAt: new Date()
        });
    } else {
        access.status = 'active';
        access.grantType = transaction.isDemo ? 'demo_purchase' : 'purchase';
        access.isDemo = transaction.isDemo;
        access.purchase = purchase._id;
        access.grantedAt = new Date();
    }
    await access.save();

    return { purchase, access };
}

async function initiateCheckout({ user, contentId, providerName = 'demo', idempotencyKey }) {
    if (!user || !user._id) {
        throw new PaymentValidationError('Authentication required for checkout.', 401);
    }
    if (!user.emailVerified) {
        throw new PaymentValidationError('Please verify your email address before purchasing content.', 403);
    }

    const content = await Content.findById(contentId);
    if (!content || !content.published || content.accessLevel === 'private') {
        throw new PaymentValidationError('Content not found or unavailable for purchase.', 404);
    }
    if (content.accessLevel !== 'premium' || Number(content.price) <= 0) {
        throw new PaymentValidationError('This item does not require purchase.', 400);
    }

    if (await hasExistingAccess(user._id, content._id)) {
        throw new PaymentValidationError('You already own access to this content.', 409);
    }

    const cleanKey = String(idempotencyKey || `${user._id}_${content._id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`).trim();
    const existingTxn = await PaymentTransaction.findOne({ idempotencyKey: cleanKey });
    if (existingTxn) {
        if (String(existingTxn.user) !== String(user._id)) {
            throw new PaymentValidationError('Idempotency key belongs to another user.', 403);
        }
        return {
            transaction: existingTxn,
            deduplicated: true,
            clientPayload: {
                mode: existingTxn.isDemo ? 'DEMO' : 'LIVE',
                orderId: existingTxn.providerOrderId,
                amount: existingTxn.amount,
                currency: existingTxn.currency,
                contentTitle: content.title,
                idempotencyKey: existingTxn.idempotencyKey
            }
        };
    }

    const provider = getProvider(providerName);
    const amount = Number(content.price);
    const currency = content.currency || 'INR';
    const order = await provider.createOrder({ content, amount, currency, idempotencyKey: cleanKey });

    const txn = new PaymentTransaction({
        user: user._id,
        content: content._id,
        amount,
        currency,
        paymentProvider: order.paymentProvider,
        isDemo: order.isDemo,
        idempotencyKey: cleanKey,
        transactionReference: order.transactionReference,
        providerOrderId: order.providerOrderId,
        status: order.status,
        metadata: {
            contentTitle: content.title,
            contentType: content.contentType
        }
    });
    await txn.save();

    return { transaction: txn, deduplicated: false, clientPayload: order.clientPayload, content };
}

async function verifyAndFinalizePayment({ user, transactionId, outcome = 'success', failureReason = '', razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    const txn = await PaymentTransaction.findById(transactionId);
    if (!txn) {
        throw new PaymentValidationError('Payment transaction not found.', 404);
    }
    if (String(txn.user) !== String(user._id)) {
        throw new PaymentValidationError('Access denied to this payment transaction.', 403);
    }

    // Idempotent return if already finalized
    if (txn.status === 'succeeded') {
        const purchase = await Purchase.findOne({ transactionReference: txn.transactionReference });
        return { transaction: txn, purchase, alreadyProcessed: true };
    }
    if (txn.status === 'failed') {
        return { transaction: txn, purchase: null, alreadyProcessed: true };
    }

    const provider = getProvider(txn.paymentProvider);
    const verification = await provider.verifyTransaction({
        transaction: txn,
        outcome,
        failureReason,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature
    });

    txn.status = verification.status;
    txn.providerPaymentId = verification.providerPaymentId || txn.providerPaymentId;
    txn.providerSignature = verification.providerSignature || txn.providerSignature;
    txn.failureReason = verification.failureReason || '';
    txn.verifiedAt = new Date();
    await txn.save();

    if (!verification.verified) {
        // Record failed purchase attempt for user purchase history transparency
        let failedPurchase = await Purchase.findOne({ transactionReference: txn.transactionReference });
        if (!failedPurchase) {
            failedPurchase = new Purchase({
                user: txn.user,
                content: txn.content,
                transaction: txn._id,
                amount: txn.amount,
                currency: txn.currency,
                paymentProvider: txn.paymentProvider,
                isDemo: txn.isDemo,
                transactionReference: txn.transactionReference,
                paymentStatus: 'failed',
                purchasedAt: new Date()
            });
            await failedPurchase.save();
        }
        return { transaction: txn, purchase: failedPurchase, unlocked: false };
    }

    const { purchase } = await grantContentAccessAndRecordPurchase(txn);
    return { transaction: txn, purchase, unlocked: true };
}

async function handleRazorpayWebhook({ rawBody, signature, payload }) {
    const cfg = getRazorpayConfig();
    if (!cfg.webhookSecret) {
        throw new PaymentConfigurationError('Razorpay webhook secret is not configured.');
    }
    if (!signature || !rawBody) {
        throw new PaymentValidationError('Missing webhook signature or body.', 400);
    }

    const expected = crypto
        .createHmac('sha256', cfg.webhookSecret)
        .update(rawBody)
        .digest('hex');

    const sigBuf = Buffer.from(String(signature), 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        throw new PaymentValidationError('Invalid Razorpay webhook signature.', 401);
    }

    const eventType = payload?.event;
    if (eventType === 'payment.captured' || eventType === 'order.paid') {
        const paymentEntity = payload?.payload?.payment?.entity;
        const orderId = paymentEntity?.order_id || payload?.payload?.order?.entity?.id;
        if (!orderId) return { handled: false, reason: 'No order_id in event' };

        const txn = await PaymentTransaction.findOne({ providerOrderId: orderId, paymentProvider: 'razorpay' });
        if (!txn) return { handled: false, reason: 'Transaction not found' };

        if (txn.status === 'succeeded') {
            return { handled: true, alreadyProcessed: true };
        }

        const expectedPaise = Math.round(Number(txn.amount) * 100);
        if (Number(paymentEntity?.amount) !== expectedPaise || paymentEntity?.currency !== txn.currency) {
            return { handled: false, reason: 'Amount or currency mismatch' };
        }

        txn.status = 'succeeded';
        txn.providerPaymentId = paymentEntity?.id || txn.providerPaymentId;
        txn.verifiedAt = new Date();
        await txn.save();
        await grantContentAccessAndRecordPurchase(txn);
        return { handled: true, unlocked: true };
    }

    return { handled: true, ignoredEvent: eventType };
}

module.exports = {
    PaymentConfigurationError,
    PaymentValidationError,
    isDemoModeEnabled,
    getRazorpayConfig,
    hasExistingAccess,
    initiateCheckout,
    verifyAndFinalizePayment,
    handleRazorpayWebhook
};
