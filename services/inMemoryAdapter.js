const crypto = require('crypto');
const mongoose = require('mongoose');
const { PERMISSIONS, ALL_PERMISSIONS, ROLES, DEFAULT_ROLE_PERMISSIONS } = require('../config/permissions');

const inMemoryData = {};

function hashMockPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
    return `scrypt:${salt}:${derived}`;
}

function verifyMockPassword(stored, candidate) {
    if (!stored || !candidate) return false;
    if (String(stored).startsWith('scrypt:')) {
        const [, salt, expected] = String(stored).split(':');
        const derived = crypto.scryptSync(String(candidate), salt, 32).toString('hex');
        return crypto.timingSafeEqual(Buffer.from(derived, 'hex'), Buffer.from(expected, 'hex'));
    }
    return String(stored) === String(candidate);
}

function getMemoryCollection(modelName) {
    if (!inMemoryData[modelName]) {
        inMemoryData[modelName] = [];
        if (modelName === 'Idol') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), name: "Steve Jobs", quote: "The only way to do great work is to love what you do.", image: "/img/zuck.jpg" },
                { _id: new mongoose.Types.ObjectId(), name: "Ratan Tata", quote: "I don't believe in taking right decisions. I take decisions and then make them right.", image: "/img/ratan.jpg" }
            ];
        } else if (modelName === 'Journal') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), title: "First Entry", content: "Welcome to Neer's Journal!", headingColor: "#333333", contentColor: "#555555", boxColor: "#f3f4f6", mood: "Happy", tags: ["welcome"], createdAt: new Date() }
            ];
        } else if (modelName === 'NeersFriend') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), name: "Alice", jobCategory: "Software Engineer", country: "USA", profilePicture: "/img/user.png", gender: "Female", personality: "INFJ", joinDate: new Date(), thoughts: "Offline testing is great!" }
            ];
        } else if (modelName === 'Skill') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), name: 'Full Stack Development', desc: 'Building modern web applications and improving software engineering skills.', progress: 70, icon: 'fa-code', status: 'In Progress', category: 'Web Engineering', updatedAt: new Date() },
                { _id: new mongoose.Types.ObjectId(), name: 'Backend Engineering', desc: 'Designing resilient APIs, indexing strategies, and secure authentication systems.', progress: 65, icon: 'fa-server', status: 'Active Study', category: 'Backend', updatedAt: new Date() },
                { _id: new mongoose.Types.ObjectId(), name: 'App Development', desc: 'Learning and building cross-platform mobile applications.', progress: 30, icon: 'fa-mobile-alt', status: 'Active Study', category: 'Mobile', updatedAt: new Date() },
                { _id: new mongoose.Types.ObjectId(), name: 'AI Application Development', desc: 'Integrating practical language models, retrieval pipelines, and intelligent tools.', progress: 45, icon: 'fa-robot', status: 'In Progress', category: 'AI / ML', updatedAt: new Date() }
            ];
        } else if (modelName === 'Project') {
            inMemoryData[modelName] = [
                {
                    _id: new mongoose.Types.ObjectId(),
                    title: 'MoveOn',
                    desc: 'A mindful mobile companion designed to help reflect, let go, and build intentional daily momentum.',
                    progress: 65,
                    startDate: new Date('2025-11-01'),
                    date: new Date('2026-06-30'),
                    icon: 'fa-mobile-alt',
                    category: 'Mobile App',
                    status: 'Active',
                    techStack: ['React Native', 'Node.js', 'MongoDB'],
                    thumbnail: '/img/proj-moveon.jpg',
                    githubUrl: 'https://github.com/Nee-sudo',
                    liveUrl: '',
                    showInEngagements: true,
                    isFeaturedPortfolio: true
                },
                {
                    _id: new mongoose.Types.ObjectId(),
                    title: 'Throw Your Text',
                    desc: 'Lightweight ephemeral clipboard engine to transfer snippets between devices without sign-in friction.',
                    progress: 85,
                    startDate: new Date('2025-07-10'),
                    date: new Date('2026-02-15'),
                    icon: 'fa-paper-plane',
                    category: 'Web Utility',
                    status: 'Active',
                    techStack: ['Express.js', 'WebSockets', 'EJS'],
                    thumbnail: '/img/proj-throwtext.jpg',
                    githubUrl: 'https://github.com/Nee-sudo',
                    liveUrl: 'https://throw-your-text.onrender.com/',
                    showInEngagements: true,
                    isFeaturedPortfolio: true
                },
                {
                    _id: new mongoose.Types.ObjectId(),
                    title: 'One Earth One Family',
                    desc: 'A global community portal promoting international dialogues, native speech coaching, and cultural exchange.',
                    progress: 40,
                    startDate: new Date('2025-10-15'),
                    date: new Date('2026-08-30'),
                    icon: 'fa-globe-americas',
                    category: 'Social Platform',
                    status: 'Active',
                    techStack: ['Node.js', 'Tailwind CSS', 'MongoDB'],
                    thumbnail: '/img/proj-oneearth.jpg',
                    githubUrl: 'https://github.com/Nee-sudo',
                    liveUrl: '',
                    showInEngagements: true,
                    isFeaturedPortfolio: true
                },
                {
                    _id: new mongoose.Types.ObjectId(),
                    title: "Neer's Chronicle Sanctuary",
                    desc: 'A refined digital sanctuary housing personal essays, protected media vaults, project labs, and daily reflections.',
                    progress: 100,
                    startDate: new Date('2024-02-01'),
                    date: new Date('2026-01-15'),
                    icon: 'fa-feather-alt',
                    category: 'Full Stack',
                    status: 'Completed',
                    techStack: ['EJS', 'Tailwind CSS', 'Express.js', 'MongoDB'],
                    thumbnail: '/img/proj-taskmanager.jpg',
                    githubUrl: 'https://github.com/Nee-sudo',
                    liveUrl: '/',
                    showInEngagements: false,
                    isFeaturedPortfolio: true
                }
            ];
        } else if (modelName === 'Study') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), topic: 'Advanced Algorithms', status: 'In Progress', progress: 65, lastReviewedAt: new Date() },
                { _id: new mongoose.Types.ObjectId(), topic: 'Distributed Systems', status: 'Starting Soon', progress: 20, lastReviewedAt: new Date() },
                { _id: new mongoose.Types.ObjectId(), topic: 'Design Patterns', status: 'Revisiting', progress: 75, lastReviewedAt: new Date() },
                { _id: new mongoose.Types.ObjectId(), topic: 'UI/UX Editorial Design', status: 'Ongoing Study', progress: 80, lastReviewedAt: new Date() }
            ];
        } else if (modelName === 'Deadline') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), task: 'Portfolio v2 Launch', date: new Date('2026-03-15'), status: 'In Progress' },
                { _id: new mongoose.Types.ObjectId(), task: 'Bug Fix Sprint End', date: new Date('2026-01-20'), status: 'Completed' },
                { _id: new mongoose.Types.ObjectId(), task: 'New Feature Pitch', date: new Date('2026-04-05'), status: 'Pending' },
                { _id: new mongoose.Types.ObjectId(), task: 'Data Analysis Report', date: new Date('2026-05-10'), status: 'Pending' }
            ];
        } else if (modelName === 'Activity') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), title: "What I'm Focusing On Right Now", tag: 'System Design', text: "Trying to learn system design — diving deep into indexing strategies, query planning, connection pooling, and resilient backend architecture." }
            ];
        } else if (modelName === 'LanguageProgress') {
            inMemoryData[modelName] = [
                { _id: new mongoose.Types.ObjectId(), name: 'Hindi', flagCode: 'in', proficiency: 'Native / Fluent', learningStatus: 'Native', progress: 100, description: 'Mother tongue and primary spoken language.' },
                { _id: new mongoose.Types.ObjectId(), name: 'English', flagCode: 'gb', proficiency: 'Fluent / Professional', learningStatus: 'Fluent', progress: 95, description: 'Technical writing, engineering, and daily communication.' },
                { _id: new mongoose.Types.ObjectId(), name: 'Russian', flagCode: 'ru', proficiency: 'Intermediate / Conversational', learningStatus: 'Currently Learning', progress: 65, description: 'Conversational practice, reading Cyrillic, and vocabulary growth.' }
            ];
        } else if (modelName === 'ProductivityLog') {
            inMemoryData[modelName] = [];
        } else if (modelName === 'JournalUser') {
            inMemoryData[modelName] = [
                enrichMockUser({
                    _id: new mongoose.Types.ObjectId(),
                    username: 'neer_7007',
                    email: 'neer_7007@neersjournal.local',
                    displayName: 'Neeraj Chauhan',
                    password: hashMockPassword('neer_7007'),
                    isAdmin: true,
                    role: ROLES.SUPER_ADMIN,
                    status: 'Active',
                    emailVerified: true,
                    membershipTier: 'premium',
                    permissions: ALL_PERMISSIONS,
                    failedLoginAttempts: 0,
                    accountLocked: false,
                    activeSessions: [],
                    savedArticles: [],
                    createdAt: new Date(),
                    updatedAt: new Date()
                })
            ];
        } else if (modelName === 'AuditLog') {
            inMemoryData[modelName] = [];
        }
    }
    return inMemoryData[modelName];
}

