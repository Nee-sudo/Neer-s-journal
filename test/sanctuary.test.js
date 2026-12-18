const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const Content = require('../models/content');
const User = require('../models/user');
const Purchase = require('../models/purchase');
const emailService = require('../services/emailService');

async function getCsrf(agent) {
    const res = await agent.get('/api/csrf-token').expect(200);
    return res.body.csrfToken;
}

describe('Digital Sanctuary, Membership, Private Media & Demo Payment Security Suite', () => {
    beforeAll(async () => {
        // Give initial async seedData() a brief tick to finish in-memory seeding
        await new Promise(resolve => setTimeout(resolve, 150));
    });

    afterAll(async () => {
        await mongoose.disconnect();
    });

    it('1 & 2. Public visitor sees blurred gallery previews and is blocked from private/original media & static template leaks', async () => {
        const landing = await request(app).get('/').expect(200);
        expect(landing.text).toContain('Personal Collection 01');
        expect(landing.text).toContain('29');

        const publicApi = await request(app).get('/api/public/content').expect(200);
        const items = publicApi.body.items || [];
        expect(items.length).toBeGreaterThanOrEqual(9);
        for (const item of items) {
            expect(item.accessLevel).not.toBe('private');
            expect(item.privateStorageKey).toBeUndefined();
            expect(item.previewStorageKey).toBeUndefined();
            expect(item.body).toBeUndefined();
        }

        const premiumPhoto = items.find(i => i.title === 'Personal Collection 01');
        expect(premiumPhoto).toBeDefined();

        // Safe blurred preview image works publicly and returns PNG
        const prevRes = await request(app).get(`/media/preview/${premiumPhoto._id}`).expect(200);
        expect(prevRes.headers['content-type']).toContain('image/png');

        // Direct original media access MUST be blocked for unauthenticated visitors
        await request(app).get(`/media/content/${premiumPhoto._id}`).expect(401);

        // Private journal item must be blocked even from preview and content endpoints
        const privateItem = await Content.findOne({ accessLevel: 'private' });
        expect(privateItem).toBeDefined();
        const privRes = await request(app).get(`/content/${privateItem._id}`);
        expect([401, 403, 404]).toContain(privRes.status);
        await request(app).get(`/media/preview/${privateItem._id}`).expect(403);

        // Static serving hardening: raw EJS & private_storage must not be exposed
        await request(app).get('/adminpanel.ejs').expect(404);
        await request(app).get('/login.ejs').expect(404);
        await request(app).get('/private_storage/originals/test.png').expect(404);
    });

    it('3, 4, 5 & 6. Enforces CSRF, registers member without premium grant, requires email verification, then unlocks free-member articles', async () => {
        const suffix = Date.now();
        const agent = request.agent(app);

        // Missing CSRF token must fail with 403
        await agent.post('/signup').send({
            username: `nocsrf_${suffix}`,
            email: `nocsrf_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(403);

        emailService.clearTestEmails();
        const csrf = await getCsrf(agent);
        const regRes = await agent.post('/signup').send({
            _csrf: csrf,
            username: `member_${suffix}`,
            displayName: 'Test Member',
            email: `member_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(302);
        expect(regRes.headers.location).toContain('/dashboard');

        // Verify user is NOT auto-granted premium and NOT verified yet
        const userDoc = await User.findOne({ username: `member_${suffix}` });
        expect(userDoc).toBeDefined();
        expect(userDoc.emailVerified).toBe(false);
        expect(userDoc.membershipTier).toBe('registered');
        expect(userDoc.isAdmin).toBe(false);

        // Unverified member attempting to read free-member article or /home is blocked
        const blockedHome = await agent.get('/home').expect(302);
        expect(blockedHome.headers.location).toBe('/dashboard?verifyRequired=1');
        const memberArticle = await Content.findOne({ accessLevel: 'registered', published: true });
        expect(memberArticle).toBeDefined();
        const blockedArticleRes = await agent.get(`/content/${memberArticle._id}`).expect(200);
        expect(blockedArticleRes.text).toContain('Access Restricted');
        expect(blockedArticleRes.text).toContain('Verify Email in Dashboard');
        expect(blockedArticleRes.text).not.toContain('Welcome to the member reading room');

        // Unverified member cannot initiate checkout
        const premiumPhoto = await Content.findOne({ slug: 'travel-memories' });
        const csrfForBlockedCheckout = await getCsrf(agent);
        await agent.post('/api/checkout/initiate')
            .set('CSRF-Token', csrfForBlockedCheckout)
            .send({ contentId: premiumPhoto._id, provider: 'demo' })
            .expect(403);

        // Extract verification URL from captured mock email and verify
        const sent = emailService.getTestEmails().find(e => e.to === `member_${suffix}@example.com`);
        expect(sent).toBeDefined();
        const match = sent.text.match(/\/verify-email\/([a-f0-9]+)/i);
        expect(match).not.toBeNull();

        const verifyRes = await agent.get(`/verify-email/${match[1]}`).expect(200);
        expect(verifyRes.text).toContain('Your Email Is Verified');

        // Now verified member CAN read the free-member article & bookmark it & access /home
        await agent.get('/home').expect(200);
        const allowedArticleRes = await agent.get(`/content/${memberArticle._id}`).expect(200);
        expect(allowedArticleRes.text).toContain('Welcome to the member reading room');

        const saveCsrf = await getCsrf(agent);
        await agent.post(`/api/content/${memberArticle._id}/save`)
            .set('CSRF-Token', saveCsrf)
            .expect(200);

        // Verified member STILL cannot access unpurchased premium photo original!
        await agent.get(`/media/content/${premiumPhoto._id}`).expect(403);
    });

    it('7, 8, 9 & 10. Handles failed demo payment, successful demo payment, idempotency, and blocks other users (IDOR)', async () => {
        const suffix = Date.now();

        // Create and verify User A
        const userA = request.agent(app);
        emailService.clearTestEmails();
        const csrfRegA = await getCsrf(userA);
        await userA.post('/signup').send({
            _csrf: csrfRegA,
            username: `buyerA_${suffix}`,
            email: `buyera_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(302);
        const mailA = emailService.getTestEmails().find(e => e.to === `buyera_${suffix}@example.com`);
        const tokenA = mailA.text.match(/\/verify-email\/([a-f0-9]+)/i)[1];
        await userA.get(`/verify-email/${tokenA}`).expect(200);

        // Create and verify User B
        const userB = request.agent(app);
        emailService.clearTestEmails();
        const csrfRegB = await getCsrf(userB);
        await userB.post('/signup').send({
            _csrf: csrfRegB,
            username: `buyerB_${suffix}`,
            email: `buyerb_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(302);
        const mailB = emailService.getTestEmails().find(e => e.to === `buyerb_${suffix}@example.com`);
        const tokenB = mailB.text.match(/\/verify-email\/([a-f0-9]+)/i)[1];
        await userB.get(`/verify-email/${tokenB}`).expect(200);

        const targetPhoto = await Content.findOne({ slug: 'exclusive-portraits' });
        expect(targetPhoto).toBeDefined();

        // A) Simulated FAILED Demo Payment must NOT unlock content
        const csrfFailInit = await getCsrf(userA);
        const failInit = await userA.post('/api/checkout/initiate')
            .set('CSRF-Token', csrfFailInit)
            .send({ contentId: targetPhoto._id, provider: 'demo', idempotencyKey: `fail_key_${suffix}` })
            .expect(200);

        const csrfFailComp = await getCsrf(userA);
        const failComplete = await userA.post('/api/checkout/demo/complete')
            .set('CSRF-Token', csrfFailComp)
            .send({ transactionId: failInit.body.transactionId, outcome: 'failure' })
            .expect(402);
        expect(failComplete.body.status).toBe('failed');

        await userA.get(`/media/content/${targetPhoto._id}`).expect(403);

        // B) Simulated SUCCESSFUL Demo Payment unlocks content for User A
        const idemKey = `ok_key_${suffix}`;
        const csrfOkInit = await getCsrf(userA);
        const okInit = await userA.post('/api/checkout/initiate')
            .set('CSRF-Token', csrfOkInit)
            .send({ contentId: targetPhoto._id, provider: 'demo', idempotencyKey: idemKey })
            .expect(200);

        // Idempotent retry of initiate returns same transaction without duplicating
        const csrfRetryInit = await getCsrf(userA);
        const retryInit = await userA.post('/api/checkout/initiate')
            .set('CSRF-Token', csrfRetryInit)
            .send({ contentId: targetPhoto._id, provider: 'demo', idempotencyKey: idemKey })
            .expect(200);
        expect(retryInit.body.deduplicated).toBe(true);
        expect(String(retryInit.body.transactionId)).toBe(String(okInit.body.transactionId));

        const csrfOkComp = await getCsrf(userA);
        const okComplete = await userA.post('/api/checkout/demo/complete')
            .set('CSRF-Token', csrfOkComp)
            .send({ transactionId: okInit.body.transactionId, outcome: 'success' })
            .expect(200);
        expect(okComplete.body.unlocked).toBe(true);
        expect(okComplete.body.isDemo).toBe(true);

        // User A can now access original media & content page
        const mediaA = await userA.get(`/media/content/${targetPhoto._id}`).expect(200);
        expect(mediaA.headers['content-type']).toContain('image/png');
        const detailA = await userA.get(`/content/${targetPhoto._id}`).expect(200);
        expect(detailA.text).toContain('/media/signed/');

        // Extract User A's signed URL and ensure User B CANNOT use it (IDOR check!)
        const sigMatch = detailA.text.match(/\/media\/signed\/[^"'\s]+/);
        expect(sigMatch).not.toBeNull();
        await userB.get(sigMatch[0]).expect(403);

        // User B also cannot access original media directly or User A's transaction
        await userB.get(`/media/content/${targetPhoto._id}`).expect(403);
        const csrfBSteal = await getCsrf(userB);
        await userB.post('/api/checkout/demo/complete')
            .set('CSRF-Token', csrfBSteal)
            .send({ transactionId: okInit.body.transactionId, outcome: 'success' })
            .expect(403);

        // User B's dashboard must NOT contain User A's purchase
        const dashB = await userB.get('/dashboard').expect(200);
        expect(dashB.text).not.toContain(okComplete.body.transactionReference);
        const dashA = await userA.get('/dashboard').expect(200);
        expect(dashA.text).toContain(okComplete.body.transactionReference);

        // Regular member cannot access admin endpoints
        await userA.get('/api/admin/content').expect(403);
        await userA.get('/api/admin/purchases').expect(403);
    });

    it('13 & 15. Admin content management, preview generation, publish toggle, demo vs real separation, and existing journal regression', async () => {
        const adminAgent = request.agent(app);
        const adminLoginCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/admin/login').send({
            _csrf: adminLoginCsrf,
            username: 'neer_7007',
            password: 'neer_7007'
        }).expect(302);

        // Create a valid tiny 1x1 PNG buffer
        const tinyPng = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            'base64'
        );

        const csrf = await getCsrf(adminAgent);
        const createRes = await adminAgent
            .post('/api/admin/content')
            .set('CSRF-Token', csrf)
            .field('title', 'Admin Test Secret Frame')
            .field('description', 'Uploaded via admin integration test')
            .field('contentType', 'photo')
            .field('category', 'Photography')
            .field('accessLevel', 'premium')
            .field('price', '45')
            .field('published', 'false')
            .attach('mediaFile', tinyPng, { filename: 'frame.png', contentType: 'image/png' })
            .expect(201);

        const createdId = createRes.body.item._id;
        expect(createRes.body.item.price).toBe(45);
        expect(createRes.body.item.published).toBe(false);

        // While unpublished, public visitor cannot view it
        await request(app).get(`/content/${createdId}`).expect(403);

        // Publish & generate blurred thumbnail
        const pubCsrf = await getCsrf(adminAgent);
        await adminAgent.patch(`/api/admin/content/${createdId}/publish`)
            .set('CSRF-Token', pubCsrf)
            .expect(200);
        const thumbCsrf = await getCsrf(adminAgent);
        await adminAgent.post(`/api/admin/content/${createdId}/generate-preview`)
            .set('CSRF-Token', thumbCsrf)
            .expect(200);

        // Public preview now serves blurred thumbnail
        await request(app).get(`/media/preview/${createdId}`).expect(200);
        // Public original still blocked!
        await request(app).get(`/media/content/${createdId}`).expect(401);

        // Admin purchases endpoint separates demo vs real
        const purchasesRes = await adminAgent.get('/api/admin/purchases').expect(200);
        expect(purchasesRes.body.summary.demoCount).toBeGreaterThanOrEqual(1);
        expect(purchasesRes.body.summary.realCount).toBe(0);
        expect(purchasesRes.body.summary.realTotalINR).toBe(0);

        // Delete created content
        const delCsrf = await getCsrf(adminAgent);
        await adminAgent.delete(`/api/admin/content/${createdId}`)
            .set('CSRF-Token', delCsrf)
            .expect(200);

        // Existing journal regression: SuperAdmin accesses /home and saves/deletes a journal entry
        await adminAgent.get('/home').expect(200);
        const jCsrf = await getCsrf(adminAgent);
        const saveJ = await adminAgent.post('/api/saveJournal')
            .set('CSRF-Token', jCsrf)
            .send({ title: 'Regression Entry', content: '<p>Preserved journal feature</p>' })
            .expect(200);
        const delJCsrf = await getCsrf(adminAgent);
        await adminAgent.delete(`/api/deleteJournal/${saveJ.body.id}`)
            .set('CSRF-Token', delJCsrf)
            .expect(200);
    });

    it('16. Global Navigation & Footer consistency, role-gating, minimal auth nav, and routes (/hustle, /journal)', async () => {
        // 1. Unauthenticated access to protected routes redirects to /login
        const unauthHustle = await request(app).get('/hustle').expect(302);
        expect(unauthHustle.headers.location).toMatch(/^\/login/);
        const unauthJournal = await request(app).get('/journal').expect(302);
        expect(unauthJournal.headers.location).toMatch(/^\/login/);

        // 2. Public pages share global nav & footer without exposing private or admin nav links
        for (const pubRoute of ['/projects', '/contact', '/anon-message', '/request-invitation']) {
            const res = await request(app).get(pubRoute).expect(200);
            expect(res.text).toContain('id="siteNavbar"');
            expect(res.text).toContain('id="siteFooter"');
            expect(res.text).toContain('data-theme-toggle');
            expect(res.text).toContain('href="/login"');
            expect(res.text).not.toContain('href="/friendslist"');
            expect(res.text).not.toContain('href="/hustle"');
            expect(res.text).not.toContain('href="/idols"');
        }

        // 3. Minimal auth pages (/reset-password/:token and /admin/login) share global minimal nav and footer
        const resetRes = await request(app).get('/reset-password/nonexistent-test-token').expect(200);
        expect(resetRes.text).toContain('id="siteNavbar"');
        expect(resetRes.text).toContain('id="siteFooter"');
        expect(resetRes.text).toContain('Sign In');
        expect(resetRes.text).not.toContain('href="/friendslist"');

        const adminLoginRes = await request(app).get('/admin/login').expect(200);
        expect(adminLoginRes.text).toContain('id="siteNavbar"');
        expect(adminLoginRes.text).toContain('id="siteFooter"');
        expect(adminLoginRes.text).toContain('data-theme-toggle');

        // 4. Verified non-admin member sees chronicle nav + /hustle + /journal redirect, but NOT Admin link in header
        const suffix = Date.now();
        const userAgent = request.agent(app);
        emailService.clearTestEmails();
        const regCsrf = await getCsrf(userAgent);
        await userAgent.post('/signup').send({
            _csrf: regCsrf,
            username: `navuser_${suffix}`,
            displayName: 'Nav Tester',
            email: `navuser_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(302);

        const sent = emailService.getTestEmails().find(e => e.to === `navuser_${suffix}@example.com`);
        expect(sent).toBeDefined();
        const verifyMatch = sent.text.match(/\/verify-email\/([a-f0-9]+)/i);
        expect(verifyMatch).not.toBeNull();
        await userAgent.get(`/verify-email/${verifyMatch[1]}`).expect(200);

        const hustleRes = await userAgent.get('/hustle').expect(200);
        expect(hustleRes.text).toContain('id="siteNavbar"');
        expect(hustleRes.text).toContain('href="/friendslist"');
        expect(hustleRes.text).toContain('href="/hustle"');
        expect(hustleRes.text).toContain('href="/logout"');
        const navHeaderHtml = hustleRes.text.split('</header>')[0];
        expect(navHeaderHtml).not.toContain('href="/admin"');

        const journalRedir = await userAgent.get('/journal').expect(302);
        expect(journalRedir.headers.location).toBe('/home#journal');

        // 5. SuperAdmin sees Admin link in header nav
        const adminAgent = request.agent(app);
        const adminCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/login').send({
            _csrf: adminCsrf,
            username: 'neer_7007',
            password: 'neer_7007'
        }).expect(302);

        const adminHome = await adminAgent.get('/home').expect(200);
        const adminHeaderHtml = adminHome.text.split('</header>')[0];
        expect(adminHeaderHtml).toContain('href="/admin"');
        expect(adminHome.text).toContain('id="siteFooter"');
    });

    it('17. Redesigned /home dashboard renders workspace sections, role-scoped writer controls, and RBAC-guarded /api/life-saved', async () => {
        // Unauthenticated visitor cannot access /api/life-saved
        const guestAgent = request.agent(app);
        const guestCsrf = await getCsrf(guestAgent);
        await guestAgent.post('/api/life-saved')
            .set('CSRF-Token', guestCsrf)
            .send({ title: 'Unauthorized', description: 'Blocked' })
            .expect(401);

        // Verified regular member can view /home workspace without writer modal buttons and is blocked from POST /api/life-saved
        const suffix = Date.now();
        const memberAgent = request.agent(app);
        emailService.clearTestEmails();
        const regCsrf = await getCsrf(memberAgent);
        await memberAgent.post('/signup').send({
            _csrf: regCsrf,
            username: `homeview_${suffix}`,
            displayName: 'Home Viewer',
            email: `homeview_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(302);
        const sent = emailService.getTestEmails().find(e => e.to === `homeview_${suffix}@example.com`);
        const match = sent.text.match(/\/verify-email\/([a-f0-9]+)/i);
        await memberAgent.get(`/verify-email/${match[1]}`).expect(200);

        const memberHome = await memberAgent.get('/home').expect(200);
        expect(memberHome.text).toContain('Connect &middot; Reflect &middot; Build');
        expect(memberHome.text).toContain('Welcome Back,');
        expect(memberHome.text).toContain('Home Viewer');
        expect(memberHome.text).toContain('Journal Pages');
        expect(memberHome.text).toContain("Today's Focus");
        expect(memberHome.text).toContain('id="miniCalGrid"');
        expect(memberHome.text).not.toContain('onclick="openImpactModal()"');

        const memberCsrf = await getCsrf(memberAgent);
        await memberAgent.post('/api/life-saved')
            .set('CSRF-Token', memberCsrf)
            .send({ title: 'Blocked Member Impact', description: 'Needs JOURNAL_WRITE permission' })
            .expect(403);

        // SuperAdmin sees writer controls & can log an impact story
        const adminAgent = request.agent(app);
        const loginCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/login').send({
            _csrf: loginCsrf,
            username: 'neer_7007',
            password: 'neer_7007'
        }).expect(302);

        const adminHome = await adminAgent.get('/home').expect(200);
        expect(adminHome.text).toContain('onclick="openEditor()"');
        expect(adminHome.text).toContain('onclick="openImpactModal()"');

        const adminCsrf = await getCsrf(adminAgent);
        const impactRes = await adminAgent.post('/api/life-saved')
            .set('CSRF-Token', adminCsrf)
            .send({ title: 'Winter Blanket Drive', description: 'Distributed warm layers overnight.' })
            .expect(201);
        expect(impactRes.body.item.title).toBe('Winter Blanket Drive');
    });

    it('18. Enhanced /home dashboard sections, empty-state productivity timeline, RBAC edit boundaries, validation & persistence', async () => {
        const suffix = Date.now();

        // 1. Verified non-admin member sees all dashboard sections but cannot mutate admin data
        const memberAgent = request.agent(app);
        emailService.clearTestEmails();
        const regCsrf = await getCsrf(memberAgent);
        await memberAgent.post('/signup').send({
            _csrf: regCsrf,
            username: `dashmember_${suffix}`,
            displayName: 'Dash Member',
            email: `dashmember_${suffix}@example.com`,
            password: 'Password123',
            confirmPassword: 'Password123'
        }).expect(302);
        const mail = emailService.getTestEmails().find(e => e.to === `dashmember_${suffix}@example.com`);
        const token = mail.text.match(/\/verify-email\/([a-f0-9]+)/i)[1];
        await memberAgent.get(`/verify-email/${token}`).expect(200);

        const memberHome = await memberAgent.get('/home').expect(200);
        expect(memberHome.text).toContain("What I'm Learning");
        expect(memberHome.text).toContain('Active Engagements');
        expect(memberHome.text).toContain('90-Day Productivity Timeline');
        expect(memberHome.text).toContain('No productivity records logged yet');
        expect(memberHome.text).toContain('Languages I Speak');
        expect(memberHome.text).toMatch(/What I('|&#39;)m Focusing On Right Now/);
        expect(memberHome.text).toContain('Study Timelines &amp; Sprints');
        expect(memberHome.text).toContain('Topics Under Review');
        expect(memberHome.text).toContain('Milestones');
        expect(memberHome.text).toContain('Featured Portfolio');
        expect(memberHome.text).not.toContain('onclick="openProductivityModal()"');
        expect(memberHome.text).not.toContain('onclick="openFocusModal()"');

        // Consolidated Russian entry (appears once in Languages I Speak)
        const russianMatches = memberHome.text.match(/>Russian<\/h3>/g) || [];
        expect(russianMatches.length).toBe(1);

        // Non-admin blocked from admin editorial APIs
        const mCsrf = await getCsrf(memberAgent);
        await memberAgent.post('/api/admin/languages')
            .set('CSRF-Token', mCsrf)
            .send({ languages: [{ name: 'Spanish', proficiency: 'Beginner', progress: 20 }] })
            .expect(403);
        await memberAgent.post('/api/admin/productivity')
            .set('CSRF-Token', mCsrf)
            .send({ date: '2026-12-18', studyResearch: 4, goalsMet: 3, pendingSprintWork: 1 })
            .expect(403);

        // 2. SuperAdmin logs in, validates & persists updates across all new sections
        const adminAgent = request.agent(app);
        const loginCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/login').send({
            _csrf: loginCsrf,
            username: 'neer_7007',
            password: 'neer_7007'
        }).expect(302);

        // Server-side validation rejects invalid payloads
        const badCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/api/admin/productivity')
            .set('CSRF-Token', badCsrf)
            .send({ date: 'not-a-date', studyResearch: 3 })
            .expect(400);
        await adminAgent.post('/api/admin/languages')
            .set('CSRF-Token', badCsrf)
            .send({ languages: 'invalid-not-array' })
            .expect(400);

        // Update focus, languages, and log real productivity record
        const actCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/api/admin/activity')
            .set('CSRF-Token', actCsrf)
            .send({ tag: 'Architecture', text: 'Trying to learn system design deeply.' })
            .expect(200);

        const langCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/api/admin/languages')
            .set('CSRF-Token', langCsrf)
            .send({
                languages: [
                    { name: 'Hindi', flagCode: 'in', proficiency: 'Native / Fluent', learningStatus: 'Native', progress: 100 },
                    { name: 'English', flagCode: 'gb', proficiency: 'Fluent / Professional', learningStatus: 'Fluent', progress: 95 },
                    { name: 'Russian', flagCode: 'ru', proficiency: 'Intermediate / Conversational', learningStatus: 'Currently Learning', progress: 70 }
                ]
            })
            .expect(200);

        const prodCsrf = await getCsrf(adminAgent);
        const prodCreate = await adminAgent.post('/api/admin/productivity')
            .set('CSRF-Token', prodCsrf)
            .send({ date: '2026-12-18', studyResearch: 5, goalsMet: 4, pendingSprintWork: 1, note: 'System design study' })
            .expect(201);
        const prodId = prodCreate.body.item._id;

        // Verify persistence on /home render
        const adminHome = await adminAgent.get('/home').expect(200);
        expect(adminHome.text).toContain('Trying to learn system design deeply.');
        expect(adminHome.text).toContain('id="productivityTimelineChart"');
        expect(adminHome.text).toContain('System design study');

        // Clean up productivity log and verify logout works
        const delProdCsrf = await getCsrf(adminAgent);
        await adminAgent.delete(`/api/admin/productivity/${prodId}`)
            .set('CSRF-Token', delProdCsrf)
            .expect(200);

        const afterDelHome = await adminAgent.get('/home').expect(200);
        expect(afterDelHome.text).toContain('No productivity records logged yet');

        const logoutCsrf = await getCsrf(adminAgent);
        await adminAgent.post('/logout')
            .send({ _csrf: logoutCsrf })
            .expect(302);
        await adminAgent.get('/home').expect(302);
    });
});
