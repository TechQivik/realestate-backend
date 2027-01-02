// The live website's calls and reply shapes, plus the buyer lockout.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSWORD, startApi } from './helpers.js';

let api;
before(async () => { api = await startApi(); });
after(() => api?.stop());

const expire = business => api.db.collection('users').updateOne({ _id: business._id }, { $set: { until: api.days(-1) } });

test('a buyer keeps their account when the first business they contacted expires', async () => {
  const business = await api.addBusiness(), other = await api.addBusiness(), buyer = await api.addUser();
  const home = await api.addProperty({ owner: business._id }), otherHome = await api.addProperty({ owner: other._id });
  const { token } = (await api.webLogin(buyer)).body;
  const enquire = property => api.request('POST', '/api/enquiries', { token, body: { property: String(property._id), phone: '9876543210' } });
  assert.equal((await enquire(home)).status, 201);
  await expire(business);

  const session = await api.request('GET', '/api/session', { token });
  assert.equal(session.status, 200);
  assert.equal(session.body.subscriptionActive, true);
  assert.equal((await api.webLogin(buyer)).status, 200);
  assert.equal((await api.request('GET', '/api/enquiries', { token })).body.length, 1);
  assert.equal((await enquire(otherHome)).status, 201);

  const refused = await enquire(home);
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /property is unavailable/);
  // The website signs a buyer's subscription off when it sees this phrase, so it must not appear.
  assert.doesNotMatch(refused.body.error, /subscription expired/i);
});

test('a buyer is not locked out when the business is disabled, or was linked by an older enquiry', async () => {
  const business = await api.addBusiness({ disabled: true }), buyer = await api.addUser();
  await api.db.collection('enquiries').insertOne({ sender: buyer._id, owner: business._id, phone: '9876543210' });
  const login = await api.webLogin(buyer);
  assert.equal(login.status, 200);
  assert.equal((await api.request('GET', '/api/session', { token: login.body.token })).status, 200);
});

test('expired businesses and disabled buyers are still refused', async () => {
  const business = await api.addBusiness(), buyer = await api.addUser();
  const businessToken = (await api.webLogin(business, 'admin')).body.token, buyerToken = (await api.webLogin(buyer)).body.token;
  await expire(business);
  await api.db.collection('users').updateOne({ _id: buyer._id }, { $set: { disabled: true } });
  assert.equal((await api.webLogin(business, 'admin')).status, 403);
  assert.equal((await api.request('GET', '/api/mine', { token: businessToken })).status, 403);
  assert.equal((await api.webLogin(buyer)).status, 403);
  assert.equal((await api.request('GET', '/api/session', { token: buyerToken })).status, 403);
});

test('the business a buyer contacted still reviews that buyer\'s own listings', async () => {
  const business = await api.addBusiness(), stranger = await api.addBusiness(), buyer = await api.addUser();
  const home = await api.addProperty({ owner: business._id });
  const { token } = (await api.webLogin(buyer)).body;
  await api.request('POST', '/api/enquiries', { token, body: { property: String(home._id), phone: '9876543210' } });
  const form = { title: 'My flat', area: 'Porur', bhk: '2', price: '60', type: 'Flat', listing: 'Sale' };
  assert.equal((await api.request('POST', '/api/properties', { token, body: form })).status, 201);
  const pendingFor = async user => (await api.request('GET', '/api/pending', { token: (await api.webLogin(user, 'admin')).body.token })).body;
  const [pending] = await pendingFor(business);
  assert.equal(pending.title, 'My flat');
  assert.deepEqual(await pendingFor(stranger), []);
  const approve = await api.request('PATCH', `/api/properties/${pending._id}`, { token: (await api.webLogin(business, 'admin')).body.token, body: { approve: true } });
  assert.equal(approve.status, 200);
});

test('website register, login, search and staff calls keep their reply shapes', async () => {
  const email = 'web@example.test';
  const registered = await api.request('POST', '/api/register', { body: { email, password: PASSWORD } });
  assert.equal(registered.status, 200);
  assert.deepEqual(Object.keys(registered.body).sort(), ['email', 'role', 'subscriptionActive', 'token']);
  assert.equal((await api.request('POST', '/api/register', { body: { email, password: PASSWORD } })).status, 409);
  assert.deepEqual((await api.request('GET', '/api/session')).body, { error: 'Please log in' });

  await api.addProperty({ title: 'Rental', listing: 'Rent', price: 20000, area: 'Madurai' });
  const list = (await api.request('GET', '/api/properties?listing=Rent&area=Madurai')).body;
  assert.ok(Array.isArray(list));
  assert.deepEqual(Object.keys(list[0]).sort(), ['_id', 'area', 'areaSqft', 'bathrooms', 'bhk', 'description', 'images', 'listing', 'panorama', 'possession', 'price', 'status', 'title', 'type']);
  assert.equal((await api.request('GET', '/api/ai/search?q=madurai')).status, 200);
  assert.deepEqual((await api.request('POST', '/api/ai/recommend', { body: { saved: [] } })).body, []);

  const boss = await api.addUser({ role: 'superadmin' });
  const { token } = (await api.webLogin(boss, 'superadmin')).body;
  for (const path of ['/enquiries', '/mine', '/pending', '/accounts', '/rents']) {
    const reply = await api.request('GET', `/api${path}`, { token });
    assert.equal(reply.status, 200, path);
    assert.ok(Array.isArray(reply.body), path);
  }
});
