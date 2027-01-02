import express from 'express';
import cors from 'cors';
import { registerLeads, leadFields, ENQUIRY_FIELDS } from './leads.js';
import mongoose from 'mongoose';
import { listingRoutes, readDetails } from './listings.js';
import { sampleRoutes } from './samples/index.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { createApiV1, errorHandler as apiV1Errors } from './src/api-v1/index.js';
import { createSessions } from './src/api-v1/sessions.js';

// Local demo only. Set MONGO_URL and JWT_SECRET before going live.
try { process.loadEnvFile(); } catch {}
const production = process.env.NODE_ENV === 'production';
const allowedOrigins = String(process.env.CORS_ORIGIN ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
let url = process.env.MONGO_URL;
if (!url) {
  if (production) throw new Error('MONGO_URL is required in production; MongoMemoryServer is development-only.');
  mkdirSync('data', { recursive: true });
  console.log('Starting local MongoDB (first run downloads it)...');
  const m = await MongoMemoryServer.create({ instance: { dbPath: 'data', storageEngine: 'wiredTiger', launchTimeout: 60000 } });
  url = m.getUri('realestate');
}
if (production && !process.env.JWT_SECRET) throw new Error('JWT_SECRET is required in production.');
if (production && !allowedOrigins.length) throw new Error('Set CORS_ORIGIN to the deployed frontend origin in production.');
if (!process.env.JWT_SECRET && !existsSync('.secret')) {
  mkdirSync('data', { recursive: true });
  writeFileSync('.secret', randomBytes(32).toString('hex'));
}
const SECRET = process.env.JWT_SECRET || readFileSync('.secret', 'utf8');
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});
await mongoose.connect(url);
const { Schema, model } = mongoose;
const User = model('User', new Schema({ email: { type: String, unique: true }, password: String, role: { type: String, default: 'user' }, name: String, until: Date, disabled: Boolean, adminId: Schema.Types.ObjectId }));
if (production && !(await User.exists({ role: 'superadmin' }))) {
  const email = String(process.env.BOOTSTRAP_SUPERADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = String(process.env.BOOTSTRAP_SUPERADMIN_PASSWORD ?? '');
  if (!email && !password) {
    console.warn('No superadmin exists yet. Set BOOTSTRAP_SUPERADMIN_EMAIL and BOOTSTRAP_SUPERADMIN_PASSWORD to create the first one.');
  } else {
    if (!email || !email.includes('@') || password.length < 12) {
      throw new Error('Set a valid BOOTSTRAP_SUPERADMIN_EMAIL and a BOOTSTRAP_SUPERADMIN_PASSWORD of at least 12 characters.');
    }
    if (await User.exists({ email })) {
      throw new Error('Bootstrap superadmin email already belongs to another account. Choose a new email or resolve the account in MongoDB.');
    }
    await User.create({ name: 'Super Admin', email, password: await bcrypt.hash(password, 12), role: 'superadmin' });
    console.log('Initial superadmin account created. Sign in at /superadmin and change its password.');
  }
}
const submitted = function () { return this.status !== 'draft'; };
// status: draft, pending, approved, rejected or archived (removed by its owner)
const Property = model('Property', new Schema({
  title: { type: String, required: submitted, default: '' }, area: { type: String, required: submitted, default: '' },
  bhk: { type: Number, default: 0 }, type: { type: String, default: 'Flat' }, listing: { type: String, default: 'Sale' }, price: { type: Number, required: submitted, min: 1 },
  bathrooms: { type: Number, default: 0 }, areaSqft: { type: Number, default: 0 }, possession: { type: String, default: '' }, description: { type: String, default: '' },
  images: { type: [String], default: [] }, panorama: { type: String, default: '' },
  sample: Boolean, // Made-up listing from samples/. Not set on real ones.
  rejectionReason: { type: String, select: false }, authorityConfirmedAt: { type: Date, select: false },
  status: { type: String, default: 'pending' }, owner: Schema.Types.ObjectId }, { timestamps: true }));
const Enquiry = model('Enquiry', new Schema({ property: { type: Schema.Types.ObjectId, ref: 'Property' }, email: String, phone: { type: String, match: /^\d{10}$/, required: true }, owner: Schema.Types.ObjectId, sender: Schema.Types.ObjectId, ...leadFields }));
const Rent = model('Rent', new Schema({ owner: Schema.Types.ObjectId, tenant: { type: String, required: true }, property: { type: String, required: true }, amount: { type: Number, required: true, min: 1 }, paid: [String] }));

if (!process.env.MONGO_URL && !(await User.exists({ role: 'admin' }))) {
  const until = new Date(); until.setMonth(until.getMonth() + 12);
  await User.create({ email: 'admin@realestate.test', password: await bcrypt.hash('admin12345', 10), role: 'admin', until });
  await Property.create([
    { title: 'Lake View Residency', area: 'Velachery', bhk: 2, price: 58, status: 'approved' },
    { title: 'Metro Heights', area: 'Porur', bhk: 2, price: 64, status: 'approved' },
    { title: 'Palm Grove Villa', area: 'Sholinganallur', bhk: 3, price: 125, status: 'approved' },
    { title: 'Green Meadows', area: 'Coimbatore', bhk: 3, price: 72, status: 'approved' },
    { title: 'Temple City Homes', area: 'Madurai', bhk: 2, price: 42, status: 'approved' }]);
}
  if (!process.env.MONGO_URL) {
    const demoAdmin = await User.findOne({ email: 'admin@realestate.test', role: 'admin', until: { $exists: false } });
    if (demoAdmin) { demoAdmin.until = new Date(); demoAdmin.until.setMonth(demoAdmin.until.getMonth() + 12); await demoAdmin.save(); }
  }
if (!process.env.MONGO_URL && !(await User.exists({ role: 'superadmin' }))) {
  await User.create({ name: 'Super Admin', email: 'superadmin@realestate.test', password: await bcrypt.hash('super12345', 10), role: 'superadmin' });
  const demo = await User.findOne({ email: 'admin@realestate.test' });
  if (demo) await Property.updateMany({ owner: null }, { owner: demo._id });
}
const active = u => Boolean(u?.until && u.until > new Date());
const blocked = u => u.disabled ? 'This account is disabled' : u.role === 'admin' && !active(u) ? 'Admin subscription expired. Please renew by contacting the superadmin.' : null;
const addMonths = (from, m) => { const d = new Date(Math.max(Date.now(), from?.getTime() ?? 0)); d.setMonth(d.getMonth() + m); return d; };

const app = express();
app.use(cors({ origin: production ? allowedOrigins : true }), express.json());
const propertyUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 9, fields: 20 },
  fileFilter: (req, file, done) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return done(new Error('Upload JPG, PNG, or WebP images only.'));
    done(null, true);
  }
}).fields([{ name: 'images', maxCount: 8 }, { name: 'panorama', maxCount: 1 }]);
const parsePropertyUpload = (req, res, next) => propertyUpload(req, res, error => {
  if (!error) return next();
  const status = error instanceof multer.MulterError ? (error.code === 'LIMIT_FILE_SIZE' || error.code === 'LIMIT_FILE_COUNT' ? 413 : 400) : 400;
  return res.status(status).json({ error: error.message || 'Invalid property photo upload.' });
});
const uploadImage = (file, folder) => new Promise((resolve, reject) => {
  const stream = cloudinary.uploader.upload_stream({ folder, resource_type: 'image' }, (error, result) => {
    if (error) reject(error);
    else resolve({ url: result.secure_url, publicId: result.public_id });
  });
  stream.end(file.buffer);
});
app.get('/healthz', (req, res) => res.json({ ok: true, database: mongoose.connection.readyState === 1 }));
const reply = u => ({ token: jwt.sign({ id: u.id, email: u.email, role: u.role }, SECRET, { expiresIn: '7d' }), role: u.role, email: u.email, until: u.until, subscriptionActive: u.role === 'admin' ? active(u) : true });
const sessions = createSessions({ secret: SECRET });
// adminId only records which business reviews a buyer's own listings. It must never decide whether the buyer can sign in.
const linkBusiness = async u => {
  if (u.role !== 'user' || u.adminId) return;
  const previous = await Enquiry.findOne({ sender: u._id, owner: { $ne: null } }).sort('_id').select('owner');
  if (previous) { u.adminId = previous.owner; await u.save(); }
};
// Accepts the website's 7-day token and the app's short access token.
const authenticate = async header => {
  const loggedOut = { status: 401, error: 'Please log in' };
  let claims;
  try { claims = jwt.verify(header?.split(' ')[1], SECRET); } catch { return loggedOut; }
  if (!claims.id || claims.typ === 'refresh') return loggedOut;
  if (claims.sid && !(await sessions.isActive(claims.sid))) return loggedOut;
  const user = await User.findById(claims.id);
  if (!user) return loggedOut;
  await linkBusiness(user);
  if (blocked(user)) return { status: 403, error: blocked(user) };
  return { user };
};
const auth = async (req, res, next) => {
  const { user, status, error } = await authenticate(req.headers.authorization);
  if (!user) return res.status(status).json({ error });
  req.user = user; next();
};
const isStaff = u => u.role === 'admin' || u.role === 'superadmin';
const admin = (req, res, next) => isStaff(req.user) ? next() : res.status(403).json({ error: 'Admin only' });
const boss = (req, res, next) => req.user.role === 'superadmin' ? next() : res.status(403).json({ error: 'Super admin only' });