function enrichMockUser(u) {
    if (!u) return u;
    if (!u.role) u.role = u.isAdmin ? ROLES.SUPER_ADMIN : ROLES.USER;
    if (!u.status) u.status = 'Active';
    if (!u.permissions) u.permissions = u.isAdmin ? ALL_PERMISSIONS : [];
    if (typeof u.emailVerified !== 'boolean') u.emailVerified = Boolean(u.isAdmin);
    if (!u.membershipTier) u.membershipTier = u.isAdmin ? 'premium' : 'registered';
    if (!Array.isArray(u.savedArticles)) u.savedArticles = [];
    if (!Array.isArray(u.activeSessions)) u.activeSessions = [];

    u.hasPermission = function(perm) {
        if (this.accountLocked && this.lockUntil && new Date(this.lockUntil) > new Date()) return false;
        if (this.status !== 'Active') return false;
        if (this.role === ROLES.SUPER_ADMIN || this.isAdmin) return true;
        if (Array.isArray(this.permissions) && this.permissions.includes(perm)) return true;
        const roleDefaultPerms = DEFAULT_ROLE_PERMISSIONS[this.role] || [];
        return roleDefaultPerms.includes(perm);
    };

    u.getEffectivePermissions = function() {
        if (this.role === ROLES.SUPER_ADMIN || this.isAdmin) return ALL_PERMISSIONS;
        const roleDefaultPerms = DEFAULT_ROLE_PERMISSIONS[this.role] || [];
        const customPerms = Array.isArray(this.permissions) ? this.permissions : [];
        return Array.from(new Set([...roleDefaultPerms, ...customPerms]));
    };

    u.setPassword = function(newPassword, cb) {
        this.password = hashMockPassword(newPassword);
        if (typeof cb === 'function') cb(null, this);
        return Promise.resolve(this);
    };

    u.authenticate = function(candidatePassword, cb) {
        const ok = verifyMockPassword(this.password, candidatePassword);
        if (typeof cb === 'function') {
            if (ok) cb(null, this);
            else cb(null, false, { message: 'Incorrect password' });
        }
        return Promise.resolve(ok ? { user: this } : { user: false });
    };

    u.save = async function() {
        const col = getMemoryCollection('JournalUser');
        if (!this._id) this._id = new mongoose.Types.ObjectId();
        this.updatedAt = new Date();
        if (!this.createdAt) this.createdAt = new Date();
        const idx = col.findIndex(item => String(item._id) === String(this._id));
        if (idx !== -1) col[idx] = this;
        else col.push(this);
        return this;
    };

    u.toObject = function() {
        const copy = { ...this };
        delete copy.save;
        delete copy.setPassword;
        delete copy.authenticate;
        delete copy.hasPermission;
        delete copy.getEffectivePermissions;
        delete copy.toObject;
        return copy;
    };

    return u;
}

