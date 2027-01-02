// Runs the real server against a throwaway MongoDB and a local stand-in for Cloudinary.
// Uses TEST_MONGO_URL when set, otherwise downloads MongoDB through mongodb-memory-server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let memory, api, media, db, base, failUploads = false, destroyed = 0, uploads = 0;
const tokens = {};
const freePort = async () => { const s = createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const { port } = s.address(); s.close(); await once(s, 'close'); return port; };
const full = { title: 'Sunlit home', area: 'Porur', price: 60, bhk: 2, type: 'Flat', listing: 'Sale' };

async function call(who, method, path, body) {
  const form = body instanceof FormData;
  const r = await fetch(base + path, { method, body: form ? body : body && JSON.stringify(body),
    headers: { ...(!form && { 'content-type': 'application/json' }), ...(tokens[who] && { authorization: `Bearer ${tokens[who]}` }) } });
  return { status: r.status, body: await r.json() };
}
const draft = async (who = 'owner', fields = full) => { const r = await call(who, 'POST', '/mine', fields); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.listing; };
const submit = (id, who = 'owner') => call(who, 'POST', `/mine/${id}/submit`, { confirmAuthority: true });
const review = (id, body) => call('boss', 'PATCH', `/properties/${id}`, body);
const published = async fields => { const l = await draft('owner', { ...full, ...fields }); await submit(l._id); assert.equal((await review(l._id, { approve: true })).status, 200); return l; };
const isPublic = async id => (await call(null, 'GET', '/properties')).body.some(p => p._id === id);
const photos = (n, fields = {}) => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.append(k, v); for (let i = 0; i < n; i++) f.append('images', new Blob(['x'], { type: 'image/png' }), `${i}.png`); return f; };

before(async () => {
  const name = `test_${randomBytes(4).toString('hex')}`;
  if (!process.env.TEST_MONGO_URL) memory = await MongoMemoryServer.create();
  const url = new URL(process.env.TEST_MONGO_URL || memory.getUri());
  url.pathname = `/${name}`;
  media = createServer((req, res) => {
    req.resume().on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.endsWith('/destroy')) { destroyed++; return res.end('{"result":"ok"}'); }
      if (failUploads && ++uploads % 2 === 0) { res.statusCode = 500; return res.end('{"error":{"message":"no"}}'); }
      const id = randomBytes(4).toString('hex');
      res.end(JSON.stringify({ public_id: id, secure_url: `https://media.test/${id}.png` }));
    });
  }).listen(0, '127.0.0.1');
  await once(media, 'listening');
  const port = await freePort();
  api = spawn(process.execPath, ['server.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, NODE_ENV: 'test', MONGO_URL: url.href, JWT_SECRET: 'test', PORT: port,
      CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's',
      CLOUDINARY_URL: `cloudinary://k:s@demo?upload_prefix=http://127.0.0.1:${media.address().port}` } });
  await new Promise((resolve, reject) => { api.stdout.on('data', d => String(d).includes('API ready') && resolve()); api.on('exit', code => reject(new Error(`server exited: ${code}`))); });
  base = `http://127.0.0.1:${port}/api`;
  db = await mongoose.createConnection(url.href).asPromise();
  const password = await bcrypt.hash('password123', 4);
  await db.collection('users').insertMany([
    { email: 'boss@x.test', password, role: 'superadmin' },
    { email: 'business@x.test', password, role: 'admin', until: new Date(Date.now() + 864e5) }]);
  for (const [who, portal] of [['boss', 'superadmin'], ['business', 'admin']]) tokens[who] = (await call(null, 'POST', '/login', { email: `${who}@x.test`, password: 'password123', portal })).body.token;
  for (const who of ['owner', 'other']) tokens[who] = (await call(null, 'POST', '/register', { email: `${who}@x.test`, password: 'password123' })).body.token;
  assert.ok(Object.values(tokens).every(Boolean));
});
after(async () => { if (db) { await db.dropDatabase(); await db.close(); } api?.removeAllListeners('exit'); api?.kill(); media?.close(); await memory?.stop(); });