app.post('/api/register', async (req, res) => {
  const email = String(req.body?.email ?? ''), password = String(req.body?.password ?? '');
  if (!email.includes('@') || password.length < 8) return res.status(400).json({ error: 'Enter a valid email and a password of 8+ characters' });
  res.json(reply(await User.create({ email, password: await bcrypt.hash(password, 10) })));
});
app.post('/api/login', async (req, res) => {
  const u = await User.findOne({ email: String(req.body?.email) });
  if (!u || !(await bcrypt.compare(String(req.body?.password), u.password))) return res.status(401).json({ error: 'Wrong email or password' });
  const portal = req.body?.portal;
  if (portal === 'superadmin' ? u.role !== 'superadmin' : portal === 'admin' ? u.role !== 'admin' : isStaff(u)) return res.status(403).json({ error: isStaff(u) ? 'Use the correct staff sign-in page' : 'This is not an admin account' });
  await linkBusiness(u);
  if (blocked(u)) return res.status(403).json({ error: blocked(u) });
  res.json({ ...reply(u), subscriptionActive: u.role === 'user' ? true : active(u) });
});
app.get('/api/session', auth, async (req, res) => res.json({ role: req.user.role, email: req.user.email, until: req.user.until, subscriptionActive: req.user.role === 'admin' ? active(req.user) : true }));
app.post('/api/password', auth, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword ?? '');
  const newPassword = String(req.body?.newPassword ?? '');
  if (newPassword.length < 12) return res.status(400).json({ error: 'New password must be at least 12 characters.' });
  if (!(await bcrypt.compare(currentPassword, req.user.password))) return res.status(401).json({ error: 'Current password is incorrect.' });
  req.user.password = await bcrypt.hash(newPassword, 12);
  await req.user.save();
  await sessions.revokeAll(req.user._id);
  res.json({ message: 'Password changed. Sign in again with your new password.' });
});
const areaParts = value => [...new Set(String(value ?? '').split(',').map(part => part.trim()).filter(part => part.length > 2 && !/^\d+$/.test(part) && !['tamil nadu', 'india'].includes(part.toLowerCase())))];
const sameArea = (left, right) => areaParts(left).some(a => areaParts(right).some(b => a.toLowerCase() === b.toLowerCase() || a.toLowerCase().includes(b.toLowerCase()) || b.toLowerCase().includes(a.toLowerCase())));
app.get('/api/properties', async (req, res) => {
  const { area, bhks, types, min, max, listing = 'Sale' } = req.query, f = { status: 'approved', listing: String(listing) };
  if (types) f.type = { $in: String(types).split(',') };
  if (bhks) { const n = String(bhks).split(',').map(Number); f.$or = [{ bhk: { $in: n } }, ...(n.includes(6) ? [{ bhk: { $gte: 6 } }] : [])]; }
  if (area) {
    const terms = areaParts(area);
    const pattern = (terms.length ? terms : [String(area)]).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    f.area = { $regex: pattern, $options: 'i' };
  }
  if (min || max) f.price = { ...(min && { $gte: Number(min) }), ...(max && { $lte: Number(max) }) };
  // Samples come last, so they never push a real listing out of the 50.
  res.json(await Property.find(f).select('-owner').sort({ sample: 1, _id: 1 }).limit(50));
});
app.get('/api/properties/:id', async (req, res) => {
  const found = mongoose.isValidObjectId(req.params.id) && await Property.findOne({ _id: req.params.id, status: 'approved' }).select('-owner');
  if (!found) return res.status(404).json({ error: 'This property is no longer available' });
  res.json(found);
});
app.post('/api/properties', auth, parsePropertyUpload, async (req, res) => {
  const { title, area, bhk, price, type, listing } = req.body ?? {}, isAdmin = isStaff(req.user);
  const files = req.files ?? {};
  const images = files.images ?? [], panorama = files.panorama?.[0];
  if (!String(title ?? '').trim() || !String(area ?? '').trim() || !(Number(price) > 0)) return res.status(400).json({ error: 'Enter a property title, locality, and valid price.' });
  const problems = {}, details = readDetails(req.body ?? {}, problems);
  if (Object.keys(problems).length) return res.status(400).json({ error: Object.values(problems)[0] });
  if ((images.length || panorama) && !(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET)) {
    return res.status(503).json({ error: 'Property image storage is not configured. Add Cloudinary credentials to the backend environment.' });
  }
  let uploaded = [];
  try {
    const results = await Promise.allSettled([
      ...images.map(file => uploadImage(file, 'realestate/listings')),
      ...(panorama ? [uploadImage(panorama, 'realestate/panoramas')] : [])
    ]);
    uploaded = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    const imageUrls = uploaded.slice(0, images.length).map(asset => asset.url);
    const panoramaUrl = panorama ? uploaded[images.length]?.url : '';
    await Property.create({
      ...details, title: String(title).trim(), area: String(area).trim(), bhk: bhk || 0,
      price: Number(price), type, listing, images: imageUrls, panorama: panoramaUrl,
      owner: req.user.id, status: isAdmin ? 'approved' : 'pending'
    });
    res.status(201).json({ message: isAdmin ? 'Property published' : 'Submitted for admin approval' });
  } catch (error) {
    console.error('Property image upload failed:', error.message);
    await Promise.all(uploaded.map(asset => cloudinary.uploader.destroy(asset.publicId).catch(cleanupError => {
      console.error('Cloudinary cleanup failed:', cleanupError.message);
    })));
    res.status(502).json({ error: 'Could not upload property photos. Check Cloudinary configuration and try again.' });
  }
});
app.post('/api/enquiries', auth, async (req, res) => {
  if (!/^\d{10}$/.test(String(req.body?.phone))) return res.status(400).json({ error: 'Enter a 10-digit mobile number' });
  const p = await Property.findById(req.body?.property);
  if (p?.status !== 'approved') return res.status(404).json({ error: 'This property is no longer available' });
  if (p.sample) return res.status(409).json({ error: 'This is a sample property, so it cannot take enquiries.' });
  if (p.owner) {
    const business = await User.findById(p.owner).select('role until disabled');
    if (business?.role === 'admin' && blocked(business)) return res.status(403).json({ error: 'This property is unavailable because the business subscription has expired.' });
    if (business?.role === 'admin' && req.user.role === 'user' && !req.user.adminId) { req.user.adminId = business._id; await req.user.save(); }
  }
  if (!active(req.user) && await Enquiry.countDocuments({ sender: req.user.id }) >= 3) return res.status(402).json({ error: 'You have used 3 free enquiries. Ask the property admin to activate your subscription.' });
  await Enquiry.create({ property: p.id, phone: req.body.phone, email: req.user.email, owner: p.owner, sender: req.user.id });
  res.status(201).json({ message: 'Enquiry sent. The owner will contact you.' });
});
app.get('/api/enquiries', auth, async (req, res) =>
  res.json(await Enquiry.find(req.user.role === 'superadmin' ? {} : { $or: [{ owner: req.user.id }, { sender: req.user.id }] }).select(ENQUIRY_FIELDS).sort('-_id').populate('property', 'title')));
