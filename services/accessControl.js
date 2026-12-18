const sanitizeHtml = require('sanitize-html');
const { ROLES } = require('../config/permissions');
const UserContentAccess = require('../models/userContentAccess');

function isAdminOrOwner(user, content) {
    if (!user) return false;
    if (user.status && user.status !== 'Active') return false;
    if (user.accountLocked && user.lockUntil && new Date(user.lockUntil) > new Date()) return false;
    if (user.isAdmin || user.role === ROLES.SUPER_ADMIN || user.role === ROLES.ADMIN) {
        return true;
    }
    if (content && content.owner && String(content.owner) === String(user._id)) {
        return user.role === ROLES.EDITOR || user.role === ROLES.CONTENT_MANAGER;
    }
    return false;
}

/**
 * Determines whether the given user (or null for public visitor) is authorized
 * to access the full content/media of a Content document.
 */
async function evaluateContentAccess(user, content) {
    if (!content) {
        return { allowed: false, status: 404, reason: 'Content not found.' };
    }

    const adminOrOwner = isAdminOrOwner(user, content);

    // Unpublished content is strictly owner/admin only
    if (!content.published && !adminOrOwner) {
        return { allowed: false, status: 404, reason: 'Content not found.' };
    }

    // Private / Owner-only content
    if (content.accessLevel === 'private') {
        if (adminOrOwner) {
            return { allowed: true, reason: 'owner_or_admin' };
        }
        return { allowed: false, status: user ? 403 : 401, reason: 'This content is private and restricted to the owner.' };
    }

    // Public content
    if (content.accessLevel === 'public') {
        return { allowed: true, reason: 'public' };
    }

    // Member & Premium content require authenticated, active, email-verified account
    if (!user) {
        return { allowed: false, status: 401, reason: 'Please sign in to access member content.' };
    }
    if (user.status && user.status !== 'Active') {
        return { allowed: false, status: 403, reason: 'Your account is not active.' };
    }
    if (user.accountLocked && user.lockUntil && new Date(user.lockUntil) > new Date()) {
        return { allowed: false, status: 423, reason: 'Your account is temporarily locked.' };
    }

    if (adminOrOwner) {
        return { allowed: true, reason: 'owner_or_admin' };
    }

    if (!user.emailVerified) {
        return { allowed: false, status: 403, reason: 'Please verify your email address before accessing protected membership content.', needsVerification: true };
    }

    // Registered member content
    if (content.accessLevel === 'registered') {
        return { allowed: true, reason: 'registered_member' };
    }

    // Premium / Paid unlock content
    if (content.accessLevel === 'premium') {
        const accessRecord = await UserContentAccess.findOne({
            user: user._id,
            content: content._id,
            status: 'active'
        });

        if (accessRecord && (!accessRecord.expiresAt || new Date(accessRecord.expiresAt) > new Date())) {
            return { allowed: true, reason: 'purchased' };
        }

        // Only if explicitly granted active premium membership tier (never auto-granted on registration)
        if (user.membershipTier === 'premium' && (!user.membershipExpiresAt || new Date(user.membershipExpiresAt) > new Date())) {
            return { allowed: true, reason: 'premium_membership' };
        }

        return {
            allowed: false,
            status: 403,
            reason: 'This is premium content. Please unlock or purchase access to view the full item.',
            requiresPurchase: true
        };
    }

    return { allowed: false, status: 403, reason: 'Access denied.' };
}

/**
 * Strips private storage keys and unauthorized body text from a Content object
 * before sending it to templates or JSON APIs.
 */
function toPublicContentDTO(content, { includeBody = false, unlocked = false, isSaved = false } = {}) {
    const obj = typeof content.toObject === 'function' ? content.toObject() : { ...content };
    const safePreviewUrl = obj._id ? `/media/preview/${obj._id}` : (obj.previewImage || '');
    const dto = {
        _id: obj._id,
        title: obj.title,
        slug: obj.slug,
        description: obj.description,
        contentType: obj.contentType,
        category: obj.category,
        accessLevel: obj.accessLevel,
        price: Number(obj.price || 0),
        currency: obj.currency || 'INR',
        previewUrl: safePreviewUrl,
        durationSeconds: obj.durationSeconds || 0,
        isDemoSample: Boolean(obj.isDemoSample),
        published: Boolean(obj.published),
        tags: Array.isArray(obj.tags) ? obj.tags : [],
        createdAt: obj.createdAt,
        updatedAt: obj.updatedAt,
        unlocked: Boolean(unlocked),
        isSaved: Boolean(isSaved)
    };

    if (includeBody) {
        dto.body = obj.body || '';
        dto.hasMedia = Boolean(obj.privateStorageKey);
        dto.mediaMimeType = obj.mediaMimeType || '';
    }

    return dto;
}

function sanitizeRichContent(html) {
    return sanitizeHtml(String(html || ''), {
        allowedTags: ['p', 'strong', 'b', 'em', 'i', 'u', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'a'],
        allowedAttributes: {
            a: ['href', 'target', 'rel'],
            '*': ['class']
        },
        allowedSchemes: ['http', 'https', 'mailto']
    });
}

module.exports = {
    isAdminOrOwner,
    evaluateContentAccess,
    toPublicContentDTO,
    sanitizeRichContent
};
