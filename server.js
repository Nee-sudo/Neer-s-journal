const express = require('express');
const fs = require('fs');
const ejs = require('ejs');
const path = require('path');
const mongoose = require('mongoose');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const csurf = require('csurf');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const cors = require('cors');
const sanitizeHtml = require('sanitize-html');
const multer = require('multer');
const crypto = require('crypto');
require('dotenv').config();
const dns = require('dns');
dns.setServers(['1.1.1.1', '8.8.8.8']);

const User = require('./models/user.js');
const NeersFriend = require('./models/neers-friend');
const Entry = require('./models/entry.js');
const AuditLog = require('./models/auditLog');
const InvitationRequest = require('./models/invitationRequest');
const emailService = require('./services/emailService');
const {
    Skill,
    Project,
    Study,
    Deadline,
    Activity,
    LanguageProgress,
    ProductivityLog
} = require('./models/adminData');

const { PERMISSIONS, ALL_PERMISSIONS, ROLES, DEFAULT_ROLE_PERMISSIONS } = require('./config/permissions');
const { isAuthenticated, requireVerifiedEmail, checkAccountStatus, authorize, logAuditAction, parseUserAgent } = require('./middleware/auth');
const { sanitizeMongoQuery, escapeRegExp, validatePasswordStrength } = require('./middleware/security');
const { installInMemoryAdapter, getMemoryCollection, enrichMockUser } = require('./services/inMemoryAdapter');
const { seedDemoSanctuaryData } = require('./services/demoSeeder');
const paymentService = require('./services/paymentService');

const createAuthRouter = require('./routes/authRoutes');
const createContentRouter = require('./routes/contentRoutes');
const createCheckoutRouter = require('./routes/checkoutRoutes');
const createDashboardRouter = require('./routes/dashboardRoutes');
const createAdminContentRouter = require('./routes/adminContentRoutes');
const createGoodbyeRouter = require('./routes/goodbyeRoutes');

// MongoDB Connection and Offline/Mock Fallback Configuration
mongoose.set('bufferCommands', false); // fail fast

const mongoURI = (process.env.NODE_ENV === 'test')
    ? (process.env.TEST_MONGO_URI || '')
    : process.env.MONGO_URI;
let useInMemory = !mongoURI;

const seedData = async () => {
    try {
        console.log('[Seeder] Running database seed and migration checks...');
        
        // 1. Seed / Migrate default admin neer_7007 as Super Admin with full permissions
        let neer = await User.findOne({ username: 'neer_7007' });
        if (!neer) {
            console.log('[Seeder] Registering default super admin user: neer_7007');
            neer = await new Promise((resolve) => {
                User.register(new User({
                    username: 'neer_7007',
                    email: 'neer_7007@neersjournal.local',
                    displayName: 'Neeraj Chauhan',
                    isAdmin: true,
                    role: ROLES.SUPER_ADMIN,
                    status: 'Active',
                    emailVerified: true,
                    membershipTier: 'premium',
                    permissions: ALL_PERMISSIONS,
                    approvedAt: new Date()
                }), 'neer_7007', (err, user) => {
                    if (err) {
                        console.error('[Seeder] Error registering seeded admin:', err);
                        resolve(null);
                    } else {
                        console.log('[Seeder] Successfully registered SuperAdmin neer_7007');
                        resolve(user);
                    }
                });
            });
        } else {
            let updated = false;
            if (!neer.isAdmin) { neer.isAdmin = true; updated = true; }
            if (neer.role !== ROLES.SUPER_ADMIN) { neer.role = ROLES.SUPER_ADMIN; updated = true; }
            if (neer.status !== 'Active') { neer.status = 'Active'; updated = true; }
            if (!neer.email) { neer.email = 'neer_7007@neersjournal.local'; updated = true; }
            if (neer.emailVerified !== true) { neer.emailVerified = true; updated = true; }
            if (!neer.membershipTier) { neer.membershipTier = 'premium'; updated = true; }
            if (!neer.permissions || neer.permissions.length === 0) { neer.permissions = ALL_PERMISSIONS; updated = true; }
            if (updated) {
                await neer.save();
                console.log('[Seeder] Migrated user neer_7007 with SuperAdmin role & permissions.');
            }
        }

        // 2. Migrate existing users with isAdmin: true -> SuperAdmin role
        const legacyAdmins = await User.find({ isAdmin: true, role: { $ne: ROLES.SUPER_ADMIN } });
        for (const adminUser of legacyAdmins) {
            adminUser.role = ROLES.SUPER_ADMIN;
            adminUser.status = 'Active';
            adminUser.emailVerified = true;
            adminUser.permissions = ALL_PERMISSIONS;
            await adminUser.save();
            console.log(`[Seeder] Migrated legacy admin ${adminUser.username} to SuperAdmin.`);
        }

        // 3. Migrate users without emails, roles, or emailVerified flags (backward compatible)
        const usersToUpdate = await User.find({
            $or: [
                { email: { $exists: false } },
                { role: { $exists: false } },
                { emailVerified: { $exists: false } }
            ]
        });
        for (const u of usersToUpdate) {
            if (!u.email) {
                u.email = `${u.username}@example.com`;
                const dup = await User.findOne({ email: u.email });
                if (dup) u.email = `${u.username}_${Date.now()}@example.com`;
            }
            if (!u.role) u.role = u.isAdmin ? ROLES.SUPER_ADMIN : ROLES.USER;
            if (!u.status) u.status = 'Active';
            if (typeof u.emailVerified !== 'boolean') u.emailVerified = true;
            if (!u.membershipTier) u.membershipTier = u.isAdmin ? 'premium' : 'registered';
            await u.save();
            console.log(`[Seeder] Migrated user ${u.username} schema fields.`);
        }

        // 4. Seed Skills if empty
        const skillCount = (await Skill.find({})).length;
        if (skillCount === 0) {
            console.log('[Seeder] Seeding default skills...');
            await Skill.insertMany([
                { name: 'Python from GeeksforGeeks', desc: 'Mastering fundamental algorithms, deep data structures, and asynchronous libraries.', progress: 85, icon: 'fa-python' },
                { name: 'Video Editing', desc: 'Exploring cinematic flow, color-grading tables, and narrative timing in Premiere & DaVinci.', progress: 70, icon: 'fa-video' },
                { name: 'Video Shooting', desc: 'Practicing structural lighting setup, depth-of-field manipulation, and manual camera rigs.', progress: 60, icon: 'fa-camera' }
            ]);
        }

        // 5. Seed Projects if empty
        const projectCount = (await Project.find({})).length;
        if (projectCount === 0) {
            console.log('[Seeder] Seeding default projects...');
            await Project.insertMany([
                { title: 'AI Knowledge Base', desc: 'A custom web interface designed to dynamically aggregate and suggest learning resources based on interactive student feedback.', progress: 30, date: new Date('2026-03-15'), icon: 'fa-laptop-code' },
                { title: 'Global Cultural Exchange', desc: 'An interactive community portal promoting direct international dialogues, native speech coaching, and cultural bridges.', progress: 20, date: new Date('2026-08-30'), icon: 'fa-globe-americas' },
                { title: 'Conversational DM Bot', desc: 'An automated intelligence tool structured to parse, categorize, and respond gracefully to social media messages.', progress: 80, date: new Date('2026-01-31'), icon: 'fa-robot' }
            ]);
        }

        // 6. Seed Study if empty
        const studyCount = (await Study.find({})).length;
        if (studyCount === 0) {
            console.log('[Seeder] Seeding default study focus items...');
            await Study.insertMany([
                { topic: 'Advanced Algorithms', status: 'In Progress' },
                { topic: 'Distributed Systems', status: 'Starting Soon' },
                { topic: 'Design Patterns', status: 'Revisiting' },
                { topic: 'UI/UX Editorial Design', status: 'Ongoing Study' }
            ]);
        }

        // 7. Seed Deadlines if empty
        const deadlineCount = (await Deadline.find({})).length;
        if (deadlineCount === 0) {
            console.log('[Seeder] Seeding default deadlines...');
            await Deadline.insertMany([
                { task: 'Portfolio v2 Launch', date: new Date('2025-09-15') },
                { task: 'Bug Fix Sprint End', date: new Date('2025-08-20') },
                { task: 'New Feature Pitch', date: new Date('2025-10-05') },
                { task: 'Data Analysis Report', date: new Date('2025-11-10') }
            ]);
        }

        // 8. Seed Activity if empty
        const activityCount = (await Activity.find({})).length;
        if (activityCount === 0) {
            console.log('[Seeder] Seeding default activity status...');
            await Activity.create({
                title: "What I'm Focusing On Right Now",
                tag: 'System Design',
                text: "I'm primarily focused on optimizing backend architecture for resilient apps, diving deep into indexing strategies, query planning, connection pooling, and secure cookie schemas."
            });
        }

        // 8b. Seed Languages if empty (consolidated single entry per language)
        const langCount = (await LanguageProgress.find({})).length;
        if (langCount === 0) {
            console.log('[Seeder] Seeding default languages...');
            await LanguageProgress.insertMany([
                { name: 'Hindi', flagCode: 'in', proficiency: 'Native / Fluent', learningStatus: 'Native', progress: 100, description: 'Mother tongue and primary spoken language.' },
                { name: 'English', flagCode: 'gb', proficiency: 'Fluent / Professional', learningStatus: 'Fluent', progress: 95, description: 'Technical writing, engineering, and daily communication.' },
                { name: 'Russian', flagCode: 'ru', proficiency: 'Intermediate / Conversational', learningStatus: 'Currently Learning', progress: 65, description: 'Conversational practice, reading Cyrillic, and vocabulary growth.' }
            ]);
        }

        // 9. Seed Demonstration Sanctuary Content & Sample Demo Purchase History
        await seedDemoSanctuaryData(neer);

        // 10. One-time idempotent backfill: mark Question 1 as already read (dated 48h ago so Q1 is
        // locked as read and Q2 is unlocked immediately in the current window) for all existing
        // DOB-verified visitors in MongoDB.
        try {
            const GoodbyeReadingProgress = require('./models/goodbyeReadingProgress');
            const existingReaders = await GoodbyeReadingProgress.find({ dobVerified: true });
            const { getAllQuestionsFlat, getDefaultReadQ1Timestamp } = require('./services/goodbyeReleaseService');
            const GoodbyeAnalyticsConfig = require('./models/goodbyeAnalyticsConfig');
            const gbCfg = await GoodbyeAnalyticsConfig.findOne({ key: 'default' });
            const totalQ = Math.max(1, getAllQuestionsFlat(gbCfg && gbCfg.customQuestions).length);
            const pastQ1ReadAt = getDefaultReadQ1Timestamp(new Date());
            for (const doc of existingReaders || []) {
                const reads = Array.isArray(doc.questionsRead) ? doc.questionsRead : [];
                const q1Entry = reads.find(r => Number(r && r.num) === 1);
                const hasQ2 = reads.some(r => Number(r && r.num) === 2);
                const q1TooRecent = q1Entry && q1Entry.readAt && (Date.now() - new Date(q1Entry.readAt).getTime() < 24 * 60 * 60 * 1000);
                if (!q1Entry) {
                    const nextReads = [
                        { num: 1, readAt: pastQ1ReadAt },
                        ...reads.map(r => ({ num: Number(r.num), readAt: r.readAt || pastQ1ReadAt }))
                    ].sort((a, b) => a.num - b.num);
                    const pct = Math.min(100, Math.round((nextReads.length / totalQ) * 100));
                    await GoodbyeReadingProgress.findByIdAndUpdate(doc._id, {
                        $set: {
                            questionsRead: nextReads,
                            percentComplete: Math.max(Number(doc.percentComplete) || 0, pct),
                            seededFirstQuestionRead: true
                        },
                        $addToSet: { sectionsRead: 'chapter-1' }
                    });
                } else if (q1TooRecent && !hasQ2 && doc.seededFirstQuestionRead) {
                    // Backfill Q1 readAt to 48h ago if previously seeded with today's timestamp so Q2 unlocks immediately
                    const nextReads = reads.map(r => Number(r.num) === 1 ? { num: 1, readAt: pastQ1ReadAt } : { num: Number(r.num), readAt: r.readAt });
                    await GoodbyeReadingProgress.findByIdAndUpdate(doc._id, {
                        $set: { questionsRead: nextReads }
                    });
                } else if (!doc.seededFirstQuestionRead) {
                    await GoodbyeReadingProgress.findByIdAndUpdate(doc._id, {
                        $set: { seededFirstQuestionRead: true }
                    });
                }
            }
        } catch (gbErr) {
            console.error('[Seeder] Goodbye Q1 read backfill skipped:', gbErr.message);
        }

        console.log('[Seeder] Database seeding and migration completed.');
    } catch (err) {
        console.error('[Seeder] Seeding error:', err);
    }
};

