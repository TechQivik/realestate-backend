// Runs the real server against a throwaway MongoDB and a local stand-in for Cloudinary.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { IMAGE_NAMES, SAMPLES } from '../samples/list.js';
import { startApi } from './helpers.js';

let api, media, real, uploads = 0, destroyed = 0, failUploads = false;
const tokens = {};
before(async () => {
  media = createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1').on('data', text => { body += text; }).on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.endsWith('/destroy')) { destroyed++; return res.end('{"result":"ok"}'); }
      if (failUploads) { res.statusCode = 500; return res.end('{"error":{"message":"down"}}'); }
      uploads++;
      const id = body.match(/name="public_id"\r\n\r\n([^\r]+)/)?.[1];
      res.end(JSON.stringify({ public_id: id, secure_url: `https://media.test/${id}.webp` }));
    });
  }).listen(0, '127.0.0.1');
  await once(media, 'listening');
  api = await startApi({ CLOUDINARY_CLOUD_NAME: 'test', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's', CLOUDINARY_URL: `cloudinary://k:s@test?upload_prefix=http://127.0.0.1:${media.address().port}` });
  const boss = await api.addUser({ role: 'superadmin' }), business = await api.addBusiness(), buyer = await api.addUser();
  tokens.boss = (await api.webLogin(boss, 'superadmin')).body.token;
  tokens.business = (await api.webLogin(business, 'admin')).body.token;
  tokens.buyer = (await api.webLogin(buyer)).body.token;
  real = await api.addProperty({ title: 'Real home', price: 50, bhk: 2, owner: business._id });
  await api.addProperty({ title: 'Real rental', listing: 'Rent', price: 15000 });
});
after(async () => { await api?.stop(); media?.close(); });

const as = (who, method, url, body) => api.request(method, url, { token: tokens[who], body });
const list = async query => (await api.request('GET', `/api/properties${query}`)).body;
const stored = () => api.db.collection('properties').find({ sample: { $ne: true } }).sort({ _id: 1 }).toArray();

test('every sample is complete, labelled and has its pictures', () => {
  for (const name of IMAGE_NAMES) assert.ok(existsSync(new URL(`../samples/images/${name}.webp`, import.meta.url)), name);
  for (const s of SAMPLES) {
    assert.ok(s.images.length && s.panorama && s.about && s.areaSqft > 0 && s.price > 0, s.title);
    assert.doesNotMatch(JSON.stringify(s), /rera|\d{10}|@/i);
  }
});

test('only the superadmin can add or remove samples', async () => {
  for (const method of ['POST', 'DELETE']) {
    assert.equal((await api.request(method, '/api/samples')).status, 401);
    for (const who of ['business', 'buyer']) assert.equal((await as(who, method, '/api/samples')).status, 403);
  }
});

test('a failed upload adds nothing', async () => {
  failUploads = true;
  assert.equal((await as('boss', 'POST', '/api/samples')).status, 502);
  failUploads = false;
  assert.equal(await api.db.collection('properties').countDocuments({ sample: true }), 0);
});

test('adding fills every option, twice gives no duplicates, and real listings do not change', async () => {
  const before = await stored();
  uploads = 0;
  for (let i = 0; i < 2; i++) assert.equal((await as('boss', 'POST', '/api/samples')).status, 201);
  assert.equal(uploads, IMAGE_NAMES.length * 2);
  assert.equal(await api.db.collection('properties').countDocuments({ sample: true }), SAMPLES.length);
  assert.deepEqual(await stored(), before);

  for (const listing of ['Sale', 'Rent']) {
    const all = await list(`?listing=${listing}`);
    assert.equal(all[0].title.startsWith('Real'), true, 'real listings come first');
    assert.ok(all.length < 50);
    for (const type of ['Flat', 'House/Villa', 'Plot', 'Commercial']) assert.ok((await list(`?listing=${listing}&types=${encodeURIComponent(type)}`)).some(p => p.sample), `${listing} ${type}`);
    for (const bhk of [1, 2, 3, 4, 5, 6]) assert.ok((await list(`?listing=${listing}&bhks=${bhk}`)).some(p => p.sample), `${listing} ${bhk} BHK`);
    for (const p of all.filter(p => p.sample)) {
      assert.match(p.title, /^Sample: /);
      assert.match(p.description, /not a real property/);
      assert.match(p.panorama, /^https:\/\/media\.test\/realestate\/samples\/pano-/);
      assert.ok(p.images.every(url => url.startsWith('https://')));
      assert.equal('owner' in p, false);
    }
  }
  assert.ok(!(await list('')).find(p => p.title === 'Real home').sample);
});

