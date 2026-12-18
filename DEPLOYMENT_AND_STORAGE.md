# Deployment & Private Media Storage Guide

## 1. Private Media Storage Architecture

- **Private Storage Root**: Original premium photos and videos are stored in `PRIVATE_STORAGE_DIR` (defaults to `./private_storage`), strictly **outside** `views/` and **never** mounted via `express.static`.
- **Static Serving Hardening**: Express only serves `/css` (`views/css`) and `/img` (`views/img`). Raw `.ejs` files and `private_storage/` cannot be accessed via static URLs.
- **Public Previews vs Originals**:
  - Public landing pages and `/api/public/content` receive only `/media/preview/:id` URLs pointing to server-generated low-resolution blurred PNG thumbnails (`private_storage/previews/`).
  - Originals (`private_storage/originals/`) are served exclusively through `/media/content/:id` and short-lived HMAC-signed `/media/signed/:id` endpoints after full server-side authorization (`evaluateContentAccess`), email verification checks, and `UserContentAccess` ownership verification.

## 2. Environment Variables

Configure these in `.env` (or your hosting provider's secret manager):

| Variable | Purpose | Required in Production |
|---|---|---|
| `NODE_ENV` | Set to `production` to enforce HTTPS `secure` session cookies | Yes |
| `MONGO_URI` | MongoDB Atlas / connection string | Yes |
| `SESSION_SECRET` | Strong random secret for Express sessions | Yes |
| `MEDIA_SIGNING_SECRET` | Strong random secret for HMAC-SHA256 signed media URLs | Yes |
| `APP_BASE_URL` | Canonical public URL (e.g. `https://yourdomain.com`) for verification links | Yes |
| `PRIVATE_STORAGE_DIR` | Persistent disk path outside web root for private originals & previews | Yes |
| `PAYMENT_DEMO_MODE` | `true` (default) enables Demo Checkout; set `false` in production | Yes |
| `RAZORPAY_KEY_ID` | Razorpay Key ID (public key) | For live payments |
| `RAZORPAY_KEY_SECRET` | Razorpay Key Secret (server-only) | For live payments |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay Webhook HMAC secret | For live payments |
| `GMAIL_USER` / `App_password` or `SMTP_*` | Email transport for verification, resets, and receipts | Yes |

## 3. Serverless vs Persistent Disk Hosts (Vercel / Render / Railway / VPS)

- **Render / Railway / VPS with Persistent Disk**: Mount a persistent volume (e.g., `/var/data/neer_private_storage`) and set `PRIVATE_STORAGE_DIR=/var/data/neer_private_storage`.
- **Ephemeral / Serverless Hosts (e.g. Vercel)**: Serverless containers do not retain local disk files across cold starts. For multi-instance or serverless production hosting, extend `services/storageService.js` to store private originals in a private object bucket (AWS S3, Cloudflare R2, or GCS with public access blocked) and generate short-lived presigned GET URLs inside `/media/content/:id` after `evaluateContentAccess` succeeds.

## 4. Production Payment Integration (Razorpay)

`services/paymentService.js` includes `RazorpayPaymentProvider` and webhook verification (`POST /api/payments/razorpay/webhook`):
1. Set `PAYMENT_DEMO_MODE=false` and configure `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`.
2. Mount Razorpay Checkout modal on `views/checkout.ejs` using `order.id` and `keyId` returned by `POST /api/checkout/initiate`.
3. `POST /api/checkout/razorpay/verify` verifies the HMAC-SHA256 signature and confirms `status === "captured"` directly via Razorpay's server-side Payments API before creating `Purchase` and `UserContentAccess`.
4. Configure the Razorpay Dashboard webhook to point to `/api/payments/razorpay/webhook` for `payment.captured` and `order.paid` events.