if (mongoURI) {
    mongoose.connect(mongoURI)
        .then(() => {
            console.log('Connected to MongoDB');
            seedData();
        })
        .catch(err => {
            console.error('Error connecting to MongoDB:', err);
            console.log('Continuing in offline/mock mode.');
            useInMemory = true;
            seedData();
        });
} else {
    if (process.env.NODE_ENV !== 'test') {
        console.warn('MONGO_URI is not set. Running in offline/mock mode.');
    }
    seedData();
}

// Define Models
const Journal = require('./models/journal');

const idolSchema = new mongoose.Schema({
    name: String,
    quote: String,
    image: String
});
const Idol = mongoose.models.Idol || mongoose.model('Idol', idolSchema);

const commentSchema = new mongoose.Schema({
    user: String,
    content: String,
    createdAt: { type: Date, default: Date.now }
});
const lifeSavedSchema = new mongoose.Schema({
    title: String,
    description: String,
    photo: String,
    date: { type: Date, required: true },
    comments: [commentSchema]
});
const LifeSaved = mongoose.model('LifeSaved', lifeSavedSchema);

const photoSchema = new mongoose.Schema({
    url: String,
    quote: String
});
const Photo = mongoose.model('Photo', photoSchema);

const messageSchema = new mongoose.Schema({
    content: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});
const Message = mongoose.model('Message', messageSchema);

// Install clean in-memory fallback adapter when MongoDB is offline/test
installInMemoryAdapter(User, () => useInMemory || mongoose.connection.readyState !== 1);

// Initialize Express
const app = express();
app.set('trust proxy', 1);

app.use(helmet({
    contentSecurityPolicy: false, // Preserve existing EJS & FontAwesome scripts
    crossOriginEmbedderPolicy: false
}));

// Payment provider webhook must receive exact raw JSON body before express.json() & CSRF
app.post('/api/payments/razorpay/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    try {
        const signature = req.headers['x-razorpay-signature'];
        const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body || {});
        const payload = rawBody ? JSON.parse(rawBody) : {};
        const result = await paymentService.handleRazorpayWebhook({ rawBody, signature, payload });
        return res.status(200).json(result);
    } catch (err) {
        const status = err.statusCode || 500;
        return res.status(status).json({ error: err.message || 'Webhook processing error.' });
    }
});

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(sanitizeMongoQuery);

let sessionStore;
if (mongoURI && !useInMemory) {
    sessionStore = MongoStore.create({ mongoUrl: mongoURI });
} else if (process.env.NODE_ENV !== 'test') {
    console.warn('Using in-memory session store fallback.');
}

app.use(session({
    secret: process.env.SESSION_SECRET || 'fallback-secret-key-neers-journal',
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000
    }
}));
app.use(passport.initialize());
app.use(passport.session());
app.use(checkAccountStatus);

app.use(cors({
    origin: ["http://localhost:3000", "http://localhost:4000", "https://neersjournal.vercel.app", "https://neersjournal.up.railway.app", "https://neer-s-journal.onrender.com"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    credentials: true
}));

// Real CSRF Protection (session-backed via csurf)
const csrfProtection = csurf();
app.use(csrfProtection);

app.get('/api/csrf-token', (req, res) => {
    res.json({ csrfToken: req.csrfToken() });
});

// Rate Limiters
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 50,
    message: 'Too many login attempts, please try again later.'
});

const journalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: 'Too many journal submissions, please try again later.'
});

// Passport Configuration with Security Lockouts
passport.use(new LocalStrategy({ usernameField: 'username', passwordField: 'password', passReqToCallback: true }, async (req, usernameInput, passwordInput, done) => {
    try {
        const queryVal = (usernameInput || '').trim();
        if (!queryVal) {
            return done(null, false, { message: 'Username or email is required.' });
        }

        if (useInMemory || mongoose.connection.readyState !== 1) {
            const collection = getMemoryCollection('JournalUser');
            let user = collection.find(u => 
                (u.username && u.username.toLowerCase() === queryVal.toLowerCase()) || 
                (u.email && u.email.toLowerCase() === queryVal.toLowerCase())
            );

            if (!user) {
                await logAuditAction(req, 'LOGIN_FAILED_UNKNOWN_USER', queryVal, null, null, 'FAILURE');
                return done(null, false, { message: 'Invalid username or password' });
            }

            enrichMockUser(user);

            // Check lock status
            if (user.accountLocked && user.lockUntil && new Date() < new Date(user.lockUntil)) {
                await logAuditAction(req, 'LOGIN_FAILED_LOCKED', user.username, null, { attempts: user.failedLoginAttempts }, 'BLOCKED');
                return done(null, false, { message: 'Account locked due to repeated failed login attempts. Try again later.' });
            }

            user.authenticate(passwordInput, async (authErr, authenticatedUser) => {
                if (authErr) return done(authErr);
                if (!authenticatedUser) {
                    user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
                    if (user.failedLoginAttempts >= 5) {
                        user.accountLocked = true;
                        user.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
                        await user.save();
                        await logAuditAction(req, 'LOGIN_LOCKED', user.username, null, { attempts: user.failedLoginAttempts }, 'BLOCKED');
                        return done(null, false, { message: 'Account locked due to 5 consecutive failed login attempts.' });
                    }
                    await user.save();
                    await logAuditAction(req, 'LOGIN_FAILED', user.username, null, { attempts: user.failedLoginAttempts }, 'FAILURE');
                    return done(null, false, { message: 'Invalid username or password' });
                }

                user.failedLoginAttempts = 0;
                user.lastLogin = new Date();
                user.accountLocked = false;
                user.lockUntil = undefined;

                if (!Array.isArray(user.activeSessions)) user.activeSessions = [];
                const { browser, os } = parseUserAgent(req.headers ? req.headers['user-agent'] : '');
                user.activeSessions.push({
                    sessionId: req.sessionID || crypto.randomBytes(16).toString('hex'),
                    browser,
                    os,
                    ip: req.ip || '127.0.0.1',
                    loginTime: new Date(),
                    lastActivity: new Date()
                });

                await user.save();
                await logAuditAction(req, 'LOGIN_SUCCESS', user.username, null, { role: user.role }, 'SUCCESS');
                return done(null, user);
            });
        } else {
            const user = await User.findOne({
                $or: [
                    { username: new RegExp(`^${escapeRegExp(queryVal)}$`, 'i') },
                    { email: queryVal.toLowerCase() }
                ]
            });

            if (!user) {
                await logAuditAction(req, 'LOGIN_FAILED_UNKNOWN_USER', queryVal, null, null, 'FAILURE');
                return done(null, false, { message: 'Invalid username or password' });
            }

            // Check if account is locked
            if (user.accountLocked && user.lockUntil && new Date() < new Date(user.lockUntil)) {
                await logAuditAction(req, 'LOGIN_FAILED_LOCKED', user.username, null, { attempts: user.failedLoginAttempts }, 'BLOCKED');
                return done(null, false, { message: 'Account locked due to repeated failed login attempts.' });
            }

            user.authenticate(passwordInput, async (err, authenticatedUser) => {
                if (err) return done(err);
                if (!authenticatedUser) {
                    user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
                    if (user.failedLoginAttempts >= 5) {
                        user.accountLocked = true;
                        user.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
                        await user.save();
                        await logAuditAction(req, 'LOGIN_LOCKED', user.username, null, { attempts: user.failedLoginAttempts }, 'BLOCKED');
                        return done(null, false, { message: 'Account locked due to 5 consecutive failed login attempts.' });
                    }
                    await user.save();
                    await logAuditAction(req, 'LOGIN_FAILED', user.username, null, { attempts: user.failedLoginAttempts }, 'FAILURE');
                    return done(null, false, { message: 'Invalid username or password' });
                }

                // Successful authentication
                user.failedLoginAttempts = 0;
                user.accountLocked = false;
                user.lockUntil = undefined;
                user.lastLogin = new Date();

                // Track active session
                const { browser, os } = parseUserAgent(req.headers ? req.headers['user-agent'] : '');
                user.activeSessions = user.activeSessions || [];
                user.activeSessions.push({
                    sessionId: req.sessionID || crypto.randomBytes(16).toString('hex'),
                    browser,
                    os,
                    ip: req.ip || '127.0.0.1',
                    loginTime: new Date(),
                    lastActivity: new Date()
                });

                await user.save();
                await logAuditAction(req, 'LOGIN_SUCCESS', user.username, null, { role: user.role }, 'SUCCESS');
                return done(null, authenticatedUser);
            });
        }
    } catch (err) {
        return done(err);
    }
}));