await registerLeads({ app, auth, blocked, User, Property, Enquiry });
app.get('/api/pending', auth, admin, async (req, res) => {
  const filter = { status: 'pending' };
  if (req.user.role !== 'superadmin') {
    const subscribers = await User.find({ role: 'user', adminId: req.user._id }).distinct('_id');
    filter.owner = { $in: subscribers };
  }
  res.json(await Property.find(filter).sort('-_id'));
});
app.patch('/api/properties/:id', auth, admin, async (req, res) => {
  if (typeof req.body?.approve !== 'boolean') return res.status(400).json({ error: 'Choose approve or reject.' });
  const filter = { _id: req.params.id, status: 'pending' };
  if (req.user.role !== 'superadmin') {
    const subscribers = await User.find({ role: 'user', adminId: req.user._id }).distinct('_id');
    filter.owner = { $in: subscribers };
  }
  // When the reviewer's screen sends the version it showed, refuse if the owner has edited the listing since.
  if (req.body.updatedAt) filter.updatedAt = new Date(req.body.updatedAt);
  const reason = String(req.body.reason ?? '').trim().slice(0, 500);
  const updated = await Property.findOneAndUpdate(filter, req.body.approve
    ? { $set: { status: 'approved' }, $unset: { rejectionReason: 1 } }
    : { $set: { status: 'rejected', rejectionReason: reason } }, { new: true });
  if (!updated) return res.status(404).json({ error: 'This listing changed or is no longer pending. Check the latest version and try again.' });
  res.json({ message: req.body.approve ? 'Property approved and published.' : 'Property rejected.' });
});
async function llm(system, text) {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5', max_tokens: 600, system: system + ' Reply in plain English.', messages: [{ role: 'user', content: String(text).slice(0, 8000) }] }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error(`Anthropic request failed with HTTP ${r.status}${d.error?.type ? ` (${d.error.type})` : ''}`);
      return null;
    }
    return d.content?.filter(c => c.type === 'text').map(c => c.text).join('') || null;
  } catch (error) { console.error('Anthropic request failed:', error.message); return null; }
}
app.get('/api/ai/status', (req, res) => res.json({ enabled: Boolean(process.env.ANTHROPIC_API_KEY?.trim()) }));
const aiUnavailable = res => res.status(process.env.ANTHROPIC_API_KEY?.trim() ? 502 : 503).json({
  error: process.env.ANTHROPIC_API_KEY?.trim()
    ? 'Claude could not complete this request. Check the server API key/model and try again.'
    : 'Claude is not configured. Set ANTHROPIC_API_KEY in backend/.env and restart the API.'
});
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const live = () => Property.find({ status: 'approved', listing: 'Sale' }).select('-owner').lean();

