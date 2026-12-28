process.env.GOODBYE_ACCESS_DOB = '2000-01-15';
process.env.GOODBYE_RELEASE_TIMEZONE = 'Asia/Kolkata';

const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeComment = require('../models/goodbyeComment');
const GoodbyeReadingProgress = require('../models/goodbyeReadingProgress');
const GoodbyeAnalyticsConfig = require('../models/goodbyeAnalyticsConfig');
const {
    truncateIp,
    isPrivateOrLocalIp,
    parseDeviceAndBrowser,
    countryCodeToFlag,
    getIpinfoToken,
    lookupIpGeolocation,
    clearGeoCache
} = require('../services/geoService');
const {
    getNextReleaseAt,
    getNextLockAt,
    isInsideReadingWindow,
    evaluateReleaseState
} = require('../services/goodbyeReleaseService');

async function getCsrf(agent) {
    const res = await agent.get('/api/csrf-token').expect(200);
    return res.body.csrfToken;
}

async function verifyDob(agent, dob = '2000-01-15') {
    const csrf = await getCsrf(agent);
    return agent.post('/api/goodbye/verify')
        .set('CSRF-Token', csrf)
        .send({ dob });
}

async function loginAsAdmin(agent) {
    const csrf = await getCsrf(agent);
    const res = await agent.post('/admin/login').send({
        _csrf: csrf,
        username: 'neer_7007',
        password: 'neer_7007'
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin');
}

describe('/goodbye Strict Auth, Separate Answer Reader & Geographic Analytics Suite', () => {
    beforeAll(async () => {
        await new Promise(resolve => setTimeout(resolve, 150));
    });

    beforeEach(async () => {
        clearGeoCache();
        await GoodbyeVisit.deleteMany({});
        await GoodbyeComment.deleteMany({});
        await GoodbyeReadingProgress.deleteMany({});
        await GoodbyeAnalyticsConfig.deleteMany({});
    });

    afterAll(async () => {
        await mongoose.disconnect();
    });

    describe('Unit: geoService & release schedule helpers', () => {
        it('truncates IPv4 and IPv6 addresses and never retains host octets/bits', () => {
            expect(truncateIp('203.0.113.42')).toEqual({ truncatedIp: '203.0.113.0/24', ipVersion: 'IPv4' });
            expect(truncateIp('::ffff:198.51.100.77')).toEqual({ truncatedIp: '198.51.100.0/24', ipVersion: 'IPv4' });
            expect(truncateIp('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toEqual({ truncatedIp: '2001:db8:85a3::/48', ipVersion: 'IPv6' });
            expect(truncateIp('not-an-ip')).toEqual({ truncatedIp: 'Unknown', ipVersion: 'Unknown' });
        });

        it('identifies private, loopback, and link-local IPs cleanly', () => {
            expect(isPrivateOrLocalIp('127.0.0.1')).toBe(true);
            expect(isPrivateOrLocalIp('::1')).toBe(true);
            expect(isPrivateOrLocalIp('10.0.0.5')).toBe(true);
            expect(isPrivateOrLocalIp('192.168.1.25')).toBe(true);
            expect(isPrivateOrLocalIp('172.16.0.1')).toBe(true);
            expect(isPrivateOrLocalIp('203.0.113.10')).toBe(false);
        });

        it('parses coarse device type and browser type accurately', () => {
            expect(parseDeviceAndBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1')).toEqual({
                deviceType: 'mobile',
                browserType: 'Safari'
            });
            expect(parseDeviceAndBrowser('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/120.0.0.0 Safari/604.1')).toEqual({
                deviceType: 'tablet',
                browserType: 'Chrome'
            });
            expect(parseDeviceAndBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0')).toEqual({
                deviceType: 'desktop',
                browserType: 'Edge'
            });
            expect(parseDeviceAndBrowser('Mozilla/5.0 (X11; Linux x86_64; rv:122.0) Gecko/20100101 Firefox/122.0')).toEqual({
                deviceType: 'desktop',
                browserType: 'Firefox'
            });
        });

        it('converts ISO country codes to flag emojis and falls back cleanly', () => {
            expect(countryCodeToFlag('IN')).toBe('🇮🇳');
            expect(countryCodeToFlag('UZ')).toBe('🇺🇿');
            expect(countryCodeToFlag('JP')).toBe('🇯🇵');
            expect(countryCodeToFlag('XX')).toBe('🌍');
            expect(countryCodeToFlag(null)).toBe('🌍');
        });

        it('looks up geolocation via injected provider and falls back to Unknown on error/private IP', async () => {
            const mockFetch = jest.fn(async () => ({
                ok: true,
                json: async () => ({ country: 'IN', region: 'Karnataka', city: 'Bengaluru', timezone: 'Asia/Kolkata' })
            }));
            const result = await lookupIpGeolocation('203.0.113.55', { headers: {} }, { provider: 'ipinfo', fetchImpl: mockFetch, ipinfoToken: 't' });
            expect(result).toMatchObject({ country: 'India', countryCode: 'IN', region: 'Karnataka', city: 'Bengaluru', timezone: 'Asia/Kolkata', geoSource: 'ipinfo' });
            expect(mockFetch).toHaveBeenCalledTimes(1);

            const cached = await lookupIpGeolocation('203.0.113.55', { headers: {} }, { provider: 'ipinfo', fetchImpl: mockFetch });
            expect(cached.geoSource).toBe('cache');
            expect(mockFetch).toHaveBeenCalledTimes(1);

            const localRes = await lookupIpGeolocation('192.168.1.10', { headers: {} }, { provider: 'ipinfo', fetchImpl: mockFetch });
            expect(localRes.country).toBe('Unknown');
            expect(mockFetch).toHaveBeenCalledTimes(1);

            const failFetch = jest.fn(async () => { throw new Error('Network down'); });
            const fallback = await lookupIpGeolocation('198.51.100.42', { headers: {} }, { provider: 'ipapi', fetchImpl: failFetch });
            expect(fallback.country).toBe('Unknown');
        });

        it('reads lowercase process.env.ipinfo token when IPINFO_TOKEN is unset', async () => {
            const origUpper = process.env.IPINFO_TOKEN;
            const origLower = process.env.ipinfo;
            delete process.env.IPINFO_TOKEN;
            process.env.ipinfo = 'sample-lowercase-token';
            try {
                expect(getIpinfoToken()).toBe('sample-lowercase-token');
                const mockFetch = jest.fn(async () => ({
                    ok: true,
                    json: async () => ({ country: 'UZ', region: 'Tashkent', city: 'Tashkent', timezone: 'Asia/Tashkent' })
                }));
                const res = await lookupIpGeolocation('94.158.50.10', { headers: {} }, { provider: 'ipinfo', fetchImpl: mockFetch });
                expect(mockFetch).toHaveBeenCalledWith(
                    'https://ipinfo.io/94.158.50.10/json?token=sample-lowercase-token',
                    expect.any(Object)
                );
                expect(res).toMatchObject({ country: 'Uzbekistan', countryCode: 'UZ', city: 'Tashkent', geoSource: 'ipinfo' });
            } finally {
                if (origUpper !== undefined) process.env.IPINFO_TOKEN = origUpper;
                else delete process.env.IPINFO_TOKEN;
                if (origLower !== undefined) process.env.ipinfo = origLower;
                else delete process.env.ipinfo;
            }
        });

        it('calculates the next 11:00 PM unlock, 6:30 AM re-lock, and reading window accurately in IST', () => {
            // 2026-12-25T16:30:00Z = 2026-12-25 22:00 IST -> next release is 2026-12-25 23:00 IST (2026-12-25T17:30:00Z)
            const next1 = getNextReleaseAt(new Date('2026-12-25T16:30:00Z'), 'Asia/Kolkata');
            expect(next1.toISOString()).toBe('2026-12-25T17:30:00.000Z');

            // 2026-12-25T17:35:00Z = 2026-12-25 23:05 IST -> next release is 2026-12-26 23:00 IST (2026-12-26T17:30:00Z)
            const next2 = getNextReleaseAt(new Date('2026-12-25T17:35:00Z'), 'Asia/Kolkata');
            expect(next2.toISOString()).toBe('2026-12-26T17:30:00.000Z');

            // 2026-12-25T20:30:00Z = 2026-12-26 02:00 IST -> next release is same day 23:00 IST (2026-12-26T17:30:00Z)
            const next3 = getNextReleaseAt(new Date('2026-12-25T20:30:00Z'), 'Asia/Kolkata');
            expect(next3.toISOString()).toBe('2026-12-26T17:30:00.000Z');

            // Next 6:30 AM IST after 23:30 IST (2026-12-25T18:00:00Z) -> next morning 06:30 IST (2026-12-26T01:00:00Z)
            const lockBeforeMidnight = getNextLockAt(new Date('2026-12-25T18:00:00Z'), 'Asia/Kolkata');
            expect(lockBeforeMidnight.toISOString()).toBe('2026-12-26T01:00:00.000Z');

            // Next 6:30 AM IST after 02:00 AM IST (2026-12-25T20:30:00Z) -> same morning 06:30 IST (2026-12-26T01:00:00Z)
            const lockAfterMidnight = getNextLockAt(new Date('2026-12-25T20:30:00Z'), 'Asia/Kolkata');
            expect(lockAfterMidnight.toISOString()).toBe('2026-12-26T01:00:00.000Z');

            // Window open checks: IST >= 23:00 || IST < 06:30
            expect(isInsideReadingWindow(new Date('2026-12-25T17:29:00Z'), 'Asia/Kolkata')).toBe(false); // 22:59 IST
            expect(isInsideReadingWindow(new Date('2026-12-25T17:30:00Z'), 'Asia/Kolkata')).toBe(true);  // 23:00 IST
            expect(isInsideReadingWindow(new Date('2026-12-25T18:30:00Z'), 'Asia/Kolkata')).toBe(true);  // 00:00 IST
            expect(isInsideReadingWindow(new Date('2026-12-26T00:59:00Z'), 'Asia/Kolkata')).toBe(true);  // 06:29 IST
            expect(isInsideReadingWindow(new Date('2026-12-26T01:00:00Z'), 'Asia/Kolkata')).toBe(false); // 06:30 IST
            expect(isInsideReadingWindow(new Date('2026-12-26T13:52:00Z'), 'Asia/Kolkata')).toBe(false); // 19:22 IST

            // Full state machine lifecycle
            // 1. Daytime with no reads -> Q1 locked until 11:00 PM
            const sDay = evaluateReleaseState(null, new Date('2026-12-26T13:52:00Z'), 'Asia/Kolkata');
            expect(sDay.windowOpen).toBe(false);
            expect(sDay.releaseLabel).toBe('11:00 PM');
            expect(sDay.lockLabel).toBe('6:30 AM');
            expect(sDay.statuses[0].unlocked).toBe(false);

            // 2. 11:00 PM IST -> Q1 unlocked, Q2 locked
            const sOpen = evaluateReleaseState(null, new Date('2026-12-25T17:30:00Z'), 'Asia/Kolkata');
            expect(sOpen.windowOpen).toBe(true);
            expect(sOpen.statuses[0].unlocked).toBe(true);
            expect(sOpen.statuses[1].unlocked).toBe(false);

            // 3. Q1 read at 23:30 IST -> still open at 04:00 IST; Q2 locked
            const progQ1 = { questionsRead: [{ num: 1, readAt: new Date('2026-12-25T18:00:00Z') }] };
            const sSameMorning = evaluateReleaseState(progQ1, new Date('2026-12-25T22:30:00Z'), 'Asia/Kolkata');
            expect(sSameMorning.statuses[0].unlocked).toBe(true);
            expect(sSameMorning.statuses[0].relocked).toBe(false);
            expect(sSameMorning.statuses[1].unlocked).toBe(false);

            // 4. At 06:30 AM IST next morning -> Q1 RE-LOCKED permanently!
            const sAtSixThirty = evaluateReleaseState(progQ1, new Date('2026-12-26T01:00:00Z'), 'Asia/Kolkata');
            expect(sAtSixThirty.windowOpen).toBe(false);
            expect(sAtSixThirty.statuses[0].unlocked).toBe(false);
            expect(sAtSixThirty.statuses[0].relocked).toBe(true);
            expect(sAtSixThirty.statuses[1].unlocked).toBe(false);

            // 5. Next night 11:00 PM IST -> Q1 stays RE-LOCKED; Q2 UNLOCKED!
            const sNextNight = evaluateReleaseState(progQ1, new Date('2026-12-26T17:30:00Z'), 'Asia/Kolkata');
            expect(sNextNight.windowOpen).toBe(true);
            expect(sNextNight.statuses[0].unlocked).toBe(false);
            expect(sNextNight.statuses[0].relocked).toBe(true);
            expect(sNextNight.statuses[1].unlocked).toBe(true);

            // 6. Q2 read after midnight (02:00 IST on Dec 27) -> locks at 06:30 IST same morning, Q3 unlocks at 23:00 IST Dec 27
            const progQ2 = {
                questionsRead: [
                    { num: 1, readAt: new Date('2026-12-25T18:00:00Z') },
                    { num: 2, readAt: new Date('2026-12-26T20:30:00Z') }
                ]
            };
            const sQ2Morning = evaluateReleaseState(progQ2, new Date('2026-12-27T01:00:00Z'), 'Asia/Kolkata');
            expect(sQ2Morning.statuses[1].relocked).toBe(true);
            expect(sQ2Morning.statuses[2].unlocked).toBe(false);
            const sQ3Open = evaluateReleaseState(progQ2, new Date('2026-12-27T17:30:00Z'), 'Asia/Kolkata');
            expect(sQ3Open.statuses[1].relocked).toBe(true);
            expect(sQ3Open.statuses[2].unlocked).toBe(true);
        });
    });

    describe('Bug 7 Security Verification: DOB Gate, Zero Leaks, Session Lifecycle & Release Lock', () => {
        it('1-4. Unauthenticated /goodbye returns ZERO questions/answers/labels and API returns 401', async () => {
            const gate = await request(app).get('/goodbye')
                .set('X-Forwarded-For', '103.21.244.88')
                .set('x-vercel-ip-country', 'IN')
                .set('x-vercel-ip-country-region', 'KA')
                .set('x-vercel-ip-city', 'Bengaluru')
                .set('x-vercel-ip-timezone', 'Asia/Kolkata')
                .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0.0.0 Safari/537.36')
                .expect(200);

            // Welcome gate content present
            expect(gate.text).toContain('I Am Ready to Say Thank You');
            expect(gate.text).toContain('Verify Before You Enter');
            expect(gate.text).toContain('Privacy Notice');
            expect(gate.text).toContain('truncated/anonymized');

            // NO questions, NO answers, NO categories, NO progress, NO comments in HTML source or inline JS
            expect(gate.text).not.toContain('What did I really like about you?');
            expect(gate.text).not.toContain('If you remember only one thing about me');
            expect(gate.text).not.toContain('I had even booked a flight for March 2026');
            expect(gate.text).not.toContain('Weak Curiosity');
            expect(gate.text).not.toContain('Highest Curiosity');
            expect(gate.text).not.toContain('gb-questions-grid');
            expect(gate.text).not.toContain('Answers Read');

            // Visit analytics still recorded cleanly with truncated IP
            const visits = await GoodbyeVisit.find({});
            expect(visits.length).toBe(1);
            expect(visits[0].country).toBe('India');
            expect(visits[0].truncatedIp).toBe('103.21.244.0/24');
            expect(JSON.stringify(visits[0])).not.toContain('103.21.244.88');

            // Protected routes redirect/block without verification
            const qPage = await request(app).get('/goodbye/questions').expect(302);
            expect(qPage.headers.location).toBe('/goodbye');
            const q1Page = await request(app).get('/goodbye/question/1').expect(302);
            expect(q1Page.headers.location).toBe('/goodbye');

            // Protected APIs return 401
            await request(app).get('/api/goodbye/questions').expect(401);
            await request(app).post('/api/goodbye/comments').expect(403); // CSRF first
            const agent = request.agent(app);
            const csrf = await getCsrf(agent);
            await agent.post('/api/goodbye/comments').set('CSRF-Token', csrf).send({ message: 'hi' }).expect(401);
            await agent.post('/api/goodbye/progress').set('CSRF-Token', csrf).send({ section: 'intro', percentComplete: 10 }).expect(401);
        });

        it('5-9. Wrong DOB denied; correct DOB unlocks /goodbye/questions, hides counts/numbers/ranking labels, enforces 11:00 PM–6:30 AM window & 6:30 AM re-lock, and logout locks again', async () => {
            jest.useFakeTimers({
                doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'hrtime', 'performance']
            });
            try {
                // Set clock to 01:30 AM IST (inside 11:00 PM – 6:30 AM reading window)
                jest.setSystemTime(new Date('2026-12-25T20:00:00.000Z'));

                const agent = request.agent(app);

                // 5. Wrong DOB returns 403 and keeps questions hidden
                const badRes = await verifyDob(agent, '1999-12-31');
                expect(badRes.status).toBe(403);
                expect(badRes.body.error).toContain('Incorrect date of birth');
                expect(await GoodbyeVisit.countDocuments({ loginStatus: 'logged_in' })).toBe(0);
                const stillBlocked = await agent.get('/goodbye/questions').expect(302);
                expect(stillBlocked.headers.location).toBe('/goodbye');
                await agent.get('/api/goodbye/questions').expect(401);

                // 6. Correct DOB verifies session, tracks successful DOB login, and redirects to /goodbye/questions
                const goodCsrf = await getCsrf(agent);
                const goodRes = await agent.post('/api/goodbye/verify')
                    .set('CSRF-Token', goodCsrf)
                    .set('x-vercel-ip-country', 'IN')
                    .set('x-vercel-ip-city', 'Bengaluru')
                    .send({ dob: '2000-01-15', clientPublicIp: '103.21.244.88' });
                expect(goodRes.status).toBe(200);
                expect(goodRes.body.verified).toBe(true);
                expect(goodRes.body.redirectUrl).toBe('/goodbye/questions');

                const loginVisits = await GoodbyeVisit.find({ loginStatus: 'logged_in' });
                expect(loginVisits.length).toBe(1);
                expect(loginVisits[0].username).toBe('DOB Verified');
                expect(loginVisits[0].pagesVisited).toContain('/goodbye/login-success');
                expect(loginVisits[0].truncatedIp).toBe('103.21.244.0/24');
                expect(JSON.stringify(loginVisits[0])).not.toContain('103.21.244.88');
                expect(loginVisits[0].countryCode).toBe('IN');

                // Refresh /goodbye redirects verified visitor directly to /goodbye/questions
                const redir = await agent.get('/goodbye').expect(302);
                expect(redir.headers.location).toBe('/goodbye/questions');

                // Question library displays all questions, NO total count 100, NO per-card Q01 badges, NO answers, NO comments, NO ranking labels
                const lib = await agent.get('/goodbye/questions').expect(200);
                expect(lib.text).toContain('11:00 PM');
                expect(lib.text).toContain('6:30 AM');
                expect(lib.text).not.toContain('12:30 AM');
                expect(lib.text).not.toContain('9:00 AM');
                expect(lib.text).toContain('What did I really like about you?');
                expect(lib.text).toContain('If you remember only one thing about me, what should it be?');
                expect(lib.text).not.toContain('All (100)');
                expect(lib.text).not.toContain('100 Questions Before I Say Goodbye');
                expect(lib.text).not.toContain('Q01');
                expect(lib.text).not.toContain('Question 01');
                expect(lib.text).not.toContain('Remaining');
                expect(lib.text).not.toContain('Weak Curiosity');
                expect(lib.text).not.toContain('Growing Curiosity');
                expect(lib.text).not.toContain('Deeper Curiosity');
                expect(lib.text).not.toContain('Strong Curiosity');
                expect(lib.text).not.toContain('Highest Curiosity');
                expect(lib.text).not.toContain('I had even booked a flight for March 2026');
                expect(lib.text).not.toContain('qCommentForm');

                // Protected API returns questions with NO answers and NO ranking labels
                const apiRes = await agent.get('/api/goodbye/questions').expect(200);
                expect(apiRes.body.questions.length).toBe(100);
                for (const q of apiRes.body.questions) {
                    expect(q.answer).toBeUndefined();
                    expect(q.tier).toBeUndefined();
                }

                // Reading Q1 works during 11:00 PM – 6:30 AM window
                const q1 = await agent.get('/goodbye/question/1').expect(200);
                expect(q1.text).toContain('Your presence, your conversations');
                expect(q1.text).toContain('A Personal Request Before You Read');
                expect(q1.text).toContain('Reflection Notes');
                expect(q1.text).not.toContain('Weak Curiosity');
                expect(q1.text).not.toMatch(/\/\s*100\b/);
                expect(q1.text).not.toContain('Question 01');

                // 7. Skipping straight to Q2 or Q50 is strictly denied (403, ZERO answer text leaked)
                const q2 = await agent.get('/goodbye/question/2').expect(403);
                expect(q2.text).toContain('This answer is not yet available');
                expect(q2.text).not.toContain('make me forget everything happening around me');

                const q50 = await agent.get('/goodbye/question/50').expect(403);
                expect(q50.text).toContain('This answer is not yet available');
                expect(q50.text).not.toContain('someone I no longer speak to');

                // Advance clock past 6:30 AM IST -> read Q1 is LOCKED again (403, ZERO answer text leaked)
                jest.setSystemTime(new Date('2026-12-26T01:30:00.000Z')); // 07:00 AM IST
                const q1Relocked = await agent.get('/goodbye/question/1').expect(403);
                expect(q1Relocked.text).toContain('locked again at');
                expect(q1Relocked.text).not.toContain('Your presence, your conversations');

                // Advance clock to next night 01:00 AM IST -> Q1 stays RE-LOCKED, Q2 UNLOCKS!
                jest.setSystemTime(new Date('2026-12-26T19:30:00.000Z')); // 2026-12-27 01:00 AM IST
                await agent.get('/goodbye/question/1').expect(403);
                const q2Unlocked = await agent.get('/goodbye/question/2').expect(200);
                expect(q2Unlocked.text).toContain('make me forget everything happening around me');

                // 8. Logout locks question library & API again
                const csrf = await getCsrf(agent);
                await agent.post('/api/goodbye/logout').set('CSRF-Token', csrf).expect(200);
                const afterLogout = await agent.get('/goodbye/questions').expect(302);
                expect(afterLogout.headers.location).toBe('/goodbye');
                await agent.get('/api/goodbye/questions').expect(401);
            } finally {
                jest.useRealTimers();
            }
        });

        it('records Unknown when geolocation is unavailable', async () => {
            await request(app).get('/goodbye').set('X-Forwarded-For', '127.0.0.1').expect(200);
            const visits = await GoodbyeVisit.find({});
            expect(visits.length).toBe(1);
            expect(visits[0].country).toBe('Unknown');
            expect(visits[0].countryCode).toBeNull();
        });

        it('stores per-question comments and reading progress separately and correlates in admin Combined View', async () => {
            const visitorAgent = request.agent(app);
            await visitorAgent.get('/goodbye')
                .set('X-Forwarded-For', '203.0.113.19')
                .set('cf-ipcountry', 'JP')
                .set('cf-ipcity', 'Tokyo')
                .set('cf-timezone', 'Asia/Tokyo')
                .set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1')
                .expect(200);

            const jpCsrf = await getCsrf(visitorAgent);
            const vOk = await visitorAgent.post('/api/goodbye/verify')
                .set('CSRF-Token', jpCsrf)
                .set('X-Forwarded-For', '203.0.113.19')
                .set('cf-ipcountry', 'JP')
                .set('cf-ipcity', 'Tokyo')
                .set('cf-timezone', 'Asia/Tokyo')
                .send({ dob: '2000-01-15' });
            expect(vOk.status).toBe(200);
            const csrf = await getCsrf(visitorAgent);

            await visitorAgent.post('/api/goodbye/progress')
                .set('CSRF-Token', csrf)
                .send({ section: 'chapter-1', percentComplete: 25 })
                .expect(200);

            const cRes = await visitorAgent.post('/api/goodbye/comments')
                .set('CSRF-Token', csrf)
                .send({ authorName: 'Haru', message: 'Wishing you peace! <script>alert(1)</script>', questionNum: 1 })
                .expect(201);
            expect(cRes.body.comment.message).not.toContain('<script>');
            expect(cRes.body.comment.questionNum).toBe(1);

            // 1 initial /goodbye visit + 1 successful DOB login record
            expect(await GoodbyeVisit.countDocuments({})).toBe(2);
            expect(await GoodbyeVisit.countDocuments({ loginStatus: 'logged_in' })).toBe(1);
            expect(await GoodbyeComment.countDocuments({})).toBe(1);
            expect(await GoodbyeReadingProgress.countDocuments({})).toBe(1);

            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);

            const combined = await adminAgent.get('/api/goodbye/admin/combined').expect(200);
            const matched = combined.body.records.find(r => r.latestVisit && r.latestVisit.countryCode === 'JP');
            expect(matched).toBeDefined();
            expect(matched.commentsCount).toBe(1);
            expect(matched.readingProgress.percentComplete).toBe(25);
        });
    });

    describe('Admin RBAC, Geographic Analytics, Retention & Deletion', () => {
        it('blocks unauthenticated and non-admin users from /goodbye/admin and all admin APIs', async () => {
            const unauthPage = await request(app).get('/goodbye/admin').expect(302);
            expect(unauthPage.headers.location).toBe('/login');
            await request(app).get('/api/goodbye/admin/analytics').expect(401);
            await request(app).get('/api/goodbye/admin/questions').expect(401);

            const userAgent = request.agent(app);
            const suffix = Date.now();
            const csrf = await getCsrf(userAgent);
            await userAgent.post('/signup').send({
                _csrf: csrf,
                username: `regular_${suffix}`,
                email: `regular_${suffix}@example.com`,
                password: 'Password123',
                confirmPassword: 'Password123'
            }).expect(302);

            await userAgent.get('/goodbye/admin').expect(403);
            await userAgent.get('/api/goodbye/admin/analytics').expect(403);
            await userAgent.get('/api/goodbye/admin/questions').expect(403);
        });

        it('computes KPIs, retention purge, deletion controls, and admin questions API accurately', async () => {
            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);
            const adminCsrf = await getCsrf(adminAgent);

            const inAgent = request.agent(app);
            await inAgent.get('/goodbye').set('X-Forwarded-For', '103.21.244.1').set('x-vercel-ip-country', 'IN').expect(200);
            await inAgent.get('/goodbye').set('X-Forwarded-For', '103.21.244.1').set('x-vercel-ip-country', 'IN').expect(200);
            await request(app).get('/goodbye').set('X-Forwarded-For', '103.21.245.9').set('x-vercel-ip-country', 'IN').expect(200);
            await request(app).get('/goodbye').set('X-Forwarded-For', '94.158.50.2').set('cf-ipcountry', 'UZ').expect(200);
            await request(app).get('/goodbye').set('X-Forwarded-For', '94.158.51.4').set('cf-ipcountry', 'UZ').expect(200);
            await request(app).get('/goodbye').set('X-Forwarded-For', '133.242.1.7').set('cf-ipcountry', 'JP').expect(200);

            await GoodbyeVisit.create({
                visitorHash: 'old-hash-1',
                visitorKey: 'uk_old1',
                truncatedIp: '198.51.100.0/24',
                ipVersion: 'IPv4',
                country: 'Germany',
                countryCode: 'DE',
                visitedAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000)
            });

            const page = await adminAgent.get('/goodbye/admin').expect(200);
            expect(page.text).toContain('Geographic Analytics');
            expect(page.text).toContain('worldMapSvg');
            // Curiosity ranking labels remain visible strictly to admins
            expect(page.text).toContain('Weak Curiosity');

            const qList = await adminAgent.get('/api/goodbye/admin/questions').expect(200);
            expect(qList.body.total).toBe(100);

            await adminAgent.put('/api/goodbye/admin/analytics/config')
                .set('CSRF-Token', adminCsrf)
                .send({ retentionDays: 90, releaseTimezone: 'Asia/Kolkata' })
                .expect(200);

            const purgeRes = await adminAgent.post('/api/goodbye/admin/analytics/purge-expired')
                .set('CSRF-Token', adminCsrf)
                .expect(200);
            expect(purgeRes.body.purgedCount).toBe(1);

            const stats = await adminAgent.get('/api/goodbye/admin/analytics').expect(200);
            expect(stats.body.summary.totalVisits).toBe(6);
            expect(stats.body.summary.uniqueVisitors).toBe(5);
            expect(stats.body.summary.countriesCount).toBe(3);
            expect(stats.body.summary.mostFrequentCountry).toMatchObject({ country: 'India', countryCode: 'IN', visits: 3 });

            const delUz = await adminAgent.delete('/api/goodbye/admin/analytics?countryCode=UZ').set('CSRF-Token', adminCsrf).expect(200);
            expect(delUz.body.deletedCount).toBe(2);

            const delAll = await adminAgent.delete('/api/goodbye/admin/analytics?all=true').set('CSRF-Token', adminCsrf).expect(200);
            expect(delAll.body.deletedCount).toBe(4);
            expect(await GoodbyeVisit.countDocuments({})).toBe(0);
        });

        it('supports admin import/export of Q&As, single-question edit, reset, and before/after login messages', async () => {
            jest.useFakeTimers({
                doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'hrtime', 'performance']
            });
            try {
                // Inside 11:00 PM – 6:30 AM IST reading window so Q1 can be opened live
                jest.setSystemTime(new Date('2026-12-25T20:00:00.000Z'));

                // Unauthenticated blocked
                await request(app).get('/api/goodbye/admin/content/export').expect(401);

            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);
            const adminCsrf = await getCsrf(adminAgent);

            // 1. Update Before-Login, After-Login, and Reader Note messages
            await adminAgent.put('/api/goodbye/admin/content/messages')
                .set('CSRF-Token', adminCsrf)
                .send({
                    preLoginMessage: 'Welcome before login custom text.',
                    postLoginMessage: 'Please answer all questions same to me.',
                    readerNoteMessage: 'Custom reader request before every answer.'
                })
                .expect(200);

            // Pre-login /goodbye shows preLoginMessage and NEVER leaks postLoginMessage
            const gate = await request(app).get('/goodbye').expect(200);
            expect(gate.text).toContain('Welcome before login custom text.');
            expect(gate.text).not.toContain('Please answer all questions same to me.');

            // 2. Export Q&A JSON
            const expRes = await adminAgent.get('/api/goodbye/admin/content/export').expect(200);
            const exported = JSON.parse(expRes.text);
            expect(exported.questions.length).toBe(100);
            expect(exported.messages.postLoginMessage).toBe('Please answer all questions same to me.');

            // 3. Import updated Q1 + message
            await adminAgent.post('/api/goodbye/admin/content/import')
                .set('CSRF-Token', adminCsrf)
                .send({
                    questions: [
                        {
                            num: 1,
                            question: 'Updated imported question one?',
                            answer: ['Updated imported answer paragraph one.', 'Second paragraph.']
                        }
                    ]
                })
                .expect(200);

            // Verify DOB login sees postLoginMessage, imported Q1, imported answer, and custom readerNoteMessage
            const visitor = request.agent(app);
            const vRes = await verifyDob(visitor, '2000-01-15');
            expect(vRes.status).toBe(200);

            const lib = await visitor.get('/goodbye/questions').expect(200);
            expect(lib.text).toContain('Please answer all questions same to me.');
            expect(lib.text).toContain('Updated imported question one?');

            const q1 = await visitor.get('/goodbye/question/1').expect(200);
            expect(q1.text).toContain('Custom reader request before every answer.');
            expect(q1.text).toContain('Updated imported answer paragraph one.');

            // 4. Single question edit
            await adminAgent.put('/api/goodbye/admin/content/questions/1')
                .set('CSRF-Token', adminCsrf)
                .send({
                    question: 'Edited directly in admin?',
                    answer: 'Edited paragraph A.\n\nEdited paragraph B.'
                })
                .expect(200);

            const q1Edited = await visitor.get('/goodbye/question/1').expect(200);
            expect(q1Edited.text).toContain('Edited directly in admin?');
            expect(q1Edited.text).toContain('Edited paragraph B.');

            // 5. Reset restores original verbatim default Q1
            await adminAgent.post('/api/goodbye/admin/content/reset')
                .set('CSRF-Token', adminCsrf)
                .send({ resetMessages: false })
                .expect(200);

            const q1Reset = await visitor.get('/goodbye/question/1').expect(200);
            expect(q1Reset.text).toContain('What did I really like about you?');
            expect(q1Reset.text).toContain('Your presence, your conversations');
            } finally {
                jest.useRealTimers();
            }
        });
    });
});
