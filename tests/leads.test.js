// Starts the real API against a throwaway database. It never reads MONGO_URL, so it cannot reach live data.
// By default it downloads a local MongoDB. Set TEST_MONGO_URL (e.g. mongodb://127.0.0.1:27017) to use one you already run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';

const PORT = 5600 + Math.floor(Math.random() * 300), SECRET = 'test-secret', base = `http://127.0.0.1:${PORT}/api`;
let memory, api, db, n = 0;
const oid = () => new mongoose.Types.ObjectId();
const wait = ms => new Promise(r => setTimeout(r, ms));
before(async () => {
  const server = process.env.TEST_MONGO_URL || (memory = await MongoMemoryServer.create()).getUri();
  const url = new URL(server); url.pathname = `/leads_test_${process.pid}_${Date.now()}`;
  api = spawn(process.execPath, ['server.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, NODE_ENV: 'test', MONGO_URL: url.href, JWT_SECRET: SECRET, PORT }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) break; } catch {} if (i > 100) throw new Error('API did not start'); await wait(100); }
  db = (await mongoose.connect(url.href)).connection.db;
});
after(async () => { api?.kill(); if (db) await db.dropDatabase(); await mongoose.disconnect(); await memory?.stop(); });

const addUser = async (role, extra = {}) => {
  const u = { _id: oid(), email: `${role}${++n}@test.local`, role, ...(role === 'admin' && { until: new Date(Date.now() + 9e9) }), ...extra };
  await db.collection('users').insertOne(u);
  const token = jwt.sign({ id: u._id }, SECRET);
  const call = async (path, method = 'GET', body) => { const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }); return { status: r.status, body: await r.json() }; };
  return { ...u, call };
};
// An enquiry written the way the old code wrote it: no stage field.
const scene = async () => {
  const business = await addUser('admin'), buyer = await addUser('user'), property = { _id: oid(), title: 'Lake View', area: 'Velachery', price: 58, status: 'approved', listing: 'Sale', owner: business._id };
  await db.collection('properties').insertOne(property);
  const addLead = async (who = buyer) => { const lead = { _id: oid(), property: property._id, email: who.email, phone: '9000000000', owner: business._id, sender: who._id }; await db.collection('enquiries').insertOne(lead); return String(lead._id); };
  return { business, buyer, property, addLead, lead: await addLead() };
};
const day = ahead => new Date(Date.now() + 5.5 * 36e5 + ahead * 864e5).toISOString().slice(0, 10);
const slot = (ahead, hour = 11) => new Date(`${day(ahead)}T${hour}:00:00+05:30`).toISOString();
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const stageOf = async (u, lead) => ok(await u.call('/leads/' + lead)).lead.stage;
const makePast = id => db.collection('visits').updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { startAt: new Date(Date.now() - 36e5) } });