test('a draft can be incomplete, and stays private', async () => {
  const l = await draft('owner', { title: 'Half done' });
  assert.equal(l.status, 'draft');
  assert.equal((await call('owner', 'GET', `/mine/${l._id}`)).body.title, 'Half done');
  assert.equal(await isPublic(l._id), false);
  for (const path of ['/pending', '/mine']) assert.ok(!(await call('boss', 'GET', path)).body.some(p => p._id === l._id), path);
  const r = await submit(l._id);
  assert.equal(r.status, 400);
  assert.deepEqual(Object.keys(r.body.fields), ['area', 'price']);
  assert.equal((await call('boss', 'GET', '/fraud')).status, 200);
});

test('draft, submit, approve: the owner sees each status', async () => {
  const l = await draft();
  const unconfirmed = await call('owner', 'POST', `/mine/${l._id}/submit`, {});
  assert.equal(unconfirmed.status, 400);
  assert.ok(unconfirmed.body.fields.confirmAuthority);
  assert.equal((await submit(l._id)).body.listing.status, 'pending');
  assert.equal((await submit(l._id)).status, 409);
  assert.equal(await isPublic(l._id), false);
  assert.equal((await review(l._id, { approve: true })).status, 200);
  assert.equal((await call('owner', 'GET', '/mine')).body.find(p => p._id === l._id).status, 'approved');
  assert.equal(await isPublic(l._id), true);
});

test('a rejected listing shows the reason and can be corrected and resubmitted', async () => {
  const l = await draft(); await submit(l._id);
  await review(l._id, { approve: false, reason: 'Price looks wrong' });
  const mine = (await call('owner', 'GET', `/mine/${l._id}`)).body;
  assert.equal(mine.status, 'rejected'); assert.equal(mine.rejectionReason, 'Price looks wrong');
  assert.equal((await call('owner', 'PATCH', `/mine/${l._id}`, { price: 70 })).body.listing.status, 'rejected');
  const again = (await submit(l._id)).body.listing;
  assert.equal(again.status, 'pending'); assert.equal(again.rejectionReason, undefined);
});

test('a material edit to a published listing needs approval again; a title fix does not', async () => {
  const l = await published();
  const title = await call('owner', 'PATCH', `/mine/${l._id}`, { ...full, title: 'Corrected title' });
  assert.equal(title.body.listing.status, 'approved'); assert.equal(title.body.listing.title, 'Corrected title');
  for (const change of [{ price: 61 }, { listing: 'Rent' }, { area: 'Velachery' }, { type: 'Plot' }, { bhk: 3 }]) {
    const p = await published();
    const r = await call('owner', 'PATCH', `/mine/${p._id}`, change);
    assert.equal(r.body.listing.status, 'pending', JSON.stringify(change));
    assert.equal(await isPublic(p._id), false);
  }
});

test('owners cannot see, edit, submit or remove other people\'s listings', async () => {
  const l = await draft();
  for (const who of ['other', 'business']) {
    for (const [method, path, body] of [['GET', ''], ['PATCH', '', { price: 1 }], ['POST', '/submit', { confirmAuthority: true }], ['DELETE', '']])
      assert.equal((await call(who, method, `/mine/${l._id}${path}`, body)).status, 404, `${who} ${method}`);
    assert.ok(!(await call(who, 'GET', '/mine')).body.some(p => p._id === l._id));
  }
  assert.equal((await call(null, 'GET', '/mine')).status, 401);
  assert.equal((await call('owner', 'GET', '/mine/not-an-id')).status, 404);
  assert.equal((await call('owner', 'GET', `/mine/${l._id}`)).body.price, 60);
});

test('protected fields sent by the client are ignored, and bad values are refused', async () => {
  const l = await draft('owner', { ...full, status: 'approved', owner: '000000000000000000000000', images: ['https://evil.test/x.png'], rejectionReason: 'x' });
  assert.equal(l.status, 'draft'); assert.deepEqual(l.images, []);
  const r = await call('owner', 'PATCH', `/mine/${l._id}`, { status: 'approved' });
  assert.equal(r.body.listing.status, 'draft');
  for (const bad of [{ price: 0 }, { price: 'abc' }, { price: { $gt: 0 } }, { bhk: 2.5 }, { type: 'Castle' }, { listing: 'Gift' }, { title: 'x'.repeat(151) }, { keepImages: ['https://evil.test/x.png'] }])
    assert.equal((await call('owner', 'PATCH', `/mine/${l._id}`, bad)).status, 400, JSON.stringify(bad));
  const live = await published();
  assert.equal((await call('owner', 'PATCH', `/mine/${live._id}`, { title: '' })).status, 400);
});