passport.serializeUser((user, done) => {
    done(null, user.username || user._id);
});

passport.deserializeUser(async (id, done) => {
    try {
        if (useInMemory || mongoose.connection.readyState !== 1) {
            const collection = getMemoryCollection('JournalUser');
            const user = collection.find(u => 
                (u.username && u.username.toLowerCase() === String(id).toLowerCase()) ||
                (u._id && String(u._id) === String(id))
            );
            if (!user) return done(null, false);
            return done(null, enrichMockUser(user));
        } else {
            const user = await User.findOne({
                $or: [
                    { username: id },
                    { email: id }
                ]
            });
            if (user) return done(null, user);
            if (mongoose.Types.ObjectId.isValid(id)) {
                const userById = await User.findById(id);
                if (userById) return done(null, userById);
            }
            return done(null, false);
        }
    } catch (err) {
        return done(err);
    }
});

// View Engine & Restricted Public Asset Serving (never expose views/*.ejs or private_storage/)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use('/css', express.static(path.join(__dirname, 'views', 'css'), { dotfiles: 'deny' }));
app.use('/img', express.static(path.join(__dirname, 'views', 'img'), { dotfiles: 'deny' }));

// Global Template Middleware for Auth, CSRF & Permissions State
app.use((req, res, next) => {
    res.locals.csrfToken = req.csrfToken ? req.csrfToken() : '';
    if (req.user) {
        res.locals.user = req.user;
        res.locals.currentUser = {
            _id: req.user._id,
            username: req.user.username,
            displayName: req.user.displayName || req.user.username,
            email: req.user.email,
            role: req.user.role || ROLES.VISITOR,
            status: req.user.status || 'Active',
            emailVerified: Boolean(req.user.emailVerified),
            membershipTier: req.user.membershipTier || 'registered'
        };
        const isSuperOrAdmin = Boolean(
            req.user.isAdmin || 
            req.user.role === ROLES.SUPER_ADMIN || 
            req.user.role === ROLES.ADMIN || 
            req.user.role === ROLES.EDITOR
        );
        const hasWrite = typeof req.user.hasPermission === 'function' ? req.user.hasPermission(PERMISSIONS.JOURNAL_WRITE) : false;
        res.locals.canWrite = Boolean(isSuperOrAdmin || hasWrite);
        res.locals.isAdminNav = Boolean(
            req.user.isAdmin ||
            [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.EDITOR, ROLES.CONTENT_MANAGER, ROLES.MODERATOR, ROLES.ANALYTICS, ROLES.SUPPORT, ROLES.READ_ONLY].includes(req.user.role)
        );
        res.locals.isAuthenticated = Boolean(req.isAuthenticated && req.isAuthenticated());
    } else {
        res.locals.user = null;
        res.locals.currentUser = null;
        res.locals.canWrite = false;
        res.locals.isAdminNav = false;
        res.locals.isAuthenticated = false;
    }

    const reqPath = req.path || '/';
    res.locals.currentPath = reqPath;
    if (reqPath === '/') res.locals.activeNav = 'landing';
    else if (reqPath === '/home') res.locals.activeNav = 'home';
    else if (reqPath.startsWith('/diary') || reqPath.startsWith('/journal')) res.locals.activeNav = 'journal';
    else if (reqPath.startsWith('/projects')) res.locals.activeNav = 'projects';
    else if (reqPath.startsWith('/friendslist') || reqPath.startsWith('/friends-form')) res.locals.activeNav = 'friends';
    else if (reqPath.startsWith('/idols')) res.locals.activeNav = 'inspirations';
    else if (reqPath.startsWith('/hustle')) res.locals.activeNav = 'hustle';
    else if (reqPath.startsWith('/contact') || reqPath.startsWith('/anon-message')) res.locals.activeNav = 'contact';
    else if (reqPath.startsWith('/search')) res.locals.activeNav = 'search';
    else if (reqPath.startsWith('/dashboard') || reqPath.startsWith('/account')) res.locals.activeNav = 'dashboard';
    else if (reqPath.startsWith('/content') || reqPath.startsWith('/checkout')) res.locals.activeNav = 'gallery';
    else if (reqPath.startsWith('/admin') || reqPath.startsWith('/goodbye/admin')) res.locals.activeNav = 'admin';
    else if (reqPath.startsWith('/goodbye')) res.locals.activeNav = 'goodbye';
    else if (reqPath.startsWith('/login')) res.locals.activeNav = 'login';
    else if (reqPath.startsWith('/signup') || reqPath.startsWith('/register') || reqPath.startsWith('/request-invitation')) res.locals.activeNav = 'signup';
    else if (reqPath.startsWith('/reset-password') || reqPath.startsWith('/verify-email')) res.locals.activeNav = 'auth';
    else if (reqPath.startsWith('/privacy') || reqPath.startsWith('/terms')) res.locals.activeNav = 'legal';
    else res.locals.activeNav = '';

    next();
});

const upload = multer();

// ==================== ADMIN PANEL & API ENDPOINTS ====================

// Main Admin Panel
app.get('/admin', authorize(PERMISSIONS.DASHBOARD_VIEW), async (req, res) => {
    try {
        const user = req.user;
        const effectivePerms = typeof user.getEffectivePermissions === 'function' 
            ? user.getEffectivePermissions() 
            : (user.permissions || ALL_PERMISSIONS);

        res.render('adminpanel', { 
            csrfToken: req.csrfToken ? req.csrfToken() : '',
            currentUser: {
                _id: user._id,
                username: user.username,
                email: user.email,
                role: user.role || ROLES.SUPER_ADMIN,
                status: user.status || 'Active',
                permissions: effectivePerms
            },
            allPermissions: ALL_PERMISSIONS,
            availableRoles: ROLES,
            success: req.query.success || null,
            error: req.query.error || null
        });
    } catch (err) {
        console.error('Error rendering admin panel:', err);
        res.status(500).render('error', { error: 'Error loading administrative dashboard.', csrfToken: req.csrfToken ? req.csrfToken() : '' });
    }
});

// --- EDITORIAL DASHBOARD DATA APIS (Granular updates without dangerous deleteMany/insertMany) ---

// Validation helpers for editorial dashboard endpoints
function clampPercent(val, fallback = 0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(100, Math.max(0, Math.round(n)));
}

function clampNonNegative(val, fallback = 0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(100, Math.max(0, Math.round(n * 10) / 10));
}

function parseOptionalDate(val, fallback = null) {
    if (!val) return fallback;
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? fallback : d;
}

function sanitizeSafeExternalOrLocalUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (raw.startsWith('/')) return raw.slice(0, 300);
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return raw.slice(0, 300);
        }
    } catch (_) {
        return '';
    }
    return '';
}

const VALID_SKILL_STATUSES = ['Active Study', 'In Progress', 'Paused', 'Completed'];
const VALID_PROJECT_STATUSES = ['Active', 'Planning', 'Paused', 'Completed'];
const VALID_STUDY_STATUSES = ['In Progress', 'Starting Soon', 'Revisiting', 'Ongoing Study', 'Completed'];
const VALID_MILESTONE_STATUSES = ['Pending', 'In Progress', 'Completed'];
const VALID_LANGUAGE_STATUSES = ['Native', 'Fluent', 'Proficient', 'Currently Learning', 'Practicing', 'Paused'];

// SKILLS API
app.get('/api/admin/skills', authorize(PERMISSIONS.SKILLS_VIEW), async (req, res) => {
    try {
        const skills = await Skill.find({});
        res.json(skills);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching skills' });
    }
});