function attachModelMethods(doc, modelName) {
    if (!doc || typeof doc !== 'object') return doc;
    if (modelName === 'JournalUser') return enrichMockUser(doc);
    if (typeof doc.save !== 'function') {
        doc.save = async function() {
            const col = getMemoryCollection(modelName);
            if (!this._id) this._id = new mongoose.Types.ObjectId();
            this.updatedAt = new Date();
            if (!this.createdAt) this.createdAt = new Date();
            const idx = col.findIndex(item => String(item._id) === String(this._id));
            if (idx !== -1) col[idx] = this;
            else col.push(this);
            return this;
        };
    }
    if (typeof doc.toObject !== 'function') {
        doc.toObject = function() {
            const copy = { ...this };
            delete copy.save;
            delete copy.toObject;
            return copy;
        };
    }
    return doc;
}

function matchesCondition(itemVal, cond) {
    if (cond instanceof RegExp) {
        return cond.test(String(itemVal ?? ''));
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
        if ('$ne' in cond) {
            return String(itemVal) !== String(cond.$ne);
        }
        if ('$in' in cond && Array.isArray(cond.$in)) {
            const set = cond.$in.map(v => String(v));
            if (Array.isArray(itemVal)) return itemVal.some(v => set.includes(String(v)));
            return set.includes(String(itemVal));
        }
        if ('$nin' in cond && Array.isArray(cond.$nin)) {
            const set = cond.$nin.map(v => String(v));
            return !set.includes(String(itemVal));
        }
        const hasRangeOp = '$gt' in cond || '$gte' in cond || '$lt' in cond || '$lte' in cond;
        if (hasRangeOp) {
            const itemMs = new Date(itemVal).getTime();
            if ('$gt' in cond && !(itemMs > new Date(cond.$gt).getTime())) return false;
            if ('$gte' in cond && !(itemMs >= new Date(cond.$gte).getTime())) return false;
            if ('$lt' in cond && !(itemMs < new Date(cond.$lt).getTime())) return false;
            if ('$lte' in cond && !(itemMs <= new Date(cond.$lte).getTime())) return false;
            return true;
        }
        if ('$regex' in cond) {
            const flags = typeof cond.$options === 'string' ? cond.$options : '';
            const re = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(String(cond.$regex), flags);
            return re.test(String(itemVal ?? ''));
        }
        if ('$exists' in cond) {
            return cond.$exists ? itemVal !== undefined : itemVal === undefined;
        }
    }
    if (cond === undefined) return true;
    if (cond === null) return itemVal === null || itemVal === undefined;
    return String(itemVal) === String(cond);
}

