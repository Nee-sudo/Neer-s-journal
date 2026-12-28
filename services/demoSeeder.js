const crypto = require('crypto');
const User = require('../models/user');
const Content = require('../models/content');
const Category = require('../models/category');
const Purchase = require('../models/purchase');
const PaymentTransaction = require('../models/paymentTransaction');
const UserContentAccess = require('../models/userContentAccess');
const { ROLES } = require('../config/permissions');
const { savePrivateOriginalAsync, savePreviewFileAsync, deletePrivateFileAsync } = require('./storageService');
const { generateBlurredPreviewPng, generateDemoOriginalPng } = require('./thumbnailService');

// Minimal ISO BMFF MP4 container header + box structure for demo video streaming
function createDemoVideoBuffer() {
    const ftyp = Buffer.from([
        0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, // size 20, 'ftyp'
        0x69, 0x73, 0x6f, 0x6d, // 'isom'
        0x00, 0x00, 0x02, 0x00, // minor version
        0x69, 0x73, 0x6f, 0x6d  // compatible brand 'isom'
    ]);
    const mdatPayload = Buffer.alloc(1024, 0x00);
    const mdatHeader = Buffer.alloc(8);
    mdatHeader.writeUInt32BE(8 + mdatPayload.length, 0);
    mdatHeader.write('mdat', 4, 'ascii');
    return Buffer.concat([ftyp, mdatHeader, mdatPayload]);
}