test('an enquiry from before this feature is a NEW lead and can move through stages with a dated history', async () => {
  const { business, lead } = await scene();
  const list = ok(await business.call('/leads?stage=NEW'));
  assert.equal(list.total, 1); assert.equal(list.leads[0].stage, 'NEW'); assert.equal(list.counts.NEW, 1);
  for (const [from, stage] of [['NEW', 'CONTACTED'], ['CONTACTED', 'QUALIFIED'], ['QUALIFIED', 'NEGOTIATION'], ['NEGOTIATION', 'BOOKING'], ['BOOKING', 'WON']]) ok(await business.call('/leads/' + lead, 'PATCH', { from, stage }));
  const { activities } = ok(await business.call('/leads/' + lead));
  assert.deepEqual(activities.map(a => a.to), ['WON', 'BOOKING', 'NEGOTIATION', 'QUALIFIED', 'CONTACTED']);
  assert.ok(activities.every(a => a.occurredAt && a.actor === business.email));
});
test('new enquiries still work through the existing endpoint and start as NEW', async () => {
  const { business, property } = await scene(), buyer = await addUser('user');
  ok(await buyer.call('/enquiries', 'POST', { property: property._id, phone: '9876543210' }), 201);
  assert.equal(ok(await business.call('/leads')).leads[0].stage, 'NEW');
  assert.equal(ok(await business.call('/enquiries')).length, 2);
});
test('bad, repeated, stale and impossible stage changes are refused', async () => {
  const { business, lead } = await scene(), patch = b => business.call('/leads/' + lead, 'PATCH', b);
  assert.equal((await patch({ stage: 'NOPE' })).status, 400);
  assert.equal((await patch({ stage: 'NEW' })).status, 400);
  assert.equal((await patch({ stage: 'VISIT_SCHEDULED' })).status, 409);
  assert.equal((await patch({ stage: 'VISIT_COMPLETED' })).status, 409);
  ok(await patch({ from: 'NEW', stage: 'CONTACTED' }));
  assert.equal((await patch({ from: 'NEW', stage: 'QUALIFIED' })).status, 409);
});
test('another business, and the buyer, cannot read or change a lead', async () => {
  const { business, buyer, lead } = await scene(), other = await addUser('admin');
  const { visit } = ok(await business.call('/visits', 'POST', { lead, startAt: slot(2) }), 201);
  ok(await business.call(`/leads/${lead}/activities`, 'POST', { content: 'Private note' }), 201);
  for (const u of [other, buyer]) {
    assert.equal(ok(await u.call('/leads')).total, 0);
    for (const [path, method, body] of [['', 'GET'], ['', 'PATCH', { stage: 'LOST' }], ['/activities', 'POST', { content: 'x' }]]) assert.equal((await u.call(`/leads/${lead}${path}`, method, body)).status, 404);
  }
  assert.equal((await other.call('/visits/' + visit._id, 'PATCH', { status: 'CANCELLED', reason: 'x' })).status, 404);
  assert.equal((await other.call('/visits', 'POST', { lead, startAt: slot(3) })).status, 404);
  assert.equal((await other.call(`/visit-slots?lead=${lead}&date=${day(2)}`)).status, 404);
  assert.equal(ok(await other.call('/visits')).length, 0);
  assert.equal(await stageOf(business, lead), 'VISIT_SCHEDULED');
});
test('a buyer never sees the stage, follow-up or visit outcome', async () => {
  const { business, buyer, lead } = await scene();
  ok(await business.call('/leads/' + lead, 'PATCH', { stage: 'CONTACTED', nextActionAt: day(1) }));
  const row = ok(await buyer.call('/enquiries'))[0];
  assert.deepEqual(Object.keys(row).sort(), ['_id', 'email', 'owner', 'phone', 'property', 'sender']);
  const { visit } = ok(await business.call('/visits', 'POST', { lead, startAt: slot(2) }), 201);
  await makePast(visit._id);
  ok(await business.call('/visits/' + visit._id, 'PATCH', { status: 'COMPLETED', outcome: 'Low budget' }));
  assert.ok(!JSON.stringify(ok(await buyer.call('/visits'))).includes('Low budget'));
});
test('the business books a visit, records the outcome, and the stage follows', async () => {
  const { business, buyer, lead } = await scene();
  const { visit } = ok(await business.call('/visits', 'POST', { lead, startAt: slot(2) }), 201);
  assert.equal(visit.status, 'CONFIRMED'); assert.equal(await stageOf(business, lead), 'VISIT_SCHEDULED');
  const patch = b => business.call('/visits/' + visit._id, 'PATCH', b);
  assert.equal((await patch({ status: 'COMPLETED', outcome: 'Early' })).status, 409);
  await makePast(visit._id);
  assert.equal((await patch({ status: 'COMPLETED' })).status, 400);
  ok(await patch({ status: 'COMPLETED', outcome: 'Liked it', followUpAt: day(3) }));
  const { lead: l } = ok(await business.call('/leads/' + lead));
  assert.equal(l.stage, 'VISIT_COMPLETED'); assert.ok(l.nextActionAt);
  assert.equal((await business.call('/visits/' + visit._id, 'PATCH', { rating: 5 })).status, 403);
  ok(await buyer.call('/visits/' + visit._id, 'PATCH', { rating: 4, feedback: 'Good' }));
});
test('a buyer requests, the business proposes another time, the buyer accepts', async () => {
  const { business, buyer, lead } = await scene();
  const { visit } = ok(await buyer.call('/visits', 'POST', { lead, startAt: slot(2) }), 201), path = '/visits/' + visit._id;
  assert.equal(visit.status, 'REQUESTED'); assert.equal(await stageOf(business, lead), 'NEW');
  assert.equal((await buyer.call(path, 'PATCH', { status: 'CONFIRMED' })).status, 409);
  ok(await business.call(path, 'PATCH', { status: 'RESCHEDULE_REQUESTED', startAt: slot(3) }));
  assert.equal((await business.call(path, 'PATCH', { status: 'CONFIRMED' })).status, 409);
  assert.equal(ok(await buyer.call(path, 'PATCH', { status: 'CONFIRMED' })).visit.startAt, slot(3));
  assert.equal(await stageOf(business, lead), 'VISIT_SCHEDULED');
});
test('cancelling or missing a visit returns the lead to its earlier stage and frees the time', async () => {
  const { business, lead } = await scene();
  ok(await business.call('/leads/' + lead, 'PATCH', { stage: 'QUALIFIED' }));
  const book = async () => ok(await business.call('/visits', 'POST', { lead, startAt: slot(2) }), 201).visit._id;
  const first = await book();
  assert.equal((await business.call('/leads/' + lead, 'PATCH', { stage: 'LOST' })).status, 409);
  assert.equal((await business.call('/visits/' + first, 'PATCH', { status: 'CANCELLED' })).status, 400);
  ok(await business.call('/visits/' + first, 'PATCH', { status: 'CANCELLED', reason: 'Owner away' }));
  assert.equal(await stageOf(business, lead), 'QUALIFIED');
  const second = await book(); await makePast(second);
  ok(await business.call('/visits/' + second, 'PATCH', { status: 'NO_SHOW' }));
  assert.equal(await stageOf(business, lead), 'QUALIFIED');
});
test('a time slot cannot be double-booked, even by simultaneous requests', async () => {
  const { business, buyer, lead, addLead } = await scene(), leads = [lead, ...await Promise.all(Array.from({ length: 5 }, () => addLead()))];
  const results = await Promise.all(leads.map(l => business.call('/visits', 'POST', { lead: l, startAt: slot(2) })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409, 409, 409, 409, 409]);
  const booked = leads[results.findIndex(r => r.status === 201)];
  const { slots } = ok(await buyer.call(`/visit-slots?lead=${lead}&date=${day(2)}`));
  assert.equal(slots.length, 7); assert.ok(!slots.some(s => s.startAt === slot(2)));
  assert.match((await business.call('/visits', 'POST', { lead: booked, startAt: slot(4) })).body.error, /already has an open visit/);
  // Rescheduling onto a taken time is refused too.
  const other = leads.find(l => l !== booked), { visit } = ok(await business.call('/visits', 'POST', { lead: other, startAt: slot(3) }), 201);
  assert.equal((await business.call('/visits/' + visit._id, 'PATCH', { status: 'RESCHEDULE_REQUESTED', startAt: slot(2) })).status, 409);
});
test('a visit cannot be booked for a listing its owner removed', async () => {
  const { business, lead, property } = await scene();
  await db.collection('properties').updateOne({ _id: property._id }, { $set: { status: 'archived' } });
  assert.equal((await business.call('/visits', 'POST', { lead, startAt: slot(2) })).status, 404);
});
test('only real, future slots inside visiting hours are accepted', async () => {
  const { business, lead } = await scene();
  for (const startAt of [slot(2, 21), slot(-1), slot(90), new Date(Date.parse(slot(2)) + 6e4).toISOString(), 'soon', undefined, { $gt: '' }]) assert.equal((await business.call('/visits', 'POST', { lead, startAt })).status, 400, String(startAt));
});