app.post('/api/admin/skills', authorize(PERMISSIONS.SKILLS_EDIT), async (req, res) => {
    try {
        const { skills } = req.body;
        if (!Array.isArray(skills)) {
            return res.status(400).json({ error: 'skills must be an array.' });
        }

        const sanitized = [];
        for (const item of skills) {
            const name = String(item?.name || '').trim().slice(0, 120);
            if (!name) {
                return res.status(400).json({ error: 'Each learning skill must have a topic name.' });
            }
            const status = VALID_SKILL_STATUSES.includes(item?.status) ? item.status : 'Active Study';
            sanitized.push({
                _id: item._id,
                name,
                desc: String(item?.desc || '').trim().slice(0, 500),
                progress: clampPercent(item?.progress, 0),
                icon: String(item?.icon || 'fa-brain').trim().slice(0, 50),
                status,
                category: String(item?.category || 'Engineering').trim().slice(0, 60) || 'Engineering'
            });
        }

        const oldSkills = await Skill.find({});
        const keptIds = [];

        for (const item of sanitized) {
            const payload = {
                name: item.name,
                desc: item.desc,
                progress: item.progress,
                icon: item.icon,
                status: item.status,
                category: item.category
            };
            if (item._id && mongoose.Types.ObjectId.isValid(item._id)) {
                const updated = await Skill.findByIdAndUpdate(item._id, payload, { new: true, upsert: true });
                keptIds.push(updated._id);
            } else {
                const created = await Skill.create(payload);
                keptIds.push(created._id);
            }
        }

        await Skill.deleteMany({ _id: { $nin: keptIds } });
        await logAuditAction(req, 'EDIT_SKILLS', 'Skills Collection', oldSkills, sanitized, 'SUCCESS');
        res.json({ success: 'Skills updated successfully!' });
    } catch (err) {
        console.error('Error updating skills:', err);
        await logAuditAction(req, 'EDIT_SKILLS_FAILED', 'Skills Collection', null, { error: err.message }, 'FAILURE');
        res.status(500).json({ error: 'Error updating skills: ' + err.message });
    }
});

// PROJECTS API (Active Engagements & Featured Portfolio)
app.get('/api/admin/projects', authorize(PERMISSIONS.PROJECTS_VIEW), async (req, res) => {
    try {
        const projects = await Project.find({});
        res.json(projects);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching projects' });
    }
});

app.post('/api/admin/projects', authorize(PERMISSIONS.PROJECTS_EDIT), async (req, res) => {
    try {
        const { projects } = req.body;
        if (!Array.isArray(projects)) {
            return res.status(400).json({ error: 'projects must be an array.' });
        }

        const sanitized = [];
        for (const item of projects) {
            const title = String(item?.title || '').trim().slice(0, 140);
            if (!title) {
                return res.status(400).json({ error: 'Each project must have a title.' });
            }
            const status = VALID_PROJECT_STATUSES.includes(item?.status) ? item.status : (clampPercent(item?.progress, 0) === 100 ? 'Completed' : 'Active');
            const techStack = Array.isArray(item?.techStack)
                ? item.techStack.map(t => String(t).trim().slice(0, 40)).filter(Boolean)
                : String(item?.techStack || '').split(',').map(t => t.trim().slice(0, 40)).filter(Boolean);

            sanitized.push({
                _id: item._id,
                title,
                desc: String(item?.desc || '').trim().slice(0, 800),
                progress: clampPercent(item?.progress, 0),
                startDate: parseOptionalDate(item?.startDate, null),
                date: parseOptionalDate(item?.date, new Date()),
                icon: String(item?.icon || 'fa-laptop-code').trim().slice(0, 50),
                category: String(item?.category || 'Web App').trim().slice(0, 60) || 'Web App',
                status,
                techStack,
                thumbnail: sanitizeSafeExternalOrLocalUrl(item?.thumbnail),
                githubUrl: sanitizeSafeExternalOrLocalUrl(item?.githubUrl),
                liveUrl: sanitizeSafeExternalOrLocalUrl(item?.liveUrl),
                showInEngagements: item?.showInEngagements !== false && item?.showInEngagements !== 'false',
                isFeaturedPortfolio: item?.isFeaturedPortfolio === true || item?.isFeaturedPortfolio === 'true' || item?.isFeaturedPortfolio === 'on'
            });
        }

        const oldProjects = await Project.find({});
        const keptIds = [];

        for (const item of sanitized) {
            const { _id, ...projData } = item;
            if (_id && mongoose.Types.ObjectId.isValid(_id)) {
                const updated = await Project.findByIdAndUpdate(_id, projData, { new: true, upsert: true });
                keptIds.push(updated._id);
            } else {
                const created = await Project.create(projData);
                keptIds.push(created._id);
            }
        }

        await Project.deleteMany({ _id: { $nin: keptIds } });
        await logAuditAction(req, 'EDIT_PROJECTS', 'Projects Collection', oldProjects, sanitized, 'SUCCESS');
        res.json({ success: 'Projects updated successfully!' });
    } catch (err) {
        console.error('Error updating projects:', err);
        await logAuditAction(req, 'EDIT_PROJECTS_FAILED', 'Projects Collection', null, { error: err.message }, 'FAILURE');
        res.status(500).json({ error: 'Error updating projects' });
    }
});

// STUDY FOCUS API
app.get('/api/admin/study', authorize(PERMISSIONS.STUDY_VIEW), async (req, res) => {
    try {
        const study = await Study.find({});
        res.json(study);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching study focus' });
    }
});

app.post('/api/admin/study', authorize(PERMISSIONS.STUDY_EDIT), async (req, res) => {
    try {
        const { study } = req.body;
        if (!Array.isArray(study)) {
            return res.status(400).json({ error: 'study must be an array.' });
        }

        const sanitized = [];
        for (const item of study) {
            const topic = String(item?.topic || '').trim().slice(0, 140);
            if (!topic) {
                return res.status(400).json({ error: 'Each study item must have a topic name.' });
            }
            const status = VALID_STUDY_STATUSES.includes(item?.status) ? item.status : 'In Progress';
            sanitized.push({
                _id: item._id,
                topic,
                status,
                progress: clampPercent(item?.progress, status === 'Completed' ? 100 : 0),
                lastReviewedAt: parseOptionalDate(item?.lastReviewedAt, new Date()),
                notes: String(item?.notes || '').trim().slice(0, 300)
            });
        }

        const oldStudy = await Study.find({});
        const keptIds = [];

        for (const item of sanitized) {
            const { _id, ...data } = item;
            if (_id && mongoose.Types.ObjectId.isValid(_id)) {
                const updated = await Study.findByIdAndUpdate(_id, data, { new: true, upsert: true });
                keptIds.push(updated._id);
            } else {
                const created = await Study.create(data);
                keptIds.push(created._id);
            }
        }

        await Study.deleteMany({ _id: { $nin: keptIds } });
        await logAuditAction(req, 'EDIT_STUDY', 'Study Focus Collection', oldStudy, sanitized, 'SUCCESS');
        res.json({ success: 'Study focus updated successfully!' });
    } catch (err) {
        console.error('Error updating study focus:', err);
        res.status(500).json({ error: 'Error updating study focus' });
    }
});

// DEADLINES / MILESTONES API
app.get('/api/admin/deadlines', authorize(PERMISSIONS.DEADLINES_VIEW), async (req, res) => {
    try {
        const deadlines = await Deadline.find({});
        res.json(deadlines);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching deadlines' });
    }
});

app.post('/api/admin/deadlines', authorize(PERMISSIONS.DEADLINES_EDIT), async (req, res) => {
    try {
        const { deadlines } = req.body;
        if (!Array.isArray(deadlines)) {
            return res.status(400).json({ error: 'deadlines must be an array.' });
        }

        const sanitized = [];
        for (const item of deadlines) {
            const task = String(item?.task || '').trim().slice(0, 160);
            if (!task) {
                return res.status(400).json({ error: 'Each milestone must have a title.' });
            }
            const status = VALID_MILESTONE_STATUSES.includes(item?.status) ? item.status : 'Pending';
            sanitized.push({
                _id: item._id,
                task,
                date: parseOptionalDate(item?.date, new Date()),
                status
            });
        }

        const oldDeadlines = await Deadline.find({});
        const keptIds = [];

        for (const item of sanitized) {
            const { _id, ...data } = item;
            if (_id && mongoose.Types.ObjectId.isValid(_id)) {
                const updated = await Deadline.findByIdAndUpdate(_id, data, { new: true, upsert: true });
                keptIds.push(updated._id);
            } else {
                const created = await Deadline.create(data);
                keptIds.push(created._id);
            }
        }

        await Deadline.deleteMany({ _id: { $nin: keptIds } });
        await logAuditAction(req, 'EDIT_DEADLINES', 'Deadlines Collection', oldDeadlines, sanitized, 'SUCCESS');
        res.json({ success: 'Milestones updated successfully!' });
    } catch (err) {
        console.error('Error updating deadlines:', err);
        res.status(500).json({ error: 'Error updating deadlines' });
    }
});

// CURRENT ACTIVITY / FOCUS API
app.get('/api/admin/activity', authorize(PERMISSIONS.ACTIVITY_VIEW), async (req, res) => {
    try {
        let activity = await Activity.findOne({});
        if (!activity) activity = { text: '', title: "What I'm Focusing On Right Now", tag: 'Primary Focus' };
        res.json(activity);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching activity' });
    }
});

app.post('/api/admin/activity', authorize(PERMISSIONS.ACTIVITY_EDIT), async (req, res) => {
    try {
        const text = String(req.body?.text || '').trim().slice(0, 1200);
        if (!text) {
            return res.status(400).json({ error: 'Focus description text is required.' });
        }
        const title = String(req.body?.title || "What I'm Focusing On Right Now").trim().slice(0, 120) || "What I'm Focusing On Right Now";
        const tag = String(req.body?.tag || 'Primary Focus').trim().slice(0, 60) || 'Primary Focus';

        const oldActivity = await Activity.findOne({});
        let activity = await Activity.findOne({});
        if (!activity) {
            activity = new Activity({ text, title, tag });
        } else {
            activity.text = text;
            activity.title = title;
            activity.tag = tag;
        }
        await activity.save();

        await logAuditAction(req, 'EDIT_ACTIVITY', 'Current Activity Status', oldActivity ? oldActivity.text : '', { text, tag }, 'SUCCESS');
        res.json({ success: 'Current focus updated successfully!', activity });
    } catch (err) {
        console.error('Error updating activity:', err);
        res.status(500).json({ error: 'Error updating activity' });
    }
});

