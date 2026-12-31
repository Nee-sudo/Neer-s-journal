process.env.GOODBYE_ACCESS_DOB = '2000-01-15';
process.env.GOODBYE_RELEASE_TIMEZONE = 'Asia/Kolkata';

const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const GoodbyeVisit = require('../models/goodbyeVisit');
const GoodbyeComment = require('../models/goodbyeComment');
const GoodbyeReadingProgress = require('../models/goodbyeReadingProgress');
const GoodbyeAnalyticsConfig = require('../models/goodbyeAnalyticsConfig');
const GoodbyeEvidence = require('../models/goodbyeEvidence');
const GoodbyeDpPhoto = require('../models/goodbyeDpPhoto');
const { isMinutesInWindow, resolveActiveDp } = require('../services/goodbyeDpService');
const {
    escapeCsvCell,
    parseAsnAndOrg,
    normalizeBrowserCategory,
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

async function verifyDob(agent, dob = '2000-01-15', username = 'TestReader') {
    const csrf = await getCsrf(agent);
    return agent.post('/api/goodbye/verify')
        .set('CSRF-Token', csrf)
        .send({ dob, username });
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
        await GoodbyeEvidence.deleteMany({});
        await GoodbyeDpPhoto.deleteMany({});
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
            expect(sNextNight.statuses[0].unlocked).toBe(true);
            expect(sNextNight.statuses[0].relocked).toBe(false);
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
            expect(sQ3Open.statuses[1].unlocked).toBe(true);
            expect(sQ3Open.statuses[1].relocked).toBe(false);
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

                // 6. Correct DOB verifies session, tracks successful DOB login using trusted ingress (ignores spoofed body clientPublicIp)
                const goodCsrf = await getCsrf(agent);
                const goodRes = await agent.post('/api/goodbye/verify')
                    .set('CSRF-Token', goodCsrf)
                    .set('X-Forwarded-For', '103.21.244.88')
                    .set('x-vercel-ip-country', 'IN')
                    .set('x-vercel-ip-city', 'Bengaluru')
                    .send({ username: 'VisitorOne', dob: '2000-01-15', clientPublicIp: '198.51.100.250' });
                expect(goodRes.status).toBe(200);
                expect(goodRes.body.verified).toBe(true);
                expect(goodRes.body.readerUsername).toBe('VisitorOne');
                expect(goodRes.body.needsLocationPrompt).toBe(true);
                expect(goodRes.body.redirectUrl).toBe('/goodbye/questions');

                const loginVisits = await GoodbyeVisit.find({ loginStatus: 'logged_in' });
                expect(loginVisits.length).toBe(1);
                expect(loginVisits[0].username).toBe('VisitorOne');
                expect(loginVisits[0].pagesVisited).toContain('/goodbye/login-success');
                expect(loginVisits[0].truncatedIp).toBe('103.21.244.0/24');
                expect(JSON.stringify(loginVisits[0])).not.toContain('103.21.244.88');
                expect(JSON.stringify(loginVisits[0])).not.toContain('198.51.100');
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

                // Q1 is already marked as read by default, and read questions stay unlocked during 11:00 PM – 6:30 AM
                const q1DefaultRead = await agent.get('/goodbye/question/1').expect(200);
                expect(q1DefaultRead.text).toContain('Your presence, your conversations');

                // Reading Q2 also works immediately during the 11:00 PM – 6:30 AM window
                const q2 = await agent.get('/goodbye/question/2').expect(200);
                expect(q2.text).toContain('make me forget everything happening around me');
                expect(q2.text).toContain('A Personal Request Before You Read');
                expect(q2.text).toContain('Reflection Notes');
                expect(q2.text).not.toContain('Weak Curiosity');
                expect(q2.text).not.toMatch(/\/\s*100\b/);
                expect(q2.text).not.toContain('Question 02');

                // 7. Skipping straight to Q3 or Q50 is strictly denied (403, ZERO answer text leaked)
                const q3 = await agent.get('/goodbye/question/3').expect(403);
                expect(q3.text).toContain('This answer is not yet available');
                expect(q3.text).not.toContain('forget how much we laughed');

                const q50 = await agent.get('/goodbye/question/50').expect(403);
                expect(q50.text).toContain('This answer is not yet available');
                expect(q50.text).not.toContain('someone I no longer speak to');

                // Advance clock past 6:30 AM IST -> ALL read questions (Q1 & Q2) lock outside the 11:00 PM – 6:30 AM window (403, ZERO answer text leaked)
                jest.setSystemTime(new Date('2026-12-26T01:30:00.000Z')); // 07:00 AM IST
                const q1DayLocked = await agent.get('/goodbye/question/1').expect(403);
                expect(q1DayLocked.text).toContain('reopen between');
                expect(q1DayLocked.text).not.toContain('Your presence, your conversations');
                const q2Relocked = await agent.get('/goodbye/question/2').expect(403);
                expect(q2Relocked.text).toContain('reopen between');
                expect(q2Relocked.text).not.toContain('make me forget everything happening around me');

                // Advance clock to next night 01:00 AM IST -> read questions (Q1 & Q2) REOPEN, and Q3 UNLOCKS!
                jest.setSystemTime(new Date('2026-12-26T19:30:00.000Z')); // 2026-12-27 01:00 AM IST
                await agent.get('/goodbye/question/1').expect(200);
                await agent.get('/goodbye/question/2').expect(200);
                const q3Unlocked = await agent.get('/goodbye/question/3').expect(200);
                expect(q3Unlocked.text).toContain('forget how much we laughed');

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
                .send({ username: 'TokyoVisitor', dob: '2000-01-15' });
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
        it('requires username on DOB login, asks optional location once, persists progress across sessions per username, and lets admin mark Q1 read', async () => {
            jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
            try {
                // 11:30 PM IST on June 15 (reading window open)
                jest.setSystemTime(new Date('2026-06-15T18:00:00.000Z'));

                const alice1 = request.agent(app);
                // Missing username rejected
                const noUser = await verifyDob(alice1, '2000-01-15', '');
                expect(noUser.status).toBe(400);

                // First login for Alice asks for optional location
                const aLogin1 = await verifyDob(alice1, '2000-01-15', 'Alice');
                expect(aLogin1.status).toBe(200);
                expect(aLogin1.body.isReturningReader).toBe(false);
                expect(aLogin1.body.needsLocationPrompt).toBe(true);

                // Alice saves optional location once
                const aCsrf = await getCsrf(alice1);
                const locRes = await alice1.post('/api/goodbye/location')
                    .set('CSRF-Token', aCsrf)
                    .send({ status: 'granted', latitude: 41.2995, longitude: 69.2401, accuracy: 25 })
                    .expect(200);
                expect(locRes.body.status).toBe('granted');

                // Alice starts with Q1 already marked read (re-readable during 11 PM – 6:30 AM) and Q2 unlocked right away
                await alice1.get('/goodbye/question/1').expect(200);
                await alice1.get('/goodbye/question/2').expect(200);

                // Bob logs in with the SAME DOB but different username -> separate progress starting at Q2 (Q1 already read by default)
                const bob = request.agent(app);
                const bLogin = await verifyDob(bob, '2000-01-15', 'Bob');
                expect(bLogin.status).toBe(200);
                expect(bLogin.body.needsLocationPrompt).toBe(true);
                expect(bLogin.body.questionsReadCount).toBe(1);
                // Bob skips optional location
                const bCsrf = await getCsrf(bob);
                await bob.post('/api/goodbye/location')
                    .set('CSRF-Token', bCsrf)
                    .send({ status: 'skipped' })
                    .expect(200);
                // Bob starts independently at Q2 (Q3 still locked for Bob)
                await bob.get('/goodbye/question/2').expect(200);
                await bob.get('/goodbye/question/3').expect(403);

                // Next night (11:30 PM IST on June 16) in a brand-new browser session (cookies cleared / >24h later):
                // Alice enters her username ("alice" case-insensitive) + DOB -> resumes right where she left off (Q1 & Q2 re-readable during window, Q3 unlocked, no repeat location prompt!)
                jest.setSystemTime(new Date('2026-06-16T18:00:00.000Z'));
                const alice2 = request.agent(app);
                const aLogin2 = await verifyDob(alice2, '2000-01-15', 'alice');
                expect(aLogin2.status).toBe(200);
                expect(aLogin2.body.isReturningReader).toBe(true);
                expect(aLogin2.body.needsLocationPrompt).toBe(false);
                expect(aLogin2.body.questionsReadCount).toBe(2);
                await alice2.get('/goodbye/question/1').expect(200);
                await alice2.get('/goodbye/question/2').expect(200);
                await alice2.get('/goodbye/question/3').expect(200);

                // New reader Charlie starts with Q1 already read by default; Admin can mark Q2 read or unmark Q1
                const charlie = request.agent(app);
                await verifyDob(charlie, '2000-01-15', 'Charlie');

                const adminAgent = request.agent(app);
                await loginAsAdmin(adminAgent);
                const adminCsrf = await getCsrf(adminAgent);

                const combinedRes = await adminAgent.get('/api/goodbye/admin/combined').expect(200);
                const aliceAdmin = combinedRes.body.records.find(r => r.username === 'Alice');
                const bobAdmin = combinedRes.body.records.find(r => r.username === 'Bob');
                const charlieAdmin = combinedRes.body.records.find(r => r.username === 'Charlie');
                expect(aliceAdmin).toBeDefined();
                expect(aliceAdmin.readingProgress.loginCount).toBe(2);
                expect(aliceAdmin.readingProgress.locationStatus).toBe('granted');
                expect(aliceAdmin.readingProgress.locationCoords.latitude).toBeCloseTo(41.2995, 3);
                expect(aliceAdmin.readingProgress.questionsRead.map(r => r.num)).toEqual([1, 2, 3]);
                expect(bobAdmin.readingProgress.locationStatus).toBe('skipped');
                expect(charlieAdmin.readingProgress.questionsRead.map(r => r.num)).toEqual([1]);

                // Admin marks Q2 read for Charlie
                const markRes = await adminAgent.post(`/api/goodbye/admin/reading-progress/${charlieAdmin.readingProgress._id}/questions`)
                    .set('CSRF-Token', adminCsrf)
                    .send({ num: 2, action: 'mark_read' })
                    .expect(200);
                expect(markRes.body.record.questionsRead.map(r => r.num)).toEqual([1, 2]);

                // Admin unmarks Q1 for Charlie works too
                const unmarkRes = await adminAgent.post(`/api/goodbye/admin/reading-progress/${charlieAdmin.readingProgress._id}/questions`)
                    .set('CSRF-Token', adminCsrf)
                    .send({ num: 1, action: 'mark_unread' })
                    .expect(200);
                expect(unmarkRes.body.record.questionsRead.map(r => r.num)).toEqual([2]);
            } finally {
                jest.useRealTimers();
            }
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

            // 3. Import updated Q2 + message (visitors start at Q2 since Q1 is marked read by default)
            await adminAgent.post('/api/goodbye/admin/content/import')
                .set('CSRF-Token', adminCsrf)
                .send({
                    questions: [
                        {
                            num: 2,
                            question: 'Updated imported question two?',
                            answer: ['Updated imported answer paragraph one.', 'Second paragraph.']
                        }
                    ]
                })
                .expect(200);

            // Verify DOB login sees postLoginMessage, imported Q2, imported answer, and custom readerNoteMessage
            const visitor = request.agent(app);
            const vRes = await verifyDob(visitor, '2000-01-15');
            expect(vRes.status).toBe(200);

            const lib = await visitor.get('/goodbye/questions').expect(200);
            expect(lib.text).toContain('Please answer all questions same to me.');
            expect(lib.text).toContain('Updated imported question two?');

            const q2 = await visitor.get('/goodbye/question/2').expect(200);
            expect(q2.text).toContain('Custom reader request before every answer.');
            expect(q2.text).toContain('Updated imported answer paragraph one.');

            // 4. Single question edit
            await adminAgent.put('/api/goodbye/admin/content/questions/2')
                .set('CSRF-Token', adminCsrf)
                .send({
                    question: 'Edited directly in admin?',
                    answer: 'Edited paragraph A.\n\nEdited paragraph B.'
                })
                .expect(200);

            const q2Edited = await visitor.get('/goodbye/question/2').expect(200);
            expect(q2Edited.text).toContain('Edited directly in admin?');
            expect(q2Edited.text).toContain('Edited paragraph B.');

            // 5. Reset restores original verbatim default Q2
            await adminAgent.post('/api/goodbye/admin/content/reset')
                .set('CSRF-Token', adminCsrf)
                .send({ resetMessages: false })
                .expect(200);

            const q2Reset = await visitor.get('/goodbye/question/2').expect(200);
            expect(q2Reset.text).toContain('What was my favourite thing about you?');
            expect(q2Reset.text).toContain('make me forget everything happening around me');
            } finally {
                jest.useRealTimers();
            }
        });

        it('supports importing question 101+ with safe links answers, reporting skipped items, reading, editing, and commenting', async () => {
            jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
            jest.setSystemTime(new Date('2026-06-15T18:00:00.000Z')); // 11:30 PM IST (inside reading window)
            try {
                const adminAgent = request.agent(app);
                await loginAsAdmin(adminAgent);
                const adminCsrf = await getCsrf(adminAgent);

                // Import Q101 with links + an invalid item to verify skipped reporting
                const importRes = await adminAgent.post('/api/goodbye/admin/content/import')
                    .set('CSRF-Token', adminCsrf)
                    .send({
                        questions: [
                            {
                                num: 101,
                                chapterNumber: 9,
                                chapterTitle: 'The Last Question',
                                question: 'Who is right and who is wrong?',
                                answer: [
                                    {
                                        links: [
                                            { link: 'https://www.instagram.com/reels/Dg_8XYrIZms/', text: 'Video link' },
                                            { link: 'https://drive.google.com/file/d/1mVPIvyWzOnvCntW4iDplNT815s-OB39F/view?usp=sharing', text: 'Conversation link' },
                                            { link: 'javascript:alert(1)', text: 'Bad link' }
                                        ]
                                    }
                                ]
                            },
                            {
                                num: 0,
                                question: 'Invalid question number',
                                answer: ['Should be skipped']
                            }
                        ]
                    })
                    .expect(200);

                expect(importRes.body.importedCount).toBe(1);
                expect(importRes.body.skippedCount).toBe(1);
                expect(importRes.body.success).toContain('Skipped 1');
                expect(importRes.body.questions.length).toBe(101);

                const q101Admin = importRes.body.questions.find(q => q.num === 101);
                expect(q101Admin).toBeDefined();
                expect(q101Admin.answer).toEqual([
                    {
                        links: [
                            { link: 'https://www.instagram.com/reels/Dg_8XYrIZms/', text: 'Video link' },
                            { link: 'https://drive.google.com/file/d/1mVPIvyWzOnvCntW4iDplNT815s-OB39F/view?usp=sharing', text: 'Conversation link' }
                        ]
                    }
                ]);

                // Export includes Q101 with its links array
                const expRes = await adminAgent.get('/api/goodbye/admin/content/export').expect(200);
                const exported = JSON.parse(expRes.text);
                expect(exported.questions.length).toBe(101);
                expect(exported.questions.find(q => q.num === 101)).toBeDefined();

                // Admin dashboard page shows dynamic 101 count on both badges
                const adminHtml = await adminAgent.get('/goodbye/admin').expect(200);
                expect(adminHtml.text).toContain('id="sideQuestionsCount">101<');
                expect(adminHtml.text).toContain('id="sideAnswersCount">101<');

                // Visitor sees Q101 in library & API
                const visitor = request.agent(app);
                const vRes = await verifyDob(visitor, '2000-01-15');
                expect(vRes.status).toBe(200);
                const lib = await visitor.get('/goodbye/questions').expect(200);
                expect(lib.text).toContain('Who is right and who is wrong?');
                const apiRes = await visitor.get('/api/goodbye/questions').expect(200);
                expect(apiRes.body.questions.length).toBe(101);

                // Seed progress reading Q1..Q100 previously so Q101 is unlocked right now
                const existingProgress = await GoodbyeReadingProgress.findOne({});
                const reads = [];
                const yesterday = new Date('2026-06-14T18:00:00.000Z');
                for (let i = 1; i <= 100; i++) {
                    reads.push({ num: i, readAt: yesterday });
                }
                if (existingProgress) {
                    await GoodbyeReadingProgress.findOneAndUpdate(
                        { visitorKey: existingProgress.visitorKey },
                        { $set: { questionsRead: reads } },
                        { new: true }
                    );
                } else {
                    await visitor.get('/goodbye/question/1').expect(200);
                    const created = await GoodbyeReadingProgress.findOne({});
                    await GoodbyeReadingProgress.findOneAndUpdate(
                        { visitorKey: created.visitorKey },
                        { $set: { questionsRead: reads } },
                        { new: true }
                    );
                }

                // Q101 reader renders clickable safe links and NOT [object Object] or javascript:
                const q101Res = await visitor.get('/goodbye/question/101').expect(200);
                expect(q101Res.text).toContain('href="https://www.instagram.com/reels/Dg_8XYrIZms/"');
                expect(q101Res.text).toContain('Video link');
                expect(q101Res.text).toContain('Conversation link');
                expect(q101Res.text).toContain('rel="noopener noreferrer"');
                expect(q101Res.text).not.toContain('[object Object]');
                expect(q101Res.text).not.toContain('javascript:alert');

                // Commenting on Q101 succeeds (no max:100 schema error)
                const vCsrf = await getCsrf(visitor);
                const cRes = await visitor.post('/api/goodbye/comments')
                    .set('CSRF-Token', vCsrf)
                    .send({ authorName: 'Tester', message: 'Note on question 101.', questionNum: 101 })
                    .expect(201);
                expect(cRes.body.comment.questionNum).toBe(101);

                // Admin single-question edit with markdown links block preserves { links } structure
                const editRes = await adminAgent.put('/api/goodbye/admin/content/questions/101')
                    .set('CSRF-Token', adminCsrf)
                    .send({
                        question: 'Updated Q101?',
                        answer: '[Video link](https://www.instagram.com/reels/Dg_8XYrIZms/)\n[Conversation link](https://drive.google.com/file/d/1mVPIvyWzOnvCntW4iDplNT815s-OB39F/view?usp=sharing)'
                    })
                    .expect(200);
                expect(editRes.body.question.answer).toEqual([
                    {
                        links: [
                            { link: 'https://www.instagram.com/reels/Dg_8XYrIZms/', text: 'Video link' },
                            { link: 'https://drive.google.com/file/d/1mVPIvyWzOnvCntW4iDplNT815s-OB39F/view?usp=sharing', text: 'Conversation link' }
                        ]
                    }
                ]);
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('Forensic Geographic Analytics, Conflicts, Exports & Evidence Holds', () => {
        it('escapes CSV formula injection and parses verified ASN/ISP and browser categories', () => {
            expect(escapeCsvCell('=CMD|\' /C calc\'!A0')).toBe('"\'=CMD|\' /C calc\'!A0"');
            expect(escapeCsvCell('+SUM(A1:A2)')).toBe('"\'+SUM(A1:A2)"');
            expect(escapeCsvCell('@evil')).toBe('"\'@evil"');
            expect(escapeCsvCell('safe "value"')).toBe('"safe ""value"""');
            expect(parseAsnAndOrg('AS28910 Uztelecom JSC')).toEqual({ asn: 'AS28910', ispOrg: 'Uztelecom JSC' });
            expect(parseAsnAndOrg('Example Telecom', 'AS12345')).toEqual({ asn: 'AS12345', ispOrg: 'Example Telecom' });
            expect(parseAsnAndOrg(null, null)).toEqual({ asn: null, ispOrg: null });
            expect(normalizeBrowserCategory('Chrome')).toBe('Chrome');
            expect(normalizeBrowserCategory('Opera')).toBe('Other');
            expect(normalizeBrowserCategory(null)).toBe('Unknown');
        });

        it('enforces admin RBAC on all new forensic, evidence, network, and privacy endpoints', async () => {
            await request(app).get('/api/goodbye/admin/evidence').expect(401);
            await request(app).get('/api/goodbye/admin/privacy/history').expect(401);
            await request(app).get('/api/goodbye/admin/analytics/networks/compare?ranges=144.124.192.0/24').expect(401);
            await request(app).get('/api/goodbye/admin/analytics/sessions/sr_test').expect(401);
            await request(app).get('/api/goodbye/admin/analytics/export?format=csv').expect(401);

            const userAgent = request.agent(app);
            const suffix = Date.now() + 9;
            const csrf = await getCsrf(userAgent);
            await userAgent.post('/signup').send({
                _csrf: csrf,
                username: `nonadmin_${suffix}`,
                email: `nonadmin_${suffix}@example.com`,
                password: 'Password123',
                confirmPassword: 'Password123'
            }).expect(302);

            await userAgent.get('/api/goodbye/admin/evidence').expect(403);
            await userAgent.get('/api/goodbye/admin/privacy/history').expect(403);
            await userAgent.get('/api/goodbye/admin/analytics/networks/compare?ranges=144.124.192.0/24').expect(403);
            await userAgent.post('/api/goodbye/admin/evidence/holds').set('CSRF-Token', csrf).send({ reason: 'test' }).expect(403);
        });

        it('surfaces conflicting Tashkent vs Andijan geolocation estimates, supports range comparison, KPIs, and period deltas', async () => {
            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);

            const now = Date.now();
            const dayMs = 24 * 60 * 60 * 1000;

            await GoodbyeVisit.create([
                {
                    visitorHash: 'h1',
                    visitorKey: 'sk_uz1',
                    sessionRef: 'sr_uzbek_01',
                    isReturningSession: false,
                    truncatedIp: '144.124.192.0/24',
                    networkRange: '144.124.192.0/24',
                    ipVersion: 'IPv4',
                    ispOrg: 'Uztelecom',
                    asn: 'AS28910',
                    country: 'Uzbekistan',
                    countryCode: 'UZ',
                    region: 'Tashkent',
                    city: 'Tashkent',
                    geoSource: 'ipinfo',
                    deviceType: 'desktop',
                    browserType: 'Chrome',
                    loginStatus: 'guest',
                    requestPath: '/goodbye',
                    httpStatus: 200,
                    visitedAt: new Date(now - 2 * dayMs)
                },
                {
                    visitorHash: 'h2',
                    visitorKey: 'sk_uz1',
                    sessionRef: 'sr_uzbek_01',
                    isReturningSession: true,
                    truncatedIp: '144.124.192.0/24',
                    networkRange: '144.124.192.0/24',
                    ipVersion: 'IPv4',
                    ispOrg: 'Uztelecom',
                    asn: 'AS28910',
                    country: 'Uzbekistan',
                    countryCode: 'UZ',
                    region: 'Andijan Region',
                    city: 'Andijan',
                    geoSource: 'ipapi',
                    deviceType: 'desktop',
                    browserType: 'Chrome',
                    loginStatus: 'logged_in',
                    username: 'DOB Verified',
                    requestPath: '/goodbye/login-success',
                    httpStatus: 200,
                    visitedAt: new Date(now - 1 * dayMs)
                },
                {
                    visitorHash: 'h3',
                    visitorKey: 'sk_uz2',
                    sessionRef: 'sr_uzbek_02',
                    isReturningSession: false,
                    truncatedIp: '213.230.78.0/24',
                    networkRange: '213.230.78.0/24',
                    ipVersion: 'IPv4',
                    country: 'Uzbekistan',
                    countryCode: 'UZ',
                    region: 'Tashkent',
                    city: 'Tashkent',
                    geoSource: 'headers',
                    deviceType: 'mobile',
                    browserType: 'Safari',
                    loginStatus: 'guest',
                    requestPath: '/goodbye',
                    httpStatus: 200,
                    visitedAt: new Date(now - 12 * dayMs) // previous 7-day period
                }
            ]);

            const res = await adminAgent.get('/api/goodbye/admin/analytics?days=7').expect(200);
            expect(res.body.summary.totalVisits).toBe(2);
            expect(res.body.summary.uniqueBrowserSessions).toBe(1);
            expect(res.body.summary.returningSessions).toBe(1);
            expect(res.body.summary.loggedInVisits).toBe(1);
            expect(res.body.summary.guestVisits).toBe(1);
            expect(res.body.comparisons.available).toBe(true);
            expect(res.body.comparisons.totalVisits.previous).toBe(1);

            // Conflicting Tashkent vs Andijan MUST be surfaced, never silently merged
            expect(res.body.geoConflicts.length).toBeGreaterThanOrEqual(1);
            const netConflict = res.body.geoConflicts.find(c => c.key === '144.124.192.0/24');
            expect(netConflict).toBeDefined();
            const labels = netConflict.distinctLocations.map(l => l.label).join(' ');
            expect(labels).toContain('Tashkent');
            expect(labels).toContain('Andijan');

            // Guest-to-auth transition captured in session correlation
            expect(res.body.sessions[0].guestToAuthTransition).toBe(true);
            expect(res.body.sessions[0].browserConsistency).toBe('Consistent');

            // Session timeline endpoint
            const st = await adminAgent.get('/api/goodbye/admin/analytics/sessions/sr_uzbek_01').expect(200);
            expect(st.body.eventCount).toBe(2);
            expect(st.body.conflicts.length).toBeGreaterThanOrEqual(1);

            // Network range comparison endpoint
            const cmp = await adminAgent.get('/api/goodbye/admin/analytics/networks/compare?ranges=144.124.192.0/24,144.124.193.0/24,213.230.78.0/24').expect(200);
            expect(cmp.body.ranges.length).toBe(3);
            expect(cmp.body.ranges.find(r => r.networkRef === '144.124.192.0/24').requestCount).toBe(2);
            expect(cmp.body.ranges.find(r => r.networkRef === '144.124.193.0/24').requestCount).toBe(0);
            expect(cmp.body.ranges.find(r => r.networkRef === '213.230.78.0/24').requestCount).toBe(1);

            // Dashboard HTML renders all upgraded forensic sections
            const html = await adminAgent.get('/goodbye/admin').expect(200);
            expect(html.text).toContain('Forensic Accuracy Notice');
            expect(html.text).toContain('Evidence &amp; Integrity');
            expect(html.text).toContain('Network Analytics');
            expect(html.text).toContain('Session Correlation');
            expect(html.text).toContain('Visit Timeline');
            expect(html.text).toContain('worldMapSvg');
        });

        it('creates JSON/CSV evidence exports with SHA-256 verification and protects held records from purge & deletion', async () => {
            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);
            const csrf = await getCsrf(adminAgent);

            const oldDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
            const heldVisit = await GoodbyeVisit.create({
                visitorHash: 'ev1',
                visitorKey: 'sk_ev1',
                sessionRef: 'sr_ev1',
                truncatedIp: '213.230.78.0/24',
                country: 'Uzbekistan',
                countryCode: 'UZ',
                region: '=SUM(1+1)',
                city: 'Tashkent',
                deviceType: 'desktop',
                browserType: 'Firefox',
                visitedAt: oldDate
            });
            const unheldOldVisit = await GoodbyeVisit.create({
                visitorHash: 'ev2',
                visitorKey: 'sk_ev2',
                sessionRef: 'sr_ev2',
                truncatedIp: '144.124.193.0/24',
                country: 'India',
                countryCode: 'IN',
                deviceType: 'mobile',
                browserType: 'Chrome',
                visitedAt: oldDate
            });

            // 1. Export CSV & verify formula neutralization + SHA-256 manifest
            const csvRes = await adminAgent.get('/api/goodbye/admin/analytics/export?format=csv').expect(200);
            expect(csvRes.headers['content-type']).toContain('text/csv');
            const evId = csvRes.headers['x-evidence-id'];
            const evHash = csvRes.headers['x-evidence-sha256'];
            expect(evId).toMatch(/^EVD-/);
            expect(evHash).toMatch(/^[a-f0-9]{64}$/);
            expect(csvRes.text).toContain('"\'=SUM(1+1)"');

            // 2. Verify hash match & mismatch
            const okVerify = await adminAgent.post('/api/goodbye/admin/evidence/verify')
                .set('CSRF-Token', csrf)
                .send({ evidenceId: evId, fileContent: csvRes.text })
                .expect(200);
            expect(okVerify.body.verified).toBe(true);

            const badVerify = await adminAgent.post('/api/goodbye/admin/evidence/verify')
                .set('CSRF-Token', csrf)
                .send({ evidenceId: evId, fileContent: csvRes.text + 'tampered' })
                .expect(200);
            expect(badVerify.body.verified).toBe(false);

            // 3. Place preservation hold on old Uzbek record
            const holdRes = await adminAgent.post('/api/goodbye/admin/evidence/holds')
                .set('CSRF-Token', csrf)
                .send({ visitIds: [String(heldVisit._id)], reason: 'Preserving historical record for review' })
                .expect(201);
            const holdId = holdRes.body.hold.evidenceId;

            // 4. Single delete returns 409 Conflict on held record
            await adminAgent.delete(`/api/goodbye/admin/analytics/visits/${heldVisit._id}`)
                .set('CSRF-Token', csrf)
                .expect(409);

            // 5. Ordinary retention purge removes unheld old record, SKIPS held record!
            const purgeRes = await adminAgent.post('/api/goodbye/admin/analytics/purge-expired')
                .set('CSRF-Token', csrf)
                .expect(200);
            expect(purgeRes.body.purgedCount).toBe(1);
            expect(purgeRes.body.skippedHeldCount).toBe(1);
            expect(await GoodbyeVisit.countDocuments({})).toBe(1);
            expect(await GoodbyeVisit.findById(unheldOldVisit._id)).toBeNull();

            // 6. Bulk delete all=true skips held record too
            const bulkRes = await adminAgent.delete('/api/goodbye/admin/analytics?all=true')
                .set('CSRF-Token', csrf)
                .expect(200);
            expect(bulkRes.body.deletedCount).toBe(0);
            expect(bulkRes.body.skippedHeldCount).toBe(1);

            // 7. Release hold -> record becomes deletable again
            await adminAgent.post(`/api/goodbye/admin/evidence/holds/${holdId}/release`)
                .set('CSRF-Token', csrf)
                .send({ releaseNote: 'Review finished.' })
                .expect(200);

            await adminAgent.delete(`/api/goodbye/admin/analytics/visits/${heldVisit._id}`)
                .set('CSRF-Token', csrf)
                .expect(200);
            expect(await GoodbyeVisit.countDocuments({})).toBe(0);

            // 8. Privacy audit history reflects exports and deletions from AuditLog
            const hist = await adminAgent.get('/api/goodbye/admin/privacy/history').expect(200);
            expect(hist.body.deletionHistory.length).toBeGreaterThanOrEqual(2);
            expect(hist.body.adminAccessHistory.length).toBeGreaterThanOrEqual(3);
            expect(hist.body.privacyStatus.rawIpStorage).toBe(false);
            expect(hist.body.privacyStatus.pseudonymizationActive).toBe(true);
        });
    });

    describe('Dynamic Goodbye DP Scheduler & Private Backend Photo Pool', () => {
        // Minimal valid 1x1 PNG buffers (different trailing chunks/colors so bytes & hashes differ)
        const PNG_A = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
        const PNG_B = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

        it('handles midnight-crossing time windows accurately', () => {
            expect(isMinutesInWindow(23 * 60 + 30, 23 * 60, 6 * 60 + 30)).toBe(true); // 23:30 inside 23:00-06:30
            expect(isMinutesInWindow(2 * 60, 23 * 60, 6 * 60 + 30)).toBe(true);       // 02:00 inside 23:00-06:30
            expect(isMinutesInWindow(6 * 60 + 30, 23 * 60, 6 * 60 + 30)).toBe(false); // 06:30 outside
            expect(isMinutesInWindow(12 * 60, 23 * 60, 6 * 60 + 30)).toBe(false);     // 12:00 outside
        });

        it('blocks unauthenticated and non-admin access to bulk DP photo pool and admin routes', async () => {
            await request(app).get('/api/goodbye/admin/dp').expect(401);
            await request(app).post('/api/goodbye/admin/dp/photos').expect(403); // CSRF first

            const userAgent = request.agent(app);
            const suffix = Date.now() + 21;
            const csrf = await getCsrf(userAgent);
            await userAgent.post('/signup').send({
                _csrf: csrf,
                username: `dpuser_${suffix}`,
                email: `dpuser_${suffix}@example.com`,
                password: 'Password123',
                confirmPassword: 'Password123'
            }).expect(302);

            await userAgent.get('/api/goodbye/admin/dp').expect(403);
            await userAgent.put('/api/goodbye/admin/dp/schedule').set('CSRF-Token', csrf).send({ enabled: true }).expect(403);

            // Public status endpoint exposes ONLY opaque versionTag (zero photo list or filenames)
            const status = await request(app).get('/api/goodbye/dp/status').expect(200);
            expect(Object.keys(status.body)).toEqual(['versionTag']);
            expect(status.body.versionTag).toBe('default');
        });

        it('bulk uploads photos to private MongoDB pool, serves ONLY the scheduled active DP, rotates dynamically, and cleans up on delete', async () => {
            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);
            const csrf = await getCsrf(adminAgent);

            // 1. Bulk upload 2 valid PNGs + 1 fake non-image buffer (fake rejected, 2 saved)
            const upRes = await adminAgent.post('/api/goodbye/admin/dp/photos')
                .set('CSRF-Token', csrf)
                .attach('photos', PNG_A, { filename: 'night-icon.png', contentType: 'image/png' })
                .attach('photos', PNG_B, { filename: 'day-icon.png', contentType: 'image/png' })
                .attach('photos', Buffer.from('not-an-image-at-all'), { filename: 'fake.png', contentType: 'image/png' })
                .expect(201);

            expect(upRes.body.uploaded.length).toBe(2);
            expect(upRes.body.rejected.length).toBe(1);
            const idNight = upRes.body.uploaded[0]._id;
            const idDay = upRes.body.uploaded[1]._id;

            // 2. Configure custom schedule slots in IST (night crosses midnight 23:00 -> 06:30) with hours/min/sec interval
            const schedRes = await adminAgent.put('/api/goodbye/admin/dp/schedule')
                .set('CSRF-Token', csrf)
                .send({
                    enabled: true,
                    mode: 'schedule_then_rotate',
                    timezone: 'Asia/Kolkata',
                    rotateHours: 1,
                    rotateMinutes: 15,
                    rotateSeconds: 30,
                    rotateOrder: 'sequential',
                    defaultPhotoId: idDay,
                    slots: [
                        { label: 'Night DP', startTime: '23:00', endTime: '06:30', days: [], photoIds: [idNight], enabled: true },
                        { label: 'Day DP', startTime: '06:30', endTime: '23:00', days: [], photoIds: [idDay], enabled: true }
                    ]
                })
                .expect(200);
            expect(schedRes.body.schedule.rotateIntervalSeconds).toBe(4530);
            expect(schedRes.body.schedule.rotateHours).toBe(1);
            expect(schedRes.body.schedule.rotateMinutes).toBe(15);
            expect(schedRes.body.schedule.rotateSeconds).toBe(30);

            // 3. Verify backend resolver picks Night photo at 01:30 IST and Day photo at 12:00 IST
            const nightActive = await resolveActiveDp(new Date('2026-12-25T20:00:00.000Z'), { includeData: true }); // 01:30 IST
            expect(nightActive.source).toBe('photo');
            expect(nightActive.photoId).toBe(idNight);
            expect(nightActive.matchedSlotLabel).toBe('Night DP');

            const dayActive = await resolveActiveDp(new Date('2026-12-26T06:30:00.000Z'), { includeData: true }); // 12:00 IST
            expect(dayActive.source).toBe('photo');
            expect(dayActive.photoId).toBe(idDay);
            expect(dayActive.matchedSlotLabel).toBe('Day DP');

            // 4. Public /goodbye/dp serves binary image bytes with no-store & opaque version header (no bulk metadata!)
            const dpRes = await request(app)
                .get('/goodbye/dp')
                .expect(200);
            expect(dpRes.headers['content-type']).toContain('image/png');
            expect(dpRes.headers['cache-control']).toContain('no-store');
            expect(dpRes.headers['x-goodbye-dp-version']).toMatch(/^[a-f0-9]{12}$/);

            // 5. Public status leaks ONLY opaque versionTag + nextChangeInMs timing hint (zero IDs/filenames/counts)
            const st = await request(app).get('/api/goodbye/dp/status').expect(200);
            expect(st.body.versionTag).toBe(dpRes.headers['x-goodbye-dp-version']);
            expect(typeof st.body.nextChangeInMs).toBe('number');
            expect(Object.keys(st.body).sort()).toEqual(['nextChangeInMs', 'versionTag']);

            // 6. Public /goodbye HTML references ONLY /goodbye/dp (never bulk IDs or filenames)
            const gateHtml = await request(app).get('/goodbye').expect(200);
            expect(gateHtml.text).toContain('/goodbye/dp');
            expect(gateHtml.text).not.toContain('night-icon');
            expect(gateHtml.text).not.toContain('day-icon');
            expect(gateHtml.text).not.toContain(idNight);
            expect(gateHtml.text).not.toContain(idDay);

            // 7. Deleting a photo removes it from both DB and schedule slots
            await adminAgent.delete(`/api/goodbye/admin/dp/photos/${idNight}`)
                .set('CSRF-Token', csrf)
                .expect(200);
            const afterDel = await adminAgent.get('/api/goodbye/admin/dp').expect(200);
            expect(afterDel.body.photos.length).toBe(1);
            expect(afterDel.body.schedule.slots[0].photoIds).toEqual([]);
        });
    });

    describe('Bulk Delete Selected Visits (Preservation Hold Aware)', () => {
        it('deletes multiple selected visits at once, skips preservation-held records, and enforces RBAC', async () => {
            await request(app).post('/api/goodbye/admin/analytics/visits/bulk-delete').expect(403); // CSRF / unauth

            const adminAgent = request.agent(app);
            await loginAsAdmin(adminAgent);
            const csrf = await getCsrf(adminAgent);

            const v1 = await GoodbyeVisit.create({ visitorHash: 'h1', visitorKey: 'k1', country: 'India', countryCode: 'IN', truncatedIp: '49.37.251.0/24', preservationHold: false });
            const v2 = await GoodbyeVisit.create({ visitorHash: 'h2', visitorKey: 'k2', country: 'India', countryCode: 'IN', truncatedIp: '49.37.251.0/24', preservationHold: false });
            const vHeld = await GoodbyeVisit.create({ visitorHash: 'h3', visitorKey: 'k3', country: 'Uzbekistan', countryCode: 'UZ', truncatedIp: '213.230.79.0/24', preservationHold: true, holdId: 'HOLD-TEST' });
            const vKeep = await GoodbyeVisit.create({ visitorHash: 'h4', visitorKey: 'k4', country: 'Japan', countryCode: 'JP', truncatedIp: '133.242.1.0/24', preservationHold: false });

            // Empty list -> 400
            await adminAgent.post('/api/goodbye/admin/analytics/visits/bulk-delete')
                .set('CSRF-Token', csrf)
                .send({ visitIds: [] })
                .expect(400);

            // Admin page includes the new Delete Selected button
            const adminHtml = await adminAgent.get('/goodbye/admin').expect(200);
            expect(adminHtml.text).toContain('deleteSelectedBtn');
            expect(adminHtml.text).toContain('Delete Selected');

            // Only held selected -> 409
            const onlyHeld = await adminAgent.post('/api/goodbye/admin/analytics/visits/bulk-delete')
                .set('CSRF-Token', csrf)
                .send({ visitIds: [String(vHeld._id)] })
                .expect(409);
            expect(onlyHeld.body.skippedHeldCount).toBe(1);

            // Mix of deletable + held -> deletes 2, skips 1 held, leaves unselected untouched
            const res = await adminAgent.post('/api/goodbye/admin/analytics/visits/bulk-delete')
                .set('CSRF-Token', csrf)
                .send({ visitIds: [String(v1._id), String(v2._id), String(vHeld._id)] })
                .expect(200);

            expect(res.body.deletedCount).toBe(2);
            expect(res.body.skippedHeldCount).toBe(1);
            expect(await GoodbyeVisit.findById(v1._id)).toBeNull();
            expect(await GoodbyeVisit.findById(v2._id)).toBeNull();
            expect(await GoodbyeVisit.findById(vHeld._id)).not.toBeNull();
            expect(await GoodbyeVisit.findById(vKeep._id)).not.toBeNull();
        });
    });
});