function matchesFilter(item, filter) {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const key of Object.keys(filter)) {
        if (key === '$or' && Array.isArray(filter.$or)) {
            if (!filter.$or.some(sub => matchesFilter(item, sub))) return false;
            continue;
        }
        if (key === '$and' && Array.isArray(filter.$and)) {
            if (!filter.$and.every(sub => matchesFilter(item, sub))) return false;
            continue;
        }
        if (!matchesCondition(item[key], filter[key])) {
            return false;
        }
    }
    return true;
}

function applyPopulate(docs, query) {
    const popMap = query._mongooseOptions && query._mongooseOptions.populate;
    if (!popMap) return docs;
    const popEntries = popMap instanceof Map ? Array.from(popMap.values()) : Object.values(popMap);
    if (!popEntries || popEntries.length === 0) return docs;

    const schemaPaths = query.model && query.model.schema ? query.model.schema.paths : {};

    const populateSingle = (doc) => {
        if (!doc) return doc;
        const clone = { ...doc };
        for (const popOpt of popEntries) {
            const pathName = popOpt.path;
            const pathDef = schemaPaths[pathName];
            const refModel = (popOpt.model && popOpt.model.modelName)
                || (pathDef && pathDef.options && pathDef.options.ref)
                || (pathDef && pathDef.caster && pathDef.caster.options && pathDef.caster.options.ref);
            if (!refModel) continue;
            const refCol = getMemoryCollection(refModel);
            const val = clone[pathName];
            if (Array.isArray(val)) {
                clone[pathName] = val
                    .map(id => refCol.find(r => String(r._id) === String(id)))
                    .filter(Boolean)
                    .map(r => attachModelMethods({ ...r }, refModel));
            } else if (val) {
                const found = refCol.find(r => String(r._id) === String(val));
                if (found) clone[pathName] = attachModelMethods({ ...found }, refModel);
            }
        }
        return attachModelMethods(clone, query.model.modelName);
    };

    return Array.isArray(docs) ? docs.map(populateSingle) : populateSingle(docs);
}