// LANGUAGES API
app.get('/api/admin/languages', authorize(PERMISSIONS.LANGUAGES_VIEW), async (req, res) => {
    try {
        const languages = await LanguageProgress.find({});
        res.json(languages);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching languages' });
    }
});

app.post('/api/admin/languages', authorize(PERMISSIONS.LANGUAGES_EDIT), async (req, res) => {
    try {
        const { languages } = req.body;
        if (!Array.isArray(languages)) {
            return res.status(400).json({ error: 'languages must be an array.' });
        }

        const sanitized = [];
        for (const item of languages) {
            const name = String(item?.name || '').trim().slice(0, 60);
            const proficiency = String(item?.proficiency || '').trim().slice(0, 80);
            if (!name || !proficiency) {
                return res.status(400).json({ error: 'Each language requires a name and proficiency level.' });
            }
            const learningStatus = VALID_LANGUAGE_STATUSES.includes(item?.learningStatus) ? item.learningStatus : 'Currently Learning';
            const rawFlag = String(item?.flagCode || 'globe').trim().toLowerCase().replace(/[^a-z-]/g, '').slice(0, 10) || 'globe';
            sanitized.push({
                _id: item._id,
                name,
                flagCode: rawFlag,
                proficiency,
                learningStatus,
                progress: clampPercent(item?.progress, 50),
                description: String(item?.description || '').trim().slice(0, 240)
            });
        }

        const oldLanguages = await LanguageProgress.find({});
        const keptIds = [];

        for (const item of sanitized) {
            const { _id, ...data } = item;
            if (_id && mongoose.Types.ObjectId.isValid(_id)) {
                const updated = await LanguageProgress.findByIdAndUpdate(_id, data, { new: true, upsert: true });
                keptIds.push(updated._id);
            } else {
                const created = await LanguageProgress.create(data);
                keptIds.push(created._id);
            }
        }

        await LanguageProgress.deleteMany({ _id: { $nin: keptIds } });
        await logAuditAction(req, 'EDIT_LANGUAGES', 'Languages Collection', oldLanguages, sanitized, 'SUCCESS');
        res.json({ success: 'Languages updated successfully!' });
    } catch (err) {
        console.error('Error updating languages:', err);
        res.status(500).json({ error: 'Error updating languages' });
    }
});

// PRODUCTIVITY TIMELINE API
app.get('/api/admin/productivity', authorize(PERMISSIONS.PRODUCTIVITY_VIEW), async (req, res) => {
    try {
        const logs = await ProductivityLog.find({}).sort({ date: 1 });
        res.json(logs || []);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching productivity logs' });
    }
});

app.post('/api/admin/productivity', authorize(PERMISSIONS.PRODUCTIVITY_EDIT), async (req, res) => {
    try {
        const parsedDate = parseOptionalDate(req.body?.date, null);
        if (!parsedDate) {
            return res.status(400).json({ error: 'A valid date is required.' });
        }
        const normalizedDate = new Date(Date.UTC(parsedDate.getUTCFullYear(), parsedDate.getUTCMonth(), parsedDate.getUTCDate()));
        const studyResearch = clampNonNegative(req.body?.studyResearch, 0);
        const goalsMet = clampNonNegative(req.body?.goalsMet, 0);
        const pendingSprintWork = clampNonNegative(req.body?.pendingSprintWork, 0);
        const note = String(req.body?.note || '').trim().slice(0, 300);

        const existingAll = await ProductivityLog.find({});
        const match = (existingAll || []).find(entry => {
            const d = new Date(entry.date);
            return d.getUTCFullYear() === normalizedDate.getUTCFullYear()
                && d.getUTCMonth() === normalizedDate.getUTCMonth()
                && d.getUTCDate() === normalizedDate.getUTCDate();
        });

        let saved;
        if (match) {
            saved = await ProductivityLog.findByIdAndUpdate(match._id, {
                date: normalizedDate,
                studyResearch,
                goalsMet,
                pendingSprintWork,
                note
            }, { new: true });
        } else {
            saved = await ProductivityLog.create({
                date: normalizedDate,
                studyResearch,
                goalsMet,
                pendingSprintWork,
                note
            });
        }

        await logAuditAction(req, 'UPSERT_PRODUCTIVITY_LOG', normalizedDate.toISOString().slice(0, 10), null, {
            studyResearch, goalsMet, pendingSprintWork
        }, 'SUCCESS');
        res.status(match ? 200 : 201).json({ success: 'Productivity log saved.', item: saved });
    } catch (err) {
        console.error('Error saving productivity log:', err);
        res.status(500).json({ error: 'Error saving productivity log' });
    }
});

app.delete('/api/admin/productivity/:id', authorize(PERMISSIONS.PRODUCTIVITY_EDIT), async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ error: 'Invalid log ID.' });
        }
        const deleted = await ProductivityLog.findByIdAndDelete(req.params.id);
        if (!deleted) {
            return res.status(404).json({ error: 'Productivity log not found.' });
        }
        await logAuditAction(req, 'DELETE_PRODUCTIVITY_LOG', `Log:${req.params.id}`, deleted, null, 'SUCCESS');
        res.json({ success: 'Productivity log removed.' });
    } catch (err) {
        console.error('Error deleting productivity log:', err);
        res.status(500).json({ error: 'Error deleting productivity log' });
    }
});

// --- PHASE 10 & 11: USER & ADMIN MANAGEMENT ENDPOINTS ---

// List Users
app.get('/api/admin/users', authorize(PERMISSIONS.USERS_VIEW), async (req, res) => {
    try {
        const users = await User.find({}, '-password');
        res.json(users);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching users.' });
    }
});