test('removing: drafts are deleted, submitted listings are hidden but kept with their enquiries', async () => {
  const d = await draft();
  assert.equal((await call('owner', 'DELETE', `/mine/${d._id}`)).status, 200);
  assert.equal(await db.collection('properties').countDocuments({ _id: new mongoose.Types.ObjectId(d._id) }), 0);

  const l = await published();
  const enquire = () => call('other', 'POST', '/enquiries', { property: l._id, phone: '9999999999' });
  assert.equal((await enquire()).status, 201);
  assert.equal((await call('owner', 'DELETE', `/mine/${l._id}`)).status, 200);
  assert.equal(await isPublic(l._id), false);
  assert.equal((await call('owner', 'GET', `/mine/${l._id}`)).status, 404);
  for (const who of ['owner', 'boss']) assert.ok(!(await call(who, 'GET', '/mine')).body.some(p => p._id === l._id));
  assert.equal((await call('owner', 'GET', '/enquiries')).body.find(e => e.property?._id === l._id)?.property.title, full.title);
  assert.equal((await enquire()).status, 404);
});

test('a reviewer cannot approve a version they have not seen', async () => {
  const l = await draft(); await submit(l._id);
  const seen = (await call('boss', 'GET', '/pending')).body.find(p => p._id === l._id);
  await call('owner', 'PATCH', `/mine/${l._id}`, { price: 999 });
  assert.equal((await review(l._id, { approve: true, updatedAt: seen.updatedAt })).status, 404);
  const fresh = (await call('boss', 'GET', '/pending')).body.find(p => p._id === l._id);
  assert.equal((await review(l._id, { approve: true, updatedAt: fresh.updatedAt })).status, 200);
});

test('photos can be added, kept and removed, up to 8', async () => {
  const l = (await call('owner', 'POST', '/mine', photos(3, { title: 'With photos' }))).body.listing;
  assert.equal(l.images.length, 3);
  const keep = [l.images[2], l.images[0]];
  const r = (await call('owner', 'PATCH', `/mine/${l._id}`, photos(1, { keepImages: JSON.stringify(keep) }))).body.listing;
  assert.deepEqual(r.images.slice(0, 2), keep); assert.equal(r.images.length, 3);
  assert.equal((await call('owner', 'PATCH', `/mine/${l._id}`, photos(6))).status, 400);
  assert.deepEqual((await call('owner', 'PATCH', `/mine/${l._id}`, { keepImages: [] })).body.listing.images, []);
  const live = await published();
  assert.equal((await call('owner', 'PATCH', `/mine/${live._id}`, photos(1))).body.listing.status, 'pending');
  const pano = new FormData(); pano.append('panorama', new Blob(['x'], { type: 'image/png' }), 'p.png');
  assert.ok((await call('owner', 'PATCH', `/mine/${l._id}`, pano)).body.listing.panorama);
  assert.equal((await call('owner', 'PATCH', `/mine/${l._id}`, { removePanorama: true })).body.listing.panorama, '');
});

test('a failed upload changes nothing and cleans up after itself', async () => {
  const l = await draft(); destroyed = 0; uploads = 0; failUploads = true;
  const r = await call('owner', 'PATCH', `/mine/${l._id}`, photos(2, { price: '99' }));
  failUploads = false;
  assert.equal(r.status, 502); assert.equal(destroyed, 1);
  const now = (await call('owner', 'GET', `/mine/${l._id}`)).body;
  assert.equal(now.price, 60); assert.deepEqual(now.images, []);
});

test('the calls the live website and admin screens make today still work', async () => {
  assert.equal((await call('owner', 'POST', '/properties', full)).body.message, 'Submitted for admin approval');
  assert.equal((await call('business', 'POST', '/properties', full)).body.message, 'Property published');
  assert.equal((await call('business', 'GET', '/mine')).body[0].status, 'approved');
  const pending = (await call('boss', 'GET', '/pending')).body[0];
  assert.equal((await review(pending._id, { approve: false })).body.message, 'Property rejected.');
  const shown = (await call(null, 'GET', '/properties')).body[0];
  for (const key of ['owner', 'rejectionReason', 'authorityConfirmedAt']) assert.ok(!(key in shown), key);
});