async function seedDemoSanctuaryData(ownerUser) {
    if (!ownerUser || !ownerUser._id) return;

    // 1. Seed Categories if empty
    const existingCategories = await Category.find({});
    if (!existingCategories || existingCategories.length === 0) {
        await Category.insertMany([
            { name: 'Essays & Reflections', slug: 'essays-reflections', description: 'Slow-thought essays, engineering notes, and philosophy.' },
            { name: 'Photography', slug: 'photography', description: 'Curated visual frames, portraits, and travel memories.' },
            { name: 'Cinema & Studio', slug: 'cinema-studio', description: 'Behind-the-scenes studio walkthroughs and video logs.' },
            { name: 'Member Dispatches', slug: 'member-dispatches', description: 'Private updates and field notes for sanctuary members.' },
            { name: 'Private Vault', slug: 'private-vault', description: 'Owner-only personal reflections and drafts.' }
        ]);
    }

    // 2. Seed or top-up demo sample gallery items safely (never overwrites user-created or existing private data)
    const existingContent = await Content.find({});
    if (existingContent && existingContent.length > 0) {
        const existingSlugs = new Set(existingContent.map(c => c.slug));
        const extraDemoPhotos = [
            {
                title: 'Personal Collection 01',
                slug: 'personal-collection-01',
                description: 'Curated alpine twilight frame in indigo and warm lavender tones. Demo premium photo unlock.',
                price: 29,
                palette: [[62, 74, 118], [134, 154, 218], [218, 198, 238], [248, 220, 196]]
            },
            {
                title: 'Travel Memories',
                slug: 'travel-memories',
                description: 'Golden meadow horizon and lone tree silhouette at dawn. Demo premium photo unlock.',
                price: 49,
                palette: [[102, 92, 62], [186, 162, 102], [242, 218, 164], [252, 240, 214]]
            },
            {
                title: 'Exclusive Portraits',
                slug: 'exclusive-portraits',
                description: 'Sunbeams filtering through misty woodland pines. Demo premium photo unlock.',
                price: 39,
                palette: [[46, 68, 58], [94, 132, 112], [176, 198, 170], [242, 236, 210]]
            },
            {
                title: 'Personal Moments',
                slug: 'personal-moments',
                description: 'Quiet crescent moon over lavender-violet twilight clouds. Demo premium photo unlock.',
                price: 59,
                palette: [[64, 44, 104], [128, 92, 186], [208, 152, 218], [248, 228, 244]]
            },
            {
                title: 'Mirror Lake Reflections',
                slug: 'mirror-lake-reflections',
                description: 'Still glacial lake reflecting deep blue pine ridges at dusk. Demo premium photo unlock.',
                price: 69,
                palette: [[34, 68, 106], [76, 126, 178], [148, 192, 226], [228, 242, 252]]
            },
            {
                title: 'Golden Horizon Dunes',
                slug: 'golden-horizon-dunes',
                description: 'Warm amber sunset light sweeping across quiet desert dunes. Demo premium photo unlock.',
                price: 79,
                palette: [[112, 64, 52], [198, 114, 78], [240, 172, 120], [252, 226, 184]]
            }
        ];

        for (const p of extraDemoPhotos) {
            const match = existingContent.find(c => c.slug === p.slug && c.isDemoSample);
            if (!match && !existingSlugs.has(p.slug)) {
                const originalBuf = generateDemoOriginalPng(p.title, 'Demo Premium Sanctuary Edition', p.palette);
                const { storageKey, sizeBytes } = await savePrivateOriginalAsync(originalBuf, '.png', 'image/png');
                const previewBuf = generateBlurredPreviewPng(originalBuf, p.slug, p.palette);
                const { previewKey } = await savePreviewFileAsync(previewBuf, '.png', 'image/png');
                await Content.create({
                    title: p.title,
                    slug: p.slug,
                    description: p.description,
                    body: '',
                    contentType: 'photo',
                    category: 'Photography',
                    accessLevel: 'premium',
                    price: p.price,
                    currency: 'INR',
                    previewStorageKey: previewKey,
                    privateStorageKey: storageKey,
                    mediaMimeType: 'image/png',
                    mediaSizeBytes: sizeBytes,
                    published: true,
                    isDemoSample: true,
                    owner: ownerUser._id,
                    tags: ['demo-sample', 'gallery', 'premium']
                });
            } else if (match) {
                // Refresh luminous scenic preview for existing demo sample cards
                const oldKey = match.privateStorageKey;
                const oldPrev = match.previewStorageKey;
                const originalBuf = generateDemoOriginalPng(p.title, 'Demo Premium Sanctuary Edition', p.palette);
                const { storageKey, sizeBytes } = await savePrivateOriginalAsync(originalBuf, '.png', 'image/png');
                const previewBuf = generateBlurredPreviewPng(originalBuf, p.slug, p.palette);
                const { previewKey } = await savePreviewFileAsync(previewBuf, '.png', 'image/png');
                await Content.findByIdAndUpdate(match._id, {
                    previewStorageKey: previewKey,
                    privateStorageKey: storageKey,
                    mediaMimeType: 'image/png',
                    mediaSizeBytes: sizeBytes
                });
                if (oldKey && oldKey !== storageKey) await deletePrivateFileAsync('originals', oldKey);
                if (oldPrev && oldPrev !== previewKey) await deletePrivateFileAsync('previews', oldPrev);
            }
        }
        return;
    }

    console.log('[DemoSeeder] Seeding demonstration sanctuary content...');

    const demoContentItems = [];

    // --- 3 Public Blog Previews ---
    const publicBlogs = [
        {
            title: 'Designing a Calm Digital Sanctuary',
            slug: 'designing-a-calm-digital-sanctuary',
            description: 'Why I moved away from noisy social feeds toward an intentional personal space built around quiet typography and ownership.',
            body: '<p>Every creative corner on the internet eventually faces a choice: optimize for algorithmic velocity, or design for deliberate reflection.</p><p>This digital sanctuary was built to preserve slow-thought writing, technical craft, and visual storytelling without distracting clutter. Public essays remain open to every visitor, while deeper studio notes live inside the member library.</p>',
            contentType: 'blog',
            category: 'Essays & Reflections',
            accessLevel: 'public',
            price: 0,
            published: true,
            isDemoSample: true,
            tags: ['architecture', 'sanctuary', 'design'],
            palette: [[20, 24, 42], [79, 70, 229], [139, 92, 246], [226, 214, 198]]
        },
        {
            title: 'Why Slow Writing Matters in an Era of Infinite Feeds',
            slug: 'why-slow-writing-matters',
            description: 'Reflections on keeping a personal digital chronicle, capturing durable ideas, and writing for depth rather than clicks.',
            body: '<p>Short-form feeds reward immediate reaction. A personal journal rewards clarity over time.</p><p>When we revisit notes written months or years ago, we discover patterns in what we were learning, building, and questioning. Writing slowly turns fleeting days into an archive you can actually learn from.</p>',
            contentType: 'blog',
            category: 'Essays & Reflections',
            accessLevel: 'public',
            price: 0,
            published: true,
            isDemoSample: true,
            tags: ['writing', 'mindfulness', 'chronicle'],
            palette: [[26, 22, 38], [99, 102, 241], [168, 85, 247], [244, 228, 212]]
        },
        {
            title: 'Notes on Secure Backend Architecture & Node.js',
            slug: 'notes-on-secure-backend-architecture',
            description: 'Practical lessons on server-side authorization, private media storage, CSRF defenses, and idempotent payment verification.',
            body: '<p>Security cannot be an afterthought bolted onto the UI layer. Real access control happens strictly on the server before any payload or media stream leaves storage.</p><p>In this note, we walk through separating public previews from private storage roots, verifying signatures server-side, and maintaining clean audit trails.</p>',
            contentType: 'blog',
            category: 'Essays & Reflections',
            accessLevel: 'public',
            price: 0,
            published: true,
            isDemoSample: true,
            tags: ['security', 'nodejs', 'backend'],
            palette: [[15, 23, 42], [59, 130, 246], [99, 102, 241], [203, 213, 225]]
        }
    ];

    for (const item of publicBlogs) {
        const previewBuf = generateBlurredPreviewPng(null, item.slug, item.palette);
        const { previewKey } = await savePreviewFileAsync(previewBuf, '.png', 'image/png');
        demoContentItems.push({
            ...item,
            previewStorageKey: previewKey,
            owner: ownerUser._id
        });
    }

    // --- 3 Free-Member Articles (Registered Members) ---
    const memberArticles = [
        {
            title: 'Member Dispatch: Behind the Scenes of My 2026 Builds',
            slug: 'member-dispatch-2026-builds',
            description: 'A candid walkthrough for verified members covering experiments, architecture trade-offs, and creative rituals.',
            body: '<p>Welcome to the member reading room. In this dispatch, I share the unpolished story behind my recent builds—what worked, what broke during testing, and why simplifying data models solved half my scaling headaches.</p><p>Thank you for verifying your account and joining the quiet circle of readers here.</p>',
            contentType: 'story',
            category: 'Member Dispatches',
            accessLevel: 'registered',
            price: 0,
            published: true,
            isDemoSample: true,
            tags: ['members', 'engineering', 'dispatch'],
            palette: [[24, 24, 38], [16, 185, 129], [99, 102, 241], [231, 224, 214]]
        },
        {
            title: 'Field Notes: Lessons from Building Offline-First Tools',
            slug: 'field-notes-offline-first-tools',
            description: 'How resilient local state and graceful fallbacks make web applications dependable even on unstable networks.',
            body: '<p>Designing for unreliable connectivity forces discipline: keep payloads lean, design clear retry boundaries, and never lose user progress.</p><p>Here are the patterns I now apply across every personal utility I build.</p>',
            contentType: 'blog',
            category: 'Member Dispatches',
            accessLevel: 'registered',
            price: 0,
            published: true,
            isDemoSample: true,
            tags: ['architecture', 'offline-first', 'notes'],
            palette: [[20, 28, 40], [14, 165, 233], [139, 92, 246], [228, 224, 218]]
        },
        {
            title: 'Sanctuary Update: What I Am Reading & Studying This Quarter',
            slug: 'sanctuary-update-reading-list',
            description: 'An exclusive member update detailing my current reading stack, film studies, and system design milestones.',
            body: '<p>This quarter is dedicated to distributed systems internals, visual composition in photography, and refining my daily writing cadence.</p><p>Feel free to bookmark this update to your Saved Articles inside your Personal Dashboard.</p>',
            contentType: 'update',
            category: 'Member Dispatches',
            accessLevel: 'registered',
            price: 0,
            published: true,
            isDemoSample: true,
            tags: ['reading', 'study', 'update'],
            palette: [[30, 24, 42], [139, 92, 246], [236, 72, 153], [240, 230, 220]]
        }
    ];

    for (const item of memberArticles) {
        const previewBuf = generateBlurredPreviewPng(null, item.slug, item.palette);
        const { previewKey } = await savePreviewFileAsync(previewBuf, '.png', 'image/png');
        demoContentItems.push({
            ...item,
            previewStorageKey: previewKey,
            owner: ownerUser._id
        });
    }

    // --- 6 Blurred Premium Photo Cards (Demonstration Data Only) ---
    const premiumPhotos = [
        {
            title: 'Personal Collection 01',
            slug: 'personal-collection-01',
            description: 'Curated alpine twilight frame in indigo and warm lavender tones. Demo premium photo unlock.',
            price: 29,
            palette: [[36, 44, 78], [116, 138, 198], [216, 196, 232], [244, 212, 188]]
        },
        {
            title: 'Travel Memories',
            slug: 'travel-memories',
            description: 'Golden meadow horizon and lone tree silhouette at dawn. Demo premium photo unlock.',
            price: 49,
            palette: [[92, 82, 54], [176, 152, 92], [238, 214, 158], [248, 238, 212]]
        },
        {
            title: 'Exclusive Portraits',
            slug: 'exclusive-portraits',
            description: 'Sunbeams filtering through misty woodland pines. Demo premium photo unlock.',
            price: 39,
            palette: [[32, 48, 42], [78, 108, 92], [168, 186, 162], [238, 232, 206]]
        },
        {
            title: 'Personal Moments',
            slug: 'personal-moments',
            description: 'Quiet crescent moon over lavender-violet twilight clouds. Demo premium photo unlock.',
            price: 59,
            palette: [[44, 28, 72], [108, 72, 156], [198, 138, 204], [248, 224, 240]]
        },
        {
            title: 'Mirror Lake Reflections',
            slug: 'mirror-lake-reflections',
            description: 'Still glacial lake reflecting deep blue pine ridges at dusk. Demo premium photo unlock.',
            price: 69,
            palette: [[18, 42, 68], [52, 94, 138], [134, 178, 212], [220, 236, 248]]
        },
        {
            title: 'Golden Horizon Dunes',
            slug: 'golden-horizon-dunes',
            description: 'Warm amber sunset light sweeping across quiet desert dunes. Demo premium photo unlock.',
            price: 79,
            palette: [[86, 46, 38], [178, 96, 64], [232, 156, 104], [250, 218, 172]]
        }
    ];

    for (const p of premiumPhotos) {
        const originalBuf = generateDemoOriginalPng(p.title, 'Demo Premium Sanctuary Edition', p.palette);
        const { storageKey, sizeBytes } = await savePrivateOriginalAsync(originalBuf, '.png', 'image/png');
        const previewBuf = generateBlurredPreviewPng(originalBuf, p.slug, p.palette);
        const { previewKey } = await savePreviewFileAsync(previewBuf, '.png', 'image/png');

        demoContentItems.push({
            title: p.title,
            slug: p.slug,
            description: p.description,
            body: '',
            contentType: 'photo',
            category: 'Photography',
            accessLevel: 'premium',
            price: p.price,
            currency: 'INR',
            previewStorageKey: previewKey,
            privateStorageKey: storageKey,
            mediaMimeType: 'image/png',
            mediaSizeBytes: sizeBytes,
            published: true,
            isDemoSample: true,
            owner: ownerUser._id,
            tags: ['demo-sample', 'gallery', 'premium']
        });
    }

    // --- 2 Premium Videos ---
    const premiumVideos = [
        {
            title: 'Studio Session: Late Night Architecture Walkthrough',
            slug: 'studio-session-architecture-walkthrough',
            description: 'A 14-minute private studio walkthrough covering system boundaries, database modeling, and security hygiene.',
            price: 79,
            durationSeconds: 840,
            palette: [[16, 20, 34], [99, 102, 241], [6, 182, 212], [226, 232, 240]]
        },
        {
            title: 'Creative Process: From Sketchbook to Code',
            slug: 'creative-process-sketchbook-to-code',
            description: 'Behind-the-scenes visual essay showing how editorial layouts evolve from rough paper notes to production.',
            price: 99,
            durationSeconds: 660,
            palette: [[24, 18, 36], [139, 92, 246], [244, 114, 182], [245, 235, 225]]
        }
    ];

    const demoVideoBuf = createDemoVideoBuffer();
    for (const v of premiumVideos) {
        const { storageKey, sizeBytes } = await savePrivateOriginalAsync(demoVideoBuf, '.mp4', 'video/mp4');
        const previewBuf = generateBlurredPreviewPng(null, v.slug, v.palette);
        const { previewKey } = await savePreviewFileAsync(previewBuf, '.png', 'image/png');

        demoContentItems.push({
            title: v.title,
            slug: v.slug,
            description: v.description,
            body: '',
            contentType: 'video',
            category: 'Cinema & Studio',
            accessLevel: 'premium',
            price: v.price,
            currency: 'INR',
            previewStorageKey: previewKey,
            privateStorageKey: storageKey,
            mediaMimeType: 'video/mp4',
            mediaSizeBytes: sizeBytes,
            durationSeconds: v.durationSeconds,
            published: true,
            isDemoSample: true,
            owner: ownerUser._id,
            tags: ['demo-sample', 'video', 'studio']
        });
    }

    // --- 2 Private Journal Entries (Owner/Admin Only) ---
    const privateEntries = [
        {
            title: 'Private Reflection: Quiet Milestones',
            slug: 'private-reflection-quiet-milestones',
            description: 'Owner-only personal reflection stored exclusively inside the private vault.',
            body: '<p>Personal owner reflection: Keeping a grounded mindset while shipping meaningful work. Never published publicly.</p>',
            contentType: 'journal',
            category: 'Private Vault',
            accessLevel: 'private',
            price: 0,
            published: false,
            isDemoSample: true,
            owner: ownerUser._id,
            tags: ['private', 'journal']
        },
        {
            title: 'Owner Vault Note: Future Sanctuary Roadmap',
            slug: 'owner-vault-future-roadmap',
            description: 'Private planning notes and personal intentions for upcoming sanctuary releases.',
            body: '<p>Owner-only draft roadmap: Expand essays, curate analog photo prints, and keep community interaction thoughtful.</p>',
            contentType: 'journal',
            category: 'Private Vault',
            accessLevel: 'private',
            price: 0,
            published: false,
            isDemoSample: true,
            owner: ownerUser._id,
            tags: ['private', 'roadmap']
        }
    ];
    demoContentItems.push(...privateEntries);

    const createdContent = await Content.insertMany(demoContentItems);

    // 3. Seed Sample Demo Member & Sample Demo Purchase History (non-admin regular user)
    let demoMember = await User.findOne({ username: 'demo_member' });
    if (!demoMember) {
        demoMember = await new Promise((resolve) => {
            User.register(new User({
                username: 'demo_member',
                email: 'demo.member@neersjournal.local',
                displayName: 'Demo Member',
                bio: 'Sample verified sanctuary reader for testing demo unlocks.',
                isAdmin: false,
                role: ROLES.USER,
                status: 'Active',
                emailVerified: true,
                membershipTier: 'registered'
            }), 'DemoMember123!', (err, u) => {
                if (err) {
                    console.warn('[DemoSeeder] Could not register demo_member:', err.message);
                    resolve(null);
                } else {
                    resolve(u);
                }
            });
        });
    }

    const samplePhoto = createdContent.find(c => c.slug === 'personal-collection-01');
    const samplePhoto2 = createdContent.find(c => c.slug === 'travel-memories');

    if (demoMember && samplePhoto) {
        const txnRef = `DEMO-TXN-SAMPLE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const txn = new PaymentTransaction({
            user: demoMember._id,
            content: samplePhoto._id,
            amount: samplePhoto.price,
            currency: 'INR',
            paymentProvider: 'demo',
            isDemo: true,
            idempotencyKey: `sample-seed-${demoMember._id}-${samplePhoto._id}`,
            transactionReference: txnRef,
            providerOrderId: 'demo_order_sample_01',
            providerPaymentId: 'demo_pay_sample_01',
            status: 'succeeded',
            verifiedAt: new Date(),
            metadata: { contentTitle: samplePhoto.title, isSeededSample: true }
        });
        await txn.save();

        const purchase = new Purchase({
            user: demoMember._id,
            content: samplePhoto._id,
            transaction: txn._id,
            amount: samplePhoto.price,
            currency: 'INR',
            paymentProvider: 'demo',
            isDemo: true,
            transactionReference: txnRef,
            paymentStatus: 'succeeded',
            purchasedAt: new Date()
        });
        await purchase.save();

        const access = new UserContentAccess({
            user: demoMember._id,
            content: samplePhoto._id,
            grantType: 'demo_purchase',
            isDemo: true,
            purchase: purchase._id,
            status: 'active',
            grantedAt: new Date()
        });
        await access.save();
    }

    if (demoMember && samplePhoto2) {
        const failRef = `DEMO-TXN-FAIL-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const failTxn = new PaymentTransaction({
            user: demoMember._id,
            content: samplePhoto2._id,
            amount: samplePhoto2.price,
            currency: 'INR',
            paymentProvider: 'demo',
            isDemo: true,
            idempotencyKey: `sample-seed-fail-${demoMember._id}-${samplePhoto2._id}`,
            transactionReference: failRef,
            providerOrderId: 'demo_order_sample_fail_01',
            providerPaymentId: 'demo_pay_sample_fail_01',
            status: 'failed',
            failureReason: 'Simulated declined card in Demo Payment Mode',
            verifiedAt: new Date(),
            metadata: { contentTitle: samplePhoto2.title, isSeededSample: true }
        });
        await failTxn.save();

        const failedPurchase = new Purchase({
            user: demoMember._id,
            content: samplePhoto2._id,
            transaction: failTxn._id,
            amount: samplePhoto2.price,
            currency: 'INR',
            paymentProvider: 'demo',
            isDemo: true,
            transactionReference: failRef,
            paymentStatus: 'failed',
            purchasedAt: new Date(Date.now() - 3600000)
        });
        await failedPurchase.save();
    }

    console.log('[DemoSeeder] Demonstration content and sample demo transactions seeded.');
}

module.exports = {
    seedDemoSanctuaryData
};
