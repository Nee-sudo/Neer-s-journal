const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');

async function getCsrfToken(agent) {
    const res = await agent.get('/api/csrf-token').expect(200);
    return res.body.csrfToken;
}

describe("Neer's Journal Enterprise Integration Tests", () => {
    afterAll(async () => {
        await mongoose.disconnect();
    });

    describe('Public & Portfolio Routes', () => {
        it('should render the public landing page at / without private journal data', async () => {
            const res = await request(app).get('/').expect(200);
            expect(res.text).toContain('Neeraj Chauhan');
            expect(res.text).toContain('hero-sunrise.jpg');
            expect(res.text).toContain('hero-moonlight.jpg');
            expect(res.text).toContain('MOVEON');
            expect(res.text).toContain('Personal Collection 01');
            expect(res.text).not.toContain('Private Reflection: Quiet Milestones');
            expect(res.text).not.toContain('privateStorageKey');
        });

        it('should render public /projects, /privacy, and /terms pages', async () => {
            const proj = await request(app).get('/projects').expect(200);
            expect(proj.text).toContain('MOVEON');
            const priv = await request(app).get('/privacy').expect(200);
            expect(priv.text).toContain('Privacy Policy');
            const terms = await request(app).get('/terms').expect(200);
            expect(terms.text).toContain('Terms of Sanctuary Access');
        });

        it('should render the redesigned login page without social auth buttons or private journal leaks', async () => {
            const res = await request(app)
                .get('/login')
                .expect(200);

            expect(res.text).toContain('Member Access');
            expect(res.text).toContain('Sanctuary');
            expect(res.text).toContain('Welcome Back');
            expect(res.text).toContain('Pick up where you left off.');
            expect(res.text).toContain('Why Create an');
            expect(res.text).toContain('Account?');
            expect(res.text).toContain('Join the Sanctuary');
            expect(res.text).not.toContain('Continue with Google');
            expect(res.text).not.toContain('Continue with GitHub');
        });

        it('should render the create account registration page at /signup', async () => {
            const res = await request(app)
                .get('/signup')
                .expect(200);

            expect(res.text).toContain('Create Member Account');
        });

        it('should render the request invitation page', async () => {
            const res = await request(app)
                .get('/request-invitation')
                .expect(200);

            expect(res.text).toContain('Request Chronicle Invitation');
        });

        it('should render the admin portal login page', async () => {
            const res = await request(app)
                .get('/admin/login')
                .expect(200);

            expect(res.text).toContain('Admin Portal');
        });
    });

    describe('Invitation Request & Admin Authentication Flow', () => {
        const uniqueEmail = `applicant_${Date.now()}@example.com`;

        it('should block invitation request with an invalid email', async () => {
            const agent = request.agent(app);
            const csrf = await getCsrfToken(agent);
            const res = await agent
                .post('/request-invitation')
                .send({
                    _csrf: csrf,
                    name: 'Test Applicant',
                    email: 'invalid-email',
                    reason: "I would love to read Neer's journal entries."
                })
                .expect(400);

            expect(res.text).toContain('Please enter a valid email address.');
        });

        it('should submit a valid invitation request successfully', async () => {
            const agent = request.agent(app);
            const csrf = await getCsrfToken(agent);
            const res = await agent
                .post('/request-invitation')
                .send({
                    _csrf: csrf,
                    name: 'Eleanor Vance',
                    email: uniqueEmail,
                    preferredDisplayName: 'Eleanor',
                    country: 'United States',
                    reason: 'I am a research fellow studying digital journals and literature.'
                })
                .expect(200);

            expect(res.text).toContain('Your invitation request has been recorded');
        });

        it('should prevent duplicate invitation requests for the same email', async () => {
            const agent = request.agent(app);
            const csrf = await getCsrfToken(agent);
            const res = await agent
                .post('/request-invitation')
                .send({
                    _csrf: csrf,
                    name: 'Eleanor Vance',
                    email: uniqueEmail,
                    reason: 'Second attempt request.'
                })
                .expect(400);

            expect(res.text).toContain('already pending review');
        });

        it('should authenticate super admin neer_7007 via admin portal login', async () => {
            const adminAgent = request.agent(app);
            const csrf = await getCsrfToken(adminAgent);
            await adminAgent
                .post('/admin/login')
                .send({
                    _csrf: csrf,
                    username: 'neer_7007',
                    password: 'neer_7007'
                })
                .expect(302)
                .expect('Location', '/admin');
        });
    });

    describe('Password Reset Flow', () => {
        it('should fail reset request if email does not exist', async () => {
            const agent = request.agent(app);
            const csrf = await getCsrfToken(agent);
            const res = await agent
                .post('/forgot-password')
                .send({ _csrf: csrf, email: 'nonexistent@example.com' })
                .expect(200);

            expect(res.text).toContain('No account associated with that email address exists.');
        });

        it('should accept valid email reset request for superadmin email', async () => {
            const agent = request.agent(app);
            const csrf = await getCsrfToken(agent);
            const res = await agent
                .post('/forgot-password')
                .send({ _csrf: csrf, email: 'neer_7007@neersjournal.local' })
                .expect(200);

            expect(res.text).toContain('An email has been dispatched with reset instructions.');
            expect(res.body.token).toBeUndefined();
        });
    });

    describe('RBAC Enterprise Authorization & Protection', () => {
        it('should redirect unauthenticated access on /admin to /login', async () => {
            const res = await request(app)
                .get('/admin')
                .expect(302);
            expect(res.headers.location).toMatch(/^\/login/);
        });

        it('should return 401 for unauthenticated access to admin APIs', async () => {
            const res = await request(app)
                .get('/api/admin/skills')
                .expect(401);

            expect(res.body.error).toContain('Authentication required');
        });

        it('should allow SuperAdmin neer_7007 access to /admin and admin APIs', async () => {
            const adminAgent = request.agent(app);
            const csrf = await getCsrfToken(adminAgent);

            const loginRes = await adminAgent.post('/login').send({
                _csrf: csrf,
                username: 'neer_7007',
                password: 'neer_7007'
            });

            expect(loginRes.status).toBe(302);
            const adminPage = await adminAgent.get('/admin').expect(200);
            expect(adminPage.text).toContain('Admin Control Center');

            const skillsRes = await adminAgent.get('/api/admin/skills').expect(200);
            expect(Array.isArray(skillsRes.body)).toBe(true);
        });
    });
});