app.get('/api/ai/search', async (req, res) => {
  const q = String(req.query.q ?? '').toLowerCase(), all = await live();
  const bhk = q.match(/(\d)\s*(bhk|bed)/), max = q.match(/(?:under|below|within)\D*?([\d.]+)\s*(cr)?/);
  const area = all.map(p => p.area).find(a => q.includes(a.toLowerCase()));
  res.json(all.filter(p => (!bhk || p.bhk === +bhk[1]) && (!max || p.price <= max[1] * (max[2] ? 100 : 1)) && (!area || p.area === area)));
});
app.post('/api/ai/recommend', async (req, res) => {
  const ids = [].concat(req.body?.saved ?? []).map(String), all = await live();
  const liked = all.filter(p => ids.includes(String(p._id)));
  const score = p => liked.reduce((n, l) => n + (l.area === p.area) * 2 + (l.bhk === p.bhk) + (Math.abs(l.price - p.price) <= l.price * 0.2), 0);
  res.json(liked.length ? all.filter(p => !ids.includes(String(p._id)) && score(p) > 0).sort((a, b) => score(b) - score(a)).slice(0, 3) : []);
});
app.post('/api/ai/chat', auth, async (req, res) => {
  const t = String(req.body?.text ?? '');
  if (!t.trim()) return res.status(400).json({ error: 'Enter a question first.' });
  const answer = await llm('You are a helpful Tamil Nadu real estate assistant. Reply concisely in English unless the user writes in Tamil, then reply in Tamil. Say when a lawyer should verify.', t);
  if (!answer) return aiUnavailable(res);
  res.json({ answer });
});
app.post('/api/ai/describe', auth, async (req, res) => {
  const { area, bhk, price } = req.body ?? {};
  if (!String(area ?? '').trim() || !(Number(price) > 0) || !(Number(bhk) > 0)) return res.status(400).json({ error: 'Enter a locality, bedroom count, and valid price.' });
  const answer = await llm('Write a concise, appealing but factual real-estate listing in plain English. Use only the supplied facts; do not invent amenities, distances, approvals, or facilities.', JSON.stringify({ area, bhk, price_lakhs: Number(price) }));
  if (!answer) return aiUnavailable(res);
  res.json({ answer });
});
app.post('/api/ai/estimate', auth, async (req, res) => {
  const area = String(req.body?.area ?? '').trim(), bhk = Number(req.body?.bhk);
  if (!area || !(bhk > 0)) return res.status(400).json({ error: 'Enter a locality and bedroom count.' });
  // Sample prices are made up, so they must not shape an estimate.
  const all = (await live()).filter(p => !p.sample), sameBhk = all.filter(p => p.bhk === bhk);
  const local = sameBhk.filter(p => sameArea(p.area, area));
  const set = local.length >= 2 ? local : sameBhk.length ? sameBhk : all.filter(p => p.area.toLowerCase() === area.toLowerCase());
  if (!set.length) return res.json({ answer: 'No approved sale listings are available for comparison yet. Try another locality or bedroom count.', confidence: 'unavailable', comparables: 0 });
  const prices = set.map(p => p.price), center = median(prices), deviations = prices.map(p => Math.abs(p - center)), spread = Math.max(median(deviations) * 1.5, center * 0.08);
  const low = Math.max(0, Math.round(center - spread)), high = Math.round(center + spread);
  const localMatch = local.length >= 2, scope = localMatch ? `${local.length} approved ${bhk} BHK sale listings in ${area}` : `${set.length} approved sale listings across Tamil Nadu`;
  const confidence = localMatch && local.length >= 5 ? 'moderate' : 'indicative';
  res.json({ answer: `Indicative asking-price range: Rs. ${low}-${high} lakh, based on ${scope}. This is a market comparison, not a property valuation.`, low, high, median: center, comparables: set.length, confidence });
});
app.post('/api/ai/document', auth, async (req, res) => {
  const t = String(req.body?.text ?? '').trim();
  if (!t) return res.status(400).json({ error: 'Paste the document text you want reviewed.' });
  const answer = await llm('Review this property document text. Summarize key clauses, identify missing information and potential red flags, and list questions to verify. Do not claim legal certainty; advise review by a qualified local property lawyer.', t);
  if (!answer) return aiUnavailable(res);
  res.json({ answer: `${answer}\n\nThis is an AI review, not legal advice. Have the original document checked by a qualified property lawyer.` });
});
app.get('/api/fraud', auth, boss, async (req, res) => {
  const all = await Property.find({ status: { $nin: ['draft', 'archived'] }, sample: { $ne: true } }).lean(), flags = [];
  for (const p of all.filter(x => x.status === 'pending')) {
    if (all.some(o => String(o._id) !== String(p._id) && o.title.toLowerCase() === p.title.toLowerCase() && o.area === p.area)) flags.push(`${p.title}: possible duplicate`);
    const same = all.filter(o => o.status === 'approved' && o.listing === p.listing && o.bhk === p.bhk).map(o => o.price);
    if (same.length >= 3 && (p.price < median(same) * 0.4 || p.price > median(same) * 2.5)) flags.push(`${p.title}: unusual price`);
  }
  res.json({ answer: flags.join('; ') || 'No suspicious listings found.' });
});
app.get('/api/rents', auth, async (req, res) => res.json(await Rent.find({ owner: req.user.id })));
app.post('/api/rents', auth, async (req, res) => {
  const { tenant, property, amount } = req.body ?? {};
  await Rent.create({ tenant, property, amount, owner: req.user.id });
  res.json({ message: 'Rent record added' });
});
app.patch('/api/rents/:id', auth, async (req, res) => {
  await Rent.updateOne({ _id: req.params.id, owner: req.user.id }, { $addToSet: { paid: new Date().toISOString().slice(0, 7) } });
  res.json({ message: 'Marked as paid for this month' });
});
const mine = u => u.role === 'superadmin' ? {} : { owner: u._id };
sampleRoutes({ app, auth, boss, Property });
listingRoutes({ app, Property, auth, isStaff, parseUpload: parsePropertyUpload, uploadImage });
app.delete('/api/properties/:id', auth, admin, async (req, res) => {
  await Property.deleteOne({ _id: req.params.id, ...mine(req.user) });
  res.json({ message: 'Property removed' });
});
const reach = async u => u.role === 'superadmin' ? { role: { $ne: 'superadmin' } } : { role: 'user', _id: { $in: await Enquiry.distinct('sender', { owner: u._id }) } };
app.get('/api/accounts', auth, admin, async (req, res) => res.json(await User.find(await reach(req.user)).select('-password').sort('-_id')));
app.post('/api/admins', auth, boss, async (req, res) => {
  const { name, email, password, months } = req.body ?? {};
  const normalizedEmail = String(email ?? '').trim().toLowerCase();
  if (!normalizedEmail.includes('@') || String(password ?? '').length < 12 || !(Number(months) > 0)) return res.status(400).json({ error: 'Enter a valid email, a 12+ character password, and a subscription plan.' });
  if (await User.exists({ email: normalizedEmail })) return res.status(409).json({ error: 'An account already uses this email.' });
  await User.create({ name: String(name ?? '').trim(), email: normalizedEmail, password: await bcrypt.hash(String(password), 12), role: 'admin', until: addMonths(null, Number(months)) });
  res.status(201).json({ message: 'Admin created. Share the temporary password privately; they can change it from Security.' });
});
app.patch('/api/accounts/:id', auth, admin, async (req, res) => {
  const u = await User.findOne({ $and: [{ _id: req.params.id }, await reach(req.user)] });
  if (!u) return res.status(404).json({ error: 'Account not found' });
  const months = Number(req.body?.months);
  if (months > 0) u.until = addMonths(u.until, months);
  if (req.user.role === 'superadmin' && u.role === 'admin' && 'until' in req.body) {
    const until = new Date(`${String(req.body.until).slice(0, 10)}T23:59:59.999Z`);
    if (Number.isNaN(until.getTime())) return res.status(400).json({ error: 'Choose a valid subscription end date' });
    u.until = until;
  }
  if (req.user.role === 'superadmin' && 'disabled' in req.body) u.disabled = Boolean(req.body.disabled);
  await u.save();
  res.json({ message: 'Account updated' });
});
app.use('/api/v1', createApiV1({ User, Property, sessions, authenticate, blocked, isStaff, areaParts }));
app.use('/api/v1', apiV1Errors);
app.use((err, req, res, next) => err.code === 11000 ? res.status(409).json({ error: 'This email is already registered' }) : res.status(400).json({ error: 'Something went wrong. Check your details.' }));
const port = Number(process.env.PORT) || 5000;
app.listen(port, () => console.log(`API ready on port ${port}`));