// Update User Role & Permissions (Role Management)
app.patch('/api/admin/users/:id/role', authorize(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
    try {
        const { role, permissions } = req.body;
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const oldRole = user.role;
        const oldPerms = user.permissions;

        if (role && Object.values(ROLES).includes(role)) {
            user.role = role;
            user.isAdmin = (role === ROLES.SUPER_ADMIN || role === ROLES.ADMIN);
        }
        if (Array.isArray(permissions)) {
            user.permissions = permissions;
        }

        await user.save();
        await logAuditAction(req, 'CHANGE_USER_ROLE', `User: ${user.username}`, { role: oldRole, permissions: oldPerms }, { role: user.role, permissions: user.permissions }, 'SUCCESS');
        res.json({ success: `Updated role for ${user.username} to ${user.role}.` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error updating user role.' });
    }
});

// Update User Status (Suspend, Activate, Deactivate)
app.patch('/api/admin/users/:id/status', authorize(PERMISSIONS.USERS_EDIT), async (req, res) => {
    try {
        const { status } = req.body;
        if (!['Active', 'Suspended', 'Deactivated', 'Pending'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status value.' });
        }

        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const oldStatus = user.status;
        user.status = status;
        if (status === 'Active') {
            user.accountLocked = false;
            user.lockUntil = undefined;
            user.failedLoginAttempts = 0;
        }

        await user.save();
        await logAuditAction(req, 'CHANGE_USER_STATUS', `User: ${user.username}`, { status: oldStatus }, { status: status }, 'SUCCESS');
        res.json({ success: `Status for ${user.username} changed to ${status}.` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error updating user status.' });
    }
});

// Delete / Soft Delete User
app.delete('/api/admin/users/:id', authorize(PERMISSIONS.USERS_DELETE), async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found.' });
        
        if (user.username === 'neer_7007' || user.username === req.user.username) {
            return res.status(400).json({ error: 'Cannot delete primary admin or current logged-in user.' });
        }

        await User.findByIdAndDelete(req.params.id);
        await logAuditAction(req, 'DELETE_USER', `User: ${user.username}`, { id: user._id, email: user.email }, null, 'SUCCESS');
        res.json({ success: `User ${user.username} deleted successfully.` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error deleting user.' });
    }
});

// Admin-Initiated Password Reset
app.post('/api/admin/users/:id/reset-password', authorize(PERMISSIONS.USERS_EDIT), async (req, res) => {
    try {
        const { newPassword } = req.body;
        const passwordCheck = validatePasswordStrength(newPassword);
        if (!passwordCheck.valid) {
            return res.status(400).json({ error: passwordCheck.message });
        }

        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        user.setPassword(newPassword, async (err) => {
            if (err) return res.status(500).json({ error: 'Failed to reset password: ' + err.message });
            user.failedLoginAttempts = 0;
            user.accountLocked = false;
            user.lockUntil = undefined;
            await user.save();
            await logAuditAction(req, 'ADMIN_PASSWORD_RESET', `User: ${user.username}`, null, null, 'SUCCESS');
            res.json({ success: `Password reset successfully for user ${user.username}.` });
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error resetting user password.' });
    }
});

// --- PHASE 3: ADMIN APPROVAL WORKFLOW ENDPOINTS ---

// Request Admin Access (User initiates request)
app.post('/request-admin-access', isAuthenticated, async (req, res) => {
    try {
        const { requestedRole, reason } = req.body;
        const user = await User.findById(req.user._id);
        
        if (!user) return res.status(404).json({ error: 'User not found.' });
        if (user.status === 'Active' && (user.isAdmin || user.role !== ROLES.USER)) {
            return res.status(400).json({ error: 'You already possess administrative permissions.' });
        }

        user.status = 'Pending';
        user.requestedRole = requestedRole || ROLES.EDITOR;
        user.requestReason = reason || 'Requested via dashboard form.';
        await user.save();

        await logAuditAction(req, 'ADMIN_ACCESS_REQUESTED', `User: ${user.username}`, null, { requestedRole: user.requestedRole, reason }, 'SUCCESS');
        res.json({ success: 'Your admin access request has been submitted to Super Admin for approval.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error submitting admin access request.' });
    }
});

// List Pending Admin Approval Requests
app.get('/api/admin/requests', authorize(PERMISSIONS.ADMINS_MANAGE), async (req, res) => {
    try {
        const requests = await User.find({ status: 'Pending' }, '-password');
        res.json(requests);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching pending requests.' });
    }
});

// Approve Admin Request
app.post('/api/admin/requests/:id/approve', authorize(PERMISSIONS.ADMINS_MANAGE), async (req, res) => {
    try {
        const { assignedRole, customPermissions } = req.body;
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User request not found.' });

        const targetRole = assignedRole || user.requestedRole || ROLES.EDITOR;
        const defaultPerms = DEFAULT_ROLE_PERMISSIONS[targetRole] || [];

        user.role = targetRole;
        user.status = 'Active';
        user.isAdmin = (targetRole === ROLES.SUPER_ADMIN || targetRole === ROLES.ADMIN);
        user.permissions = Array.isArray(customPermissions) ? customPermissions : defaultPerms;
        user.approvedBy = req.user._id;
        user.approvedAt = new Date();

        await user.save();
        await logAuditAction(req, 'ADMIN_REQUEST_APPROVED', `User: ${user.username}`, { status: 'Pending' }, { role: user.role, permissions: user.permissions }, 'SUCCESS');
        res.json({ success: `Approved admin request for ${user.username} as ${user.role}.` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error approving admin request.' });
    }
});

// Reject Admin Request
app.post('/api/admin/requests/:id/reject', authorize(PERMISSIONS.ADMINS_MANAGE), async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User request not found.' });

        user.status = 'Rejected';
        await user.save();

        await logAuditAction(req, 'ADMIN_REQUEST_REJECTED', `User: ${user.username}`, { status: 'Pending' }, { status: 'Rejected' }, 'SUCCESS');
        res.json({ success: `Rejected admin request for ${user.username}.` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error rejecting admin request.' });
    }
});

// --- CHRONICLE INVITATION REQUESTS MANAGEMENT ENDPOINTS ---

// List Invitation Requests
app.get('/api/admin/invitations', authorize(PERMISSIONS.USERS_VIEW), async (req, res) => {
    try {
        const status = req.query.status || 'Pending';
        const filter = {};
        if (status !== 'ALL') filter.status = status;

        const requests = await InvitationRequest.find(filter).sort({ createdAt: -1 });
        res.json(requests);
    } catch (err) {
        console.error('Error fetching invitation requests:', err);
        res.status(500).json({ error: 'Error fetching invitation requests.' });
    }
});

// Approve Invitation Request & Create Reader Account
app.post('/api/admin/invitations/:id/approve', authorize(PERMISSIONS.USERS_EDIT), async (req, res) => {
    try {
        const { assignedUsername, tempPassword } = req.body;
        const invitation = await InvitationRequest.findById(req.params.id);
        if (!invitation) return res.status(404).json({ error: 'Invitation request not found.' });

        if (invitation.status === 'Approved') {
            return res.status(400).json({ error: 'This invitation request has already been approved.' });
        }

        const cleanUsername = (assignedUsername || invitation.name.toLowerCase().replace(/[^a-z0-9]/g, '_')).trim();
        const finalPassword = tempPassword || ('Chronicle' + Math.floor(100000 + Math.random() * 900000));

        const existingUser = await User.findOne({ username: cleanUsername });
        if (existingUser) {
            return res.status(400).json({ error: `Username '${cleanUsername}' is already taken. Please choose another.` });
        }

        const newUser = new User({
            username: cleanUsername,
            email: invitation.email,
            displayName: invitation.preferredDisplayName || invitation.name,
            role: ROLES.VISITOR || 'Visitor',
            status: 'Active',
            emailVerified: true,
            membershipTier: 'registered',
            approvedBy: req.user._id,
            approvedAt: new Date()
        });

        User.register(newUser, finalPassword, async (err, registeredUser) => {
            if (err) {
                console.error('Error registering user from invitation:', err);
                return res.status(500).json({ error: 'Failed to create user account: ' + err.message });
            }

            invitation.status = 'Approved';
            invitation.assignedUsername = cleanUsername;
            invitation.approvedBy = req.user._id;
            invitation.approvedByName = req.user.username;
            invitation.approvedAt = new Date();
            await invitation.save();

            // Send notification email to applicant
            await emailService.sendApprovalEmail({
                to: invitation.email,
                name: invitation.name,
                username: cleanUsername,
                tempPassword: finalPassword
            });

            await logAuditAction(req, 'INVITATION_APPROVED', `Email: ${invitation.email}`, null, { username: cleanUsername }, 'SUCCESS');
            res.json({ success: `Invitation approved! Reader account '${cleanUsername}' created and access email dispatched.` });
        });
    } catch (err) {
        console.error('Error approving invitation:', err);
        res.status(500).json({ error: 'Error approving invitation request.' });
    }
});

// Reject Invitation Request
app.post('/api/admin/invitations/:id/reject', authorize(PERMISSIONS.USERS_EDIT), async (req, res) => {
    try {
        const invitation = await InvitationRequest.findById(req.params.id);
        if (!invitation) return res.status(404).json({ error: 'Invitation request not found.' });

        invitation.status = 'Rejected';
        invitation.rejectedBy = req.user._id;
        invitation.rejectedAt = new Date();
        await invitation.save();

        await emailService.sendRejectionEmail({
            to: invitation.email,
            name: invitation.name
        });

        await logAuditAction(req, 'INVITATION_REJECTED', `Email: ${invitation.email}`, null, null, 'SUCCESS');
        res.json({ success: 'Invitation request rejected and notification sent.' });
    } catch (err) {
        console.error('Error rejecting invitation:', err);
        res.status(500).json({ error: 'Error rejecting invitation request.' });
    }
});

// Archive Invitation Request
app.post('/api/admin/invitations/:id/archive', authorize(PERMISSIONS.USERS_EDIT), async (req, res) => {
    try {
        const invitation = await InvitationRequest.findById(req.params.id);
        if (!invitation) return res.status(404).json({ error: 'Invitation request not found.' });

        invitation.status = 'Archived';
        await invitation.save();

        await logAuditAction(req, 'INVITATION_ARCHIVED', `Email: ${invitation.email}`, null, null, 'SUCCESS');
        res.json({ success: 'Invitation request archived.' });
    } catch (err) {
        console.error('Error archiving invitation:', err);
        res.status(500).json({ error: 'Error archiving invitation request.' });
    }
});

// --- PHASE 11: ROLES & PERMISSIONS MATRIX API ---
app.get('/api/admin/roles', authorize(PERMISSIONS.ROLES_MANAGE), (req, res) => {
    res.json({
        roles: ROLES,
        defaultPermissions: DEFAULT_ROLE_PERMISSIONS,
        allPermissions: ALL_PERMISSIONS
    });
});

// --- PHASE 12: AUDIT LOGS ENDPOINT ---
app.get('/api/admin/audit-logs', authorize(PERMISSIONS.AUDIT_VIEW), async (req, res) => {
    try {
        const { search, result, limit = 100, page = 1 } = req.query;
        const filter = {};

        if (result && result !== 'ALL') filter.result = result;
        if (search) {
            const regex = new RegExp(escapeRegExp(search), 'i');
            filter.$or = [{ admin: regex }, { action: regex }, { target: regex }];
        }

        const skip = (Number(page) - 1) * Number(limit);
        const logs = await AuditLog.find(filter).sort({ timestamp: -1 }).skip(skip).limit(Number(limit));
        const total = await AuditLog.countDocuments(filter);

        res.json({ logs, total, page: Number(page), pages: Math.ceil(total / Number(limit)) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching audit logs.' });
    }
});

// --- PHASE 8: ACTIVE SESSIONS API ---
app.get('/api/admin/sessions', authorize(PERMISSIONS.DASHBOARD_VIEW), async (req, res) => {
    try {
        const user = await User.findById(req.user._id);
        res.json({ sessions: user ? user.activeSessions || [] : [] });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching active sessions.' });
    }
});

app.delete('/api/admin/sessions/:sessionId', authorize(PERMISSIONS.DASHBOARD_VIEW), async (req, res) => {
    try {
        const user = await User.findById(req.user._id);
        if (user && user.activeSessions) {
            user.activeSessions = user.activeSessions.filter(s => s.sessionId !== req.params.sessionId);
            await user.save();
            await logAuditAction(req, 'TERMINATE_SESSION', `Session: ${req.params.sessionId}`, null, null, 'SUCCESS');
        }
        res.json({ success: 'Session terminated successfully.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error terminating session.' });
    }
});

app.delete('/api/admin/sessions', authorize(PERMISSIONS.DASHBOARD_VIEW), async (req, res) => {
    try {
        const user = await User.findById(req.user._id);
        if (user) {
            user.sessionVersion = (user.sessionVersion || 1) + 1;
            user.activeSessions = user.activeSessions ? user.activeSessions.filter(s => s.sessionId === req.sessionID) : [];
            await user.save();
            await logAuditAction(req, 'TERMINATE_ALL_OTHER_SESSIONS', `User: ${user.username}`, null, null, 'SUCCESS');
        }
        res.json({ success: 'All other sessions terminated.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error terminating sessions.' });
    }
});

// --- PHASE 12: ANALYTICS & SECURITY DASHBOARD METRICS ---
app.get('/api/admin/analytics', authorize(PERMISSIONS.ANALYTICS_VIEW), async (req, res) => {
    try {
        const totalUsers = await User.countDocuments({});
        const activeAdmins = await User.countDocuments({ status: 'Active', $or: [{ isAdmin: true }, { role: { $ne: ROLES.USER } }] });
        const pendingRequests = await User.countDocuments({ status: 'Pending' });
        const failedLogins = await AuditLog.countDocuments({ action: { $in: ['LOGIN_FAILED', 'LOGIN_LOCKED'] } });
        const totalAuditEvents = await AuditLog.countDocuments({});
        
        const recentAudit = await AuditLog.find({}).sort({ timestamp: -1 }).limit(10);
        
        res.json({
            metrics: {
                totalUsers,
                activeAdmins,
                pendingRequests,
                failedLogins,
                totalAuditEvents
            },
            recentAudit
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error fetching analytics.' });
    }
});

// --- PASSWORD CONFIRMATION BEFORE SENSITIVE ACTIONS ---
app.post('/api/admin/confirm-password', isAuthenticated, async (req, res) => {
    try {
        const { password } = req.body;
        const user = await User.findById(req.user._id);
        
        if (!user) return res.status(404).json({ error: 'User not found.' });

        user.authenticate(password, (err, authenticatedUser) => {
            if (err || !authenticatedUser) {
                return res.status(401).json({ error: 'Invalid password.' });
            }
            res.json({ verified: true });
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Error verifying password.' });
    }
});

// ==================== PUBLIC & REGULAR PROTECTED ROUTES ====================

const getPortfolioData = async () => {
    try {
        const [skills, projects, study, deadlines, activityDoc, languages, productivityLogs] = await Promise.all([
            Skill.find({}),
            Project.find({}),
            Study.find({}),
            Deadline.find({}),
            Activity.findOne({}),
            LanguageProgress.find({}),
            ProductivityLog.find({}).sort({ date: 1 })
        ]);
        return {
            skills: skills || [],
            projects: projects || [],
            study: study || [],
            deadlines: deadlines || [],
            activity: activityDoc ? activityDoc.text : '',
            activityDoc: activityDoc || null,
            languages: languages || [],
            productivityLogs: productivityLogs || []
        };
    } catch (err) {
        console.error('Error in getPortfolioData:', err);
        return {
            skills: [],
            projects: [],
            study: [],
            deadlines: [],
            activity: '',
            activityDoc: null,
            languages: [],
            productivityLogs: []
        };
    }
};

// --- CHRONICLE INVITATION REQUEST ROUTES ---
app.get('/request-invitation', (req, res) => {
    res.render('request-invitation', { csrfToken: req.csrfToken(), error: null, success: null });
});

app.post('/request-invitation', async (req, res) => {
    try {
        const { name, email, preferredDisplayName, country, reason } = req.body;
        
        if (!name || !email || !reason) {
            return res.status(400).render('request-invitation', {
                error: 'Full Name, Email Address, and Reason for Access are required.',
                success: null,
                csrfToken: req.csrfToken()
            });
        }

        const emailRegex = /^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,})+$/;
        if (!emailRegex.test(email.trim())) {
            return res.status(400).render('request-invitation', {
                error: 'Please enter a valid email address.',
                success: null,
                csrfToken: req.csrfToken()
            });
        }

        const cleanEmail = email.trim().toLowerCase();

        // Check if user already exists
        const existingUser = await User.findOne({ email: cleanEmail });
        if (existingUser) {
            return res.status(400).render('request-invitation', {
                error: 'An account associated with this email address already exists. Please log in directly.',
                success: null,
                csrfToken: req.csrfToken()
            });
        }

        // Check if pending invitation request exists
        const existingRequest = await InvitationRequest.findOne({ email: cleanEmail, status: 'Pending' });
        if (existingRequest) {
            return res.status(400).render('request-invitation', {
                error: 'An invitation request for this email address is already pending review.',
                success: null,
                csrfToken: req.csrfToken()
            });
        }

        const ip = (req.headers && req.headers['x-forwarded-for']) 
            ? req.headers['x-forwarded-for'].split(',')[0].trim() 
            : (req.ip || '127.0.0.1');

        const newRequest = new InvitationRequest({
            name: name.trim(),
            email: cleanEmail,
            preferredDisplayName: (preferredDisplayName || name).trim(),
            country: (country || '').trim(),
            reason: reason.trim(),
            ipAddress: ip
        });

        await newRequest.save();

        // Trigger notification to admin email and confirmation to applicant
        await emailService.sendNewAccessRequestNotification({
            name: newRequest.name,
            email: newRequest.email,
            country: newRequest.country,
            reason: newRequest.reason,
            preferredDisplayName: newRequest.preferredDisplayName
        });

        await emailService.sendInvitationConfirmation({
            name: newRequest.name,
            email: newRequest.email,
            preferredDisplayName: newRequest.preferredDisplayName
        });

        await logAuditAction(req, 'INVITATION_REQUEST_SUBMITTED', cleanEmail, null, { name: newRequest.name }, 'SUCCESS');

        res.render('request-invitation', {
            success: 'Your invitation request has been recorded. You will receive an email notification once your request has been reviewed by Neer.',
            error: null,
            csrfToken: req.csrfToken()
        });
    } catch (err) {
        console.error('Error submitting invitation request:', err);
        res.status(500).render('request-invitation', {
            error: 'An unexpected server error occurred while processing your request. Please try again.',
            success: null,
            csrfToken: req.csrfToken()
        });
    }
});

// --- ADMIN PORTAL LOGIN ROUTES ---
app.get('/admin/login', (req, res) => {
    if (req.isAuthenticated() && req.user && (req.user.isAdmin || (req.user.role && req.user.role !== ROLES.USER && req.user.role !== ROLES.VISITOR))) {
        return res.redirect('/admin');
    }
    res.render('admin-login', { error: null, csrfToken: req.csrfToken() });
});

app.post('/admin/login', loginLimiter, (req, res, next) => {
    passport.authenticate('local', async (err, user, info) => {
        if (err) return next(err);
        if (!user) {
            return res.status(401).render('admin-login', {
                error: (info && info.message) || 'Invalid administrative credentials.',
                csrfToken: req.csrfToken()
            });
        }

        // Verify admin status
        const isAdminUser = user.isAdmin || (user.role && user.role !== ROLES.USER && user.role !== ROLES.VISITOR);
        if (!isAdminUser) {
            await logAuditAction(req, 'UNAUTHORIZED_ADMIN_PORTAL_ATTEMPT', user.username, null, { role: user.role }, 'BLOCKED');
            return res.status(403).render('admin-login', {
                error: 'Access denied. Administrative privileges are required for portal entry.',
                csrfToken: req.csrfToken()
            });
        }

        req.logIn(user, async (loginErr) => {
            if (loginErr) return next(loginErr);
            await logAuditAction(req, 'ADMIN_PORTAL_LOGIN_SUCCESS', user.username, null, { role: user.role }, 'SUCCESS');
            req.session.save((saveErr) => {
                if (saveErr) return next(saveErr);
                return res.redirect('/admin');
            });
        });
    })(req, res, next);
});

// Mount Modular Sanctuary Routers (Auth, Content/Landing/Media, Checkout, Dashboard, Admin Content)
app.use(createAuthRouter({ getPortfolioData, loginLimiter }));
app.use(createContentRouter({ getPortfolioData }));
app.use(createCheckoutRouter());
app.use(createDashboardRouter());
app.use(createAdminContentRouter());
app.use(createGoodbyeRouter());

function resolveSafeLocalImage(url, fallback) {
    const raw = String(url || '').trim();
    if (!raw || raw.toLowerCase() === 'no') return fallback;
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    if (raw.startsWith('/img/')) {
        const cleanRel = raw.split('?')[0].replace(/^\/+/, '');
        const fullPath = path.join(__dirname, 'views', cleanRel);
        if (fs.existsSync(fullPath)) return raw;
        return fallback;
    }
    return fallback;
}

// Protected App Pages (Preserve all existing chronicle routes)
app.get('/home', isAuthenticated, requireVerifiedEmail, async (req, res) => {
    try {
        const [rawEntries, idols, rawFriends, rawLifeSaved, photos, portfolio] = await Promise.all([
            Journal.find(),
            Idol.find(),
            NeersFriend.find(),
            LifeSaved.find(),
            Photo.find(),
            getPortfolioData()
        ]);
        const entries = Array.isArray(rawEntries)
            ? [...rawEntries].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
            : [];
        const friends = Array.isArray(rawFriends)
            ? rawFriends.map(f => {
                const obj = typeof f.toObject === 'function' ? f.toObject() : { ...f };
                obj.profilePicture = resolveSafeLocalImage(obj.profilePicture, '/img/friend-placeholder.jpg');
                return obj;
            })
            : [];
        const lifeSaved = Array.isArray(rawLifeSaved)
            ? rawLifeSaved.map(item => {
                const obj = typeof item.toObject === 'function' ? item.toObject() : { ...item };
                obj.photo = resolveSafeLocalImage(obj.photo, '/img/essay-sunrise-path.jpg');
                return obj;
            })
            : [];
        res.render('home', {
            entries,
            idols,
            friends,
            lifeSaved,
            photos,
            ...portfolio,
            csrfToken: req.csrfToken(),
            error: null
        });
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { error: 'Error retrieving data', csrfToken: req.csrfToken() });
    }
});

app.get('/diary', isAuthenticated, requireVerifiedEmail, (req, res) => {
    res.render('entries', { csrfToken: req.csrfToken(), error: null });
});

app.get('/journal', isAuthenticated, requireVerifiedEmail, (req, res) => {
    res.redirect('/home#journal');
});

app.get('/hustle', isAuthenticated, requireVerifiedEmail, (req, res) => {
    res.render('hustle', { csrfToken: req.csrfToken(), error: null });
});

app.get('/projects', async (req, res) => {
    try {
        const projects = await Project.find({});
        res.render('projects', { projects: projects || [], csrfToken: req.csrfToken(), error: null });
    } catch (err) {
        res.render('projects', { projects: [], csrfToken: req.csrfToken(), error: null });
    }
});

app.get('/privacy', (req, res) => {
    res.render('privacy', { csrfToken: req.csrfToken() });
});

app.get('/terms', (req, res) => {
    res.render('terms', { csrfToken: req.csrfToken() });
});

app.get('/friendslist', isAuthenticated, requireVerifiedEmail, async (req, res) => {
    try { 
        const friends = await NeersFriend.find();
        res.render('friends', { friends, csrfToken: req.csrfToken(), error: null });
    } catch (err) {
        console.error(err);
        res.render('friends', { friends: [], error: 'Error retrieving friends', csrfToken: req.csrfToken() });
    }
});

app.get('/idols', isAuthenticated, requireVerifiedEmail, async (req, res) => {
    try {
        const idols = await Idol.find();
        res.render('inspirations', { idols, csrfToken: req.csrfToken(), error: null });
    } catch (err) {
        console.error(err);
        res.render('inspirations', { idols: [], error: 'Error retrieving idols', csrfToken: req.csrfToken() });
    }
});

app.get('/contact', (req, res) => {
    res.render('contact', { csrfToken: req.csrfToken() });
});

app.get('/friends-form', isAuthenticated, authorize(PERMISSIONS.JOURNAL_WRITE), (req, res) => {
    res.render('friends-form', { csrfToken: req.csrfToken(), error: null });
});

app.get('/anon-message', (req, res) => {
    res.render('anon-message', { success: null, error: null, csrfToken: req.csrfToken() });
});

// Journal Save & Delete
app.post('/api/saveJournal', isAuthenticated, authorize(PERMISSIONS.JOURNAL_WRITE), journalLimiter, async (req, res) => {
    try {
        const { title, content, headingColor, contentColor, boxColor, mood, tags } = req.body;

        if (!title || !content || content.trim() === '') {
            return res.status(400).json({ error: 'Title and content are required.' });
        }

        const sanitizedContent = sanitizeHtml(content, {
            allowedTags: ['p', 'strong', 'em', 'u', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'a', 'img'],
            allowedAttributes: { '*': ['style', 'class', 'href', 'src', 'alt'] },
            allowedStyles: {
                '*': {
                    'color': [/^#[0-9a-fA-F]{6}$/, /^rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/],
                    'text-align': [/^left$/, /^right$/, /^center$/, /^justify$/],
                    'background-color': [/^#[0-9a-fA-F]{6}$/, /^rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/],
                    'font-size': [/^\d+(px|em|rem|%)$/],
                    'font-family': [/^[a-zA-Z\s,-]+$/]
                }
            }
        });

        if (!sanitizedContent || sanitizedContent.trim() === '') {
            return res.status(400).json({ error: 'Content is empty after sanitization.' });
        }

        const newJournal = new Journal({
            title,
            content: sanitizedContent,
            headingColor: headingColor || '#333333',
            contentColor: contentColor || '#333333',
            boxColor: boxColor || '#ffffff',
            mood: mood || 'Okay',
            tags: tags || []
        });
        await newJournal.save();
        res.status(200).json({ message: 'Journal entry saved successfully.', id: newJournal._id });
    } catch (err) {
        console.error('Error saving journal:', err);
        res.status(500).json({ error: 'Error saving journal entry.' });
    }
});

app.delete('/api/deleteJournal/:id', isAuthenticated, authorize(PERMISSIONS.JOURNAL_WRITE), async (req, res) => {
    try {
        const entry = await Journal.findById(req.params.id);
        if (!entry) return res.status(404).json({ error: 'Journal entry not found.' });
        await Journal.findByIdAndDelete(req.params.id);
        res.status(200).json({ message: 'Journal entry deleted successfully.' });
    } catch (err) {
        console.error('Error deleting journal:', err);
        res.status(500).json({ error: 'Error deleting journal entry.' });
    }
});

// Friend Form Submission
app.post('/neers-friends', isAuthenticated, authorize(PERMISSIONS.JOURNAL_WRITE), upload.none(), async (req, res) => {
    try {
        const { name, jobCategory, country, profilePicture, gender, personality, joinDate, thoughts } = req.body;
        if (!name || !joinDate) {
            return res.status(400).json({ error: 'Name and join date are required.' });
        }
        const date = new Date(joinDate);
        if (isNaN(date.getTime())) {
            return res.status(400).json({ error: 'Invalid join date.' });
        }

        const newNeersFriend = new NeersFriend({
            name,
            jobCategory: jobCategory || '',
            country: country || '',
            profilePicture: profilePicture || 'https://via.placeholder.com/300x150?text=No+Image',
            gender: gender || '',
            personality: personality || '',
            joinDate: date,
            thoughts: thoughts || ''
        });
        await newNeersFriend.save();
        res.status(200).json({ message: 'Friend added successfully.' });
    } catch (error) {
        console.error('Error submitting friend form:', error);
        res.status(500).json({ error: 'Error submitting friend form.' });
    }
});

// Comment Route
app.post('/comment/:id', isAuthenticated, async (req, res) => {
    try {
        const { content } = req.body;
        const story = await LifeSaved.findById(req.params.id);
        if (!story) return res.status(404).json({ error: 'Story not found.' });
        story.comments.push({ user: req.user.username, content });
        await story.save();
        res.status(200).json({ message: 'Comment posted successfully.' });
    } catch (err) {
        console.error('Error posting comment:', err);
        res.status(500).json({ error: 'Error posting comment.' });
    }
});

// Create Lives Saved / Impact Log (Writer / Owner only)
app.post('/api/life-saved', isAuthenticated, authorize(PERMISSIONS.JOURNAL_WRITE), async (req, res) => {
    try {
        const title = String(req.body.title || '').trim();
        const description = String(req.body.description || '').trim();
        const rawDate = req.body.date ? new Date(req.body.date) : new Date();
        const date = isNaN(rawDate.getTime()) ? new Date() : rawDate;
        const photo = resolveSafeLocalImage(req.body.photo, '/img/essay-sunrise-path.jpg');

        if (!title || !description) {
            return res.status(400).json({ error: 'Title and description are required.' });
        }

        const newStory = new LifeSaved({
            title: title.slice(0, 140),
            description: description.slice(0, 2000),
            photo,
            date,
            comments: []
        });
        await newStory.save();
        res.status(201).json({ message: 'Impact log saved successfully.', item: newStory });
    } catch (err) {
        console.error('Error creating impact log:', err);
        res.status(500).json({ error: 'Error saving impact log.' });
    }
});

// Search Route
app.get('/search', isAuthenticated, requireVerifiedEmail, async (req, res) => {
    try {
        const query = String(req.query.query || '').trim();
        const safeRegex = new RegExp(escapeRegExp(query), 'i');
        const entries = await Journal.find({ title: safeRegex });
        const friends = await NeersFriend.find({ name: safeRegex });
        res.render('search', { entries, friends, query, csrfToken: req.csrfToken(), error: null });
    } catch (err) {
        console.error(err);
        res.render('search', { entries: [], friends: [], query: '', error: 'Error performing search', csrfToken: req.csrfToken() });
    }
});

app.get('/friends', isAuthenticated, requireVerifiedEmail, async (req, res) => {
    try {
        const friends = await NeersFriend.find();
        res.json(friends);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

// Anonymous Message Route
app.post('/send-message', async (req, res) => {
    try {
        const msg = String(req.body.message || '').trim();
        if (!msg) {
            return res.status(400).render('anon-message', { success: null, error: 'Message content cannot be empty.', csrfToken: req.csrfToken() });
        }
        const newMessage = new Message({ content: msg });
        await newMessage.save();
        res.render('anon-message', { success: 'Message sent successfully!', error: null, csrfToken: req.csrfToken() });
    } catch (error) {
        console.error('Error saving message:', error);
        res.render('anon-message', { success: null, error: 'Error saving message. Please try again.', csrfToken: req.csrfToken() });
    }
});

// Static File Routes
app.get('/google3634443e1c428dc1.html', (req, res) => {
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(path.join(__dirname, 'views', 'google3634443e1c428dc1.html'));
});

app.get('/sitemap.xml', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'sitemap.xml'));
});

// CSRF & Safe Global Error Handler
app.use((err, req, res, next) => {
    if (err && err.code === 'EBADCSRFTOKEN') {
        if (req.originalUrl.startsWith('/api/') || req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
            return res.status(403).json({ error: 'Invalid or expired CSRF token. Please refresh the page.' });
        }
        return res.status(403).render('error', {
            error: 'Invalid or expired security token (CSRF). Please go back, refresh, and try again.',
            csrfToken: ''
        });
    }
    if (err && err.name === 'MulterError') {
        return res.status(400).json({ error: `File upload error: ${err.message}` });
    }
    console.error('Unhandled server error:', err);
    if (req.originalUrl.startsWith('/api/') || req.xhr) {
        return res.status(500).json({ error: 'An internal server error occurred.' });
    }
    return res.status(500).render('error', {
        error: 'An unexpected server error occurred.',
        csrfToken: req.csrfToken ? req.csrfToken() : ''
    });
});

// Start the server
if (process.env.NODE_ENV !== 'test' && !process.env.JEST_WORKER_ID) {
    const PORT = Number(process.env.PORT) || 3000;
    app.listen(PORT, '0.0.0.0', () => console.log(`Server running on http://0.0.0.0:${PORT}`));
}

module.exports = app;