function installInMemoryAdapter(User, isInMemoryFn) {
    const originalExec = mongoose.Query.prototype.exec;
    mongoose.Query.prototype.exec = async function() {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            const modelName = this.model.modelName;
            const opType = this.op;
            const filter = this.getFilter() || {};
            const update = this.getUpdate();
            const options = this.getOptions ? this.getOptions() : (this.options || {});
            const collection = getMemoryCollection(modelName);

            if (opType === 'countDocuments') {
                return collection.filter(item => matchesFilter(item, filter)).length;
            }

            if (opType === 'find') {
                let results = collection.filter(item => matchesFilter(item, filter));
                if (options.sort) {
                    const sortEntries = Object.entries(options.sort);
                    results = [...results].sort((a, b) => {
                        for (const [field, dir] of sortEntries) {
                            const av = a[field] instanceof Date ? a[field].getTime() : a[field];
                            const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
                            if (av < bv) return dir < 0 ? 1 : -1;
                            if (av > bv) return dir < 0 ? -1 : 1;
                        }
                        return 0;
                    });
                }
                if (options.skip) results = results.slice(Number(options.skip));
                if (options.limit) results = results.slice(0, Number(options.limit));
                results = results.map(item => attachModelMethods({ ...item }, modelName));
                return applyPopulate(results, this);
            }

            if (opType === 'findOne' || opType === 'findById') {
                let item = collection.find(doc => matchesFilter(doc, filter)) || null;
                if (!item) return null;
                item = attachModelMethods(item, modelName);
                return applyPopulate(item, this);
            }

            if (opType === 'findOneAndDelete' || opType === 'findByIdAndDelete' || opType === 'deleteOne') {
                const index = collection.findIndex(doc => matchesFilter(doc, filter));
                if (index !== -1) {
                    return collection.splice(index, 1)[0];
                }
                return null;
            }

            if (opType === 'deleteMany') {
                let deletedCount = 0;
                for (let i = collection.length - 1; i >= 0; i--) {
                    if (matchesFilter(collection[i], filter)) {
                        collection.splice(i, 1);
                        deletedCount++;
                    }
                }
                return { deletedCount };
            }

            if (opType === 'findOneAndUpdate' || opType === 'findByIdAndUpdate') {
                let index = collection.findIndex(doc => matchesFilter(doc, filter));
                const isInsert = index === -1 && Boolean(options.upsert);
                if (isInsert) {
                    const baseDoc = { _id: filter._id || new mongoose.Types.ObjectId(), createdAt: new Date() };
                    for (const [k, v] of Object.entries(filter)) {
                        if (!k.startsWith('$') && (typeof v !== 'object' || v === null || v instanceof mongoose.Types.ObjectId)) {
                            baseDoc[k] = v;
                        }
                    }
                    collection.push(baseDoc);
                    index = collection.length - 1;
                }
                if (index !== -1) {
                    const target = collection[index];
                    if (update) {
                        const hasOperators = Object.keys(update).some(k => k.startsWith('$'));
                        if (!hasOperators) {
                            Object.assign(target, update);
                        } else {
                            if (isInsert && update.$setOnInsert) {
                                Object.assign(target, update.$setOnInsert);
                            }
                            if (update.$set) {
                                Object.assign(target, update.$set);
                            }
                            if (update.$max) {
                                for (const [field, val] of Object.entries(update.$max)) {
                                    if (target[field] === undefined || val > target[field]) {
                                        target[field] = val;
                                    }
                                }
                            }
                            if (update.$addToSet) {
                                for (const [field, val] of Object.entries(update.$addToSet)) {
                                    if (!Array.isArray(target[field])) target[field] = [];
                                    const values = (val && typeof val === 'object' && Array.isArray(val.$each)) ? val.$each : [val];
                                    for (const entry of values) {
                                        if (!target[field].some(existing => String(existing) === String(entry))) {
                                            target[field].push(entry);
                                        }
                                    }
                                }
                            }
                            if (update.$push) {
                                for (const [field, val] of Object.entries(update.$push)) {
                                    if (!Array.isArray(target[field])) target[field] = [];
                                    const values = (val && typeof val === 'object' && Array.isArray(val.$each)) ? val.$each : [val];
                                    for (const entry of values) target[field].push(entry);
                                }
                            }
                        }
                    }
                    target.updatedAt = new Date();
                    return attachModelMethods(target, modelName);
                }
                return null;
            }

            return [];
        }
        return originalExec.apply(this, arguments);
    };

    const originalSave = mongoose.Model.prototype.save;
    mongoose.Model.prototype.save = async function() {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            const modelName = this.constructor.modelName;
            const collection = getMemoryCollection(modelName);
            if (!this._id) this._id = new mongoose.Types.ObjectId();
            if (!this.createdAt) this.createdAt = new Date();
            this.updatedAt = new Date();

            const obj = this.toObject ? this.toObject() : { ...this };
            const existingIndex = collection.findIndex(item => String(item._id) === String(this._id));
            if (existingIndex !== -1) {
                collection[existingIndex] = obj;
            } else {
                collection.push(obj);
            }
            return attachModelMethods(this, modelName);
        }
        return originalSave.apply(this, arguments);
    };

    const originalDeleteMany = mongoose.Model.deleteMany;
    mongoose.Model.deleteMany = async function(filter = {}) {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            const collection = getMemoryCollection(this.modelName);
            let deletedCount = 0;
            for (let i = collection.length - 1; i >= 0; i--) {
                if (matchesFilter(collection[i], filter)) {
                    collection.splice(i, 1);
                    deletedCount++;
                }
            }
            return { deletedCount };
        }
        return originalDeleteMany.apply(this, arguments);
    };

    const originalUpdateMany = mongoose.Model.updateMany;
    mongoose.Model.updateMany = async function(filter = {}, update = {}) {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            const collection = getMemoryCollection(this.modelName);
            let modifiedCount = 0;
            let matchedCount = 0;
            for (const target of collection) {
                if (matchesFilter(target, filter)) {
                    matchedCount++;
                    if (update.$set) Object.assign(target, update.$set);
                    if (update.$push) {
                        for (const [field, val] of Object.entries(update.$push)) {
                            if (!Array.isArray(target[field])) target[field] = [];
                            const values = (val && typeof val === 'object' && Array.isArray(val.$each)) ? val.$each : [val];
                            for (const entry of values) target[field].push(entry);
                        }
                    }
                    target.updatedAt = new Date();
                    modifiedCount++;
                }
            }
            return { matchedCount, modifiedCount };
        }
        return originalUpdateMany.apply(this, arguments);
    };

    const originalCreate = mongoose.Model.create;
    mongoose.Model.create = async function(docs) {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            if (Array.isArray(docs)) {
                const created = [];
                for (const d of docs) {
                    const inst = new this(d);
                    await inst.save();
                    created.push(inst);
                }
                return created;
            }
            const inst = new this(docs);
            await inst.save();
            return inst;
        }
        return originalCreate.apply(this, arguments);
    };

    const originalInsertMany = mongoose.Model.insertMany;
    mongoose.Model.insertMany = async function(docs) {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            const collection = getMemoryCollection(this.modelName);
            const addedDocs = docs.map(d => {
                const doc = d instanceof mongoose.Model ? d.toObject() : { ...d };
                if (!doc._id) doc._id = new mongoose.Types.ObjectId();
                if (!doc.createdAt) doc.createdAt = new Date();
                doc.updatedAt = new Date();
                collection.push(doc);
                return attachModelMethods(doc, this.modelName);
            });
            return addedDocs;
        }
        return originalInsertMany.apply(this, arguments);
    };

    const originalRegister = User.register;
    User.register = function(user, password, cb) {
        if (isInMemoryFn() || mongoose.connection.readyState !== 1) {
            const collection = getMemoryCollection('JournalUser');
            const existing = collection.find(u =>
                (u.username && u.username.toLowerCase() === String(user.username || '').toLowerCase()) ||
                (u.email && u.email.toLowerCase() === String(user.email || '').toLowerCase())
            );
            if (existing) return cb(new Error('A user with the given username or email is already registered'));

            const userObj = typeof user.toObject === 'function' ? user.toObject() : { ...user };
            userObj._id = userObj._id || new mongoose.Types.ObjectId();
            userObj.password = hashMockPassword(password);
            if (!userObj.role) userObj.role = userObj.isAdmin ? ROLES.SUPER_ADMIN : ROLES.USER;
            if (!userObj.status) userObj.status = 'Active';
            if (!userObj.permissions) userObj.permissions = userObj.isAdmin ? ALL_PERMISSIONS : [];
            userObj.createdAt = new Date();
            userObj.updatedAt = new Date();
            enrichMockUser(userObj);

            collection.push(userObj);
            return cb(null, userObj);
        }
        return originalRegister.apply(this, arguments);
    };
}

module.exports = {
    getMemoryCollection,
    enrichMockUser,
    installInMemoryAdapter,
    hashMockPassword,
    verifyMockPassword
};