test('the app API marks samples and lists real homes first', async () => {
  const { data } = (await api.request('GET', '/api/v1/properties?limit=100')).body;
  assert.equal(data[0].title, 'Real home'); assert.equal(data[0].sample, false);
  const sample = data.find(p => p.sample);
  assert.ok(sample.areaSqft > 0 && sample.media.has360Tour);
  assert.match((await api.request('GET', `/api/v1/properties/${sample.id}`)).body.data.description, /sample/);
});

test('samples take no enquiries and do not change the price estimate', async () => {
  const sample = (await list('')).find(p => p.sample);
  const refused = await as('buyer', 'POST', '/api/enquiries', { property: sample._id, phone: '9999999999' });
  assert.equal(refused.status, 409); assert.match(refused.body.error, /sample/);
  const estimate = await as('buyer', 'POST', '/api/ai/estimate', { area: 'Velachery', bhk: 2 });
  assert.equal(estimate.body.comparables, 1); assert.equal(estimate.body.median, 50);
});

test('one property can be read by id', async () => {
  const one = await api.request('GET', `/api/properties/${real._id}`);
  assert.equal(one.body.title, 'Real home'); assert.equal(one.body.bathrooms, 0); assert.equal('owner' in one.body, false);
  assert.equal((await api.request('GET', '/api/properties/nope')).status, 404);
  const hidden = await api.addProperty({ status: 'pending' });
  assert.equal((await api.request('GET', `/api/properties/${hidden._id}`)).status, 404);
});

test('optional details are saved, checked and may be blank', async () => {
  const details = { bathrooms: '2', areaSqft: '1180', possession: 'Ready to Move', description: ' Near the park ' };
  const made = (await as('buyer', 'POST', '/api/mine', { title: 'Mine', ...details })).body.listing;
  assert.deepEqual([made.bathrooms, made.areaSqft, made.possession, made.description], [2, 1180, 'Ready to Move', 'Near the park']);
  const blank = (await as('buyer', 'PATCH', `/api/mine/${made._id}`, { bathrooms: '', areaSqft: '', possession: '', description: '' })).body.listing;
  assert.deepEqual([blank.bathrooms, blank.areaSqft, blank.possession, blank.description], [0, 0, '', '']);
  for (const bad of [{ bathrooms: 1.5 }, { bathrooms: -1 }, { areaSqft: 'big' }, { possession: 'Soon' }, { description: 'x'.repeat(2001) }])
    assert.equal((await as('buyer', 'PATCH', `/api/mine/${made._id}`, bad)).status, 400, JSON.stringify(bad).slice(0, 40));
  // A sample flag sent by a visitor is ignored.
  assert.equal((await as('buyer', 'PATCH', `/api/mine/${made._id}`, { sample: true })).body.listing.sample, undefined);
  const full = { title: 'Posted', area: 'Porur', price: 40, type: 'Flat', listing: 'Sale' };
  assert.equal((await as('business', 'POST', '/api/properties', { ...full, ...details })).status, 201);
  assert.equal((await list('?area=Porur')).find(p => p.title === 'Posted').areaSqft, 1180);
  assert.equal((await as('business', 'POST', '/api/properties', { ...full, bathrooms: 'two' })).status, 400);
});

test('removing takes away every sample and nothing else', async () => {
  const before = await stored();
  destroyed = 0;
  const removed = await as('boss', 'DELETE', '/api/samples');
  assert.equal(removed.body.count, SAMPLES.length); assert.equal(destroyed, IMAGE_NAMES.length);
  assert.deepEqual(await stored(), before);
  assert.equal(await api.db.collection('properties').countDocuments({ sample: true }), 0);
  assert.equal((await as('boss', 'DELETE', '/api/samples')).body.count, 0);
});
