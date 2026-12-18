// models/adminData.js
const mongoose = require('mongoose');

const skillSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  desc: { type: String, trim: true, maxlength: 500, default: '' },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  icon: { type: String, trim: true, default: 'fa-brain' },
  status: {
    type: String,
    enum: ['Active Study', 'In Progress', 'Paused', 'Completed'],
    default: 'Active Study'
  },
  category: { type: String, trim: true, maxlength: 60, default: 'Engineering' }
}, { timestamps: true });

const projectSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 140 },
  desc: { type: String, trim: true, maxlength: 800, default: '' },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  startDate: { type: Date },
  date: { type: Date },
  icon: { type: String, trim: true, default: 'fa-laptop-code' },
  category: { type: String, trim: true, maxlength: 60, default: 'Web App' },
  status: {
    type: String,
    enum: ['Active', 'Planning', 'Paused', 'Completed'],
    default: 'Active'
  },
  techStack: [{ type: String, trim: true, maxlength: 40 }],
  thumbnail: { type: String, trim: true, maxlength: 300, default: '' },
  githubUrl: { type: String, trim: true, maxlength: 300, default: '' },
  liveUrl: { type: String, trim: true, maxlength: 300, default: '' },
  showInEngagements: { type: Boolean, default: true },
  isFeaturedPortfolio: { type: Boolean, default: false }
}, { timestamps: true });

const studySchema = new mongoose.Schema({
  topic: { type: String, required: true, trim: true, maxlength: 140 },
  status: {
    type: String,
    enum: ['In Progress', 'Starting Soon', 'Revisiting', 'Ongoing Study', 'Completed'],
    default: 'In Progress'
  },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  lastReviewedAt: { type: Date, default: Date.now },
  notes: { type: String, trim: true, maxlength: 300, default: '' }
}, { timestamps: true });

const deadlineSchema = new mongoose.Schema({
  task: { type: String, required: true, trim: true, maxlength: 160 },
  date: { type: Date },
  status: {
    type: String,
    enum: ['Pending', 'In Progress', 'Completed'],
    default: 'Pending'
  }
}, { timestamps: true });

const activitySchema = new mongoose.Schema({
  text: { type: String, trim: true, maxlength: 1200, default: '' },
  title: { type: String, trim: true, maxlength: 120, default: "What I'm Focusing On Right Now" },
  tag: { type: String, trim: true, maxlength: 60, default: 'Primary Focus' }
}, { timestamps: true });

const languageProgressSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  flagCode: { type: String, trim: true, lowercase: true, maxlength: 10, default: 'globe' },
  proficiency: { type: String, required: true, trim: true, maxlength: 80 },
  learningStatus: {
    type: String,
    enum: ['Native', 'Fluent', 'Proficient', 'Currently Learning', 'Practicing', 'Paused'],
    default: 'Currently Learning'
  },
  progress: { type: Number, min: 0, max: 100, default: 50 },
  description: { type: String, trim: true, maxlength: 240, default: '' }
}, { timestamps: true });

const productivityLogSchema = new mongoose.Schema({
  date: { type: Date, required: true },
  studyResearch: { type: Number, min: 0, max: 100, default: 0 },
  goalsMet: { type: Number, min: 0, max: 100, default: 0 },
  pendingSprintWork: { type: Number, min: 0, max: 100, default: 0 },
  note: { type: String, trim: true, maxlength: 300, default: '' }
}, { timestamps: true });

module.exports = {
  Skill: mongoose.models.Skill || mongoose.model('Skill', skillSchema),
  Project: mongoose.models.Project || mongoose.model('Project', projectSchema),
  Study: mongoose.models.Study || mongoose.model('Study', studySchema),
  Deadline: mongoose.models.Deadline || mongoose.model('Deadline', deadlineSchema),
  Activity: mongoose.models.Activity || mongoose.model('Activity', activitySchema),
  LanguageProgress: mongoose.models.LanguageProgress || mongoose.model('LanguageProgress', languageProgressSchema),
  ProductivityLog: mongoose.models.ProductivityLog || mongoose.model('ProductivityLog', productivityLogSchema)
};
