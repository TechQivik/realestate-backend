import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { PASSWORD, startApi } from './helpers.js';

let api;
before(async () => { api = await startApi(); });
after(() => api?.stop());
const v1 = (method, path, options) => api.request(method, `/api/v1${path}`, options);

const fails = (reply, status, code) => {
  assert.equal(reply.status, status);
  assert.equal(reply.body.success, false);
  assert.equal(reply.body.data, null);
  assert.equal(reply.body.error.code, code);
  assert.match(reply.body.meta.requestId, /^req_/);
};

test('register, login and profile', async () => {
  const body = { email: 'Buyer@Example.test', password: PASSWORD };
  const registered = await v1('POST', '/auth/register', { body });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.success, true);
  assert.equal(registered.body.data.user.email, 'buyer@example.test');
  fails(await v1('POST', '/auth/register', { body: { ...body, email: 'BUYER@example.test' } }), 409, 'EMAIL_TAKEN');
  const invalid = await v1('POST', '/auth/register', { body: { email: 'nope', password: 'short' } });
  fails(invalid, 400, 'VALIDATION_ERROR');
  assert.deepEqual(Object.keys(invalid.body.error.fields), ['email', 'password']);

  const login = await v1('POST', '/auth/login', { body });
  assert.equal(login.status, 200);
  const token = login.body.data.accessToken;
  const me = await v1('GET', '/me', { token });
  assert.deepEqual(Object.keys(me.body.data).sort(), ['email', 'id', 'name', 'role']);
  assert.equal((await v1('PATCH', '/me', { token, body: { name: ' Asha ' } })).body.data.name, 'Asha');
  fails(await v1('PATCH', '/me', { token, body: { name: 'Asha', role: 'superadmin' } }), 400, 'VALIDATION_ERROR');
  fails(await v1('GET', '/me'), 401, 'UNAUTHENTICATED');
});

test('login refuses wrong passwords, query operators, staff and disabled accounts', async () => {
  const buyer = await api.addUser({ email: 'Mixed.Case@example.test' });
  assert.equal((await v1('POST', '/auth/login', { body: { email: 'mixed.case@example.test', password: PASSWORD } })).status, 200);
  fails(await v1('POST', '/auth/login', { body: { email: buyer.email, password: 'wrong-password' } }), 401, 'INVALID_CREDENTIALS');
  fails(await v1('POST', '/auth/login', { body: { email: { $ne: null }, password: PASSWORD } }), 400, 'VALIDATION_ERROR');
  fails(await v1('POST', '/auth/login', { body: { email: (await api.addBusiness()).email, password: PASSWORD } }), 403, 'STAFF_ACCOUNT');
  fails(await v1('POST', '/auth/login', { body: { email: (await api.addUser({ disabled: true })).email, password: PASSWORD } }), 403, 'ACCOUNT_DISABLED');
});

test('refresh tokens rotate, and reusing an old one signs the device out', async () => {
  const buyer = await api.addUser(), first = await api.appLogin(buyer), otherDevice = await api.appLogin(buyer);
  const refresh = refreshToken => v1('POST', '/auth/refresh', { body: { refreshToken } });
  const second = (await refresh(first.refreshToken)).body.data;
  assert.equal((await v1('GET', '/me', { token: second.accessToken })).status, 200);
  fails(await refresh(first.refreshToken), 401, 'SESSION_EXPIRED');
  fails(await refresh(second.refreshToken), 401, 'SESSION_EXPIRED');
  fails(await v1('GET', '/me', { token: second.accessToken }), 401, 'UNAUTHENTICATED');
  assert.equal((await v1('GET', '/me', { token: otherDevice.accessToken })).status, 200);
  fails(await refresh('not-a-token'), 401, 'SESSION_EXPIRED');
  fails(await refresh(otherDevice.accessToken), 401, 'SESSION_EXPIRED');
  fails(await v1('GET', '/me', { token: otherDevice.refreshToken }), 401, 'UNAUTHENTICATED');
});

test('logout, password change, expiry and disabling all end app access', async () => {
  const buyer = await api.addUser(), a = await api.appLogin(buyer), b = await api.appLogin(buyer);
  assert.equal((await v1('POST', '/auth/logout', { body: { refreshToken: a.refreshToken } })).status, 200);
  fails(await v1('GET', '/me', { token: a.accessToken }), 401, 'UNAUTHENTICATED');
  const { sid } = jwt.decode(b.accessToken);
  const old = jwt.sign({ id: String(buyer._id), sid, typ: 'access' }, 'test-secret', { expiresIn: -1 });
  fails(await v1('GET', '/me', { token: old }), 401, 'UNAUTHENTICATED');
  const changed = await api.request('POST', '/api/password', { token: b.accessToken, body: { currentPassword: PASSWORD, newPassword: 'a-new-password-1' } });
  assert.equal(changed.status, 200);
  fails(await v1('POST', '/auth/refresh', { body: { refreshToken: b.refreshToken } }), 401, 'SESSION_EXPIRED');

  const second = await api.addUser(), c = await api.appLogin(second);
  await api.db.collection('users').updateOne({ _id: second._id }, { $set: { disabled: true } });
  fails(await v1('POST', '/auth/refresh', { body: { refreshToken: c.refreshToken } }), 403, 'ACCOUNT_DISABLED');
});

test('the app token works on existing calls, and an expired business does not lock the app', async () => {
  const business = await api.addBusiness(), home = await api.addProperty({ owner: business._id });
  const buyer = await api.addUser(), { accessToken: token, refreshToken } = await api.appLogin(buyer);
  assert.equal((await api.request('POST', '/api/enquiries', { token, body: { property: String(home._id), phone: '9876543210' } })).status, 201);
  await api.db.collection('users').updateOne({ _id: business._id }, { $set: { until: api.days(-1) } });
  assert.equal((await api.request('GET', '/api/enquiries', { token })).body.length, 1);
  assert.equal((await v1('GET', '/me', { token })).status, 200);
  assert.equal((await v1('POST', '/auth/refresh', { body: { refreshToken } })).status, 200);
  assert.equal((await v1('POST', '/auth/login', { body: { email: buyer.email, password: PASSWORD } })).status, 200);
});

test('search pages past 50 results without gaps or repeats', async () => {
  for (let i = 0; i < 55; i++) await api.addProperty({ area: 'Paging Nagar', price: 40 + (i % 3) });
  const seen = [];
  for (const page of [1, 2, 3]) {
    const reply = await v1('GET', `/properties?locality=Paging%20Nagar&sort=PRICE_ASC&limit=20&page=${page}`);
    assert.deepEqual({ ...reply.body.meta, requestId: '' }, { requestId: '', page, limit: 20, total: 55, totalPages: 3 });
    seen.push(...reply.body.data);
  }
  assert.equal(new Set(seen.map(p => p.id)).size, 55);
  const prices = seen.map(p => p.price.amount);
  assert.deepEqual(prices, [...prices].sort((a, b) => a - b));
});

test('search filters use rupees and only show approved homes', async () => {
  const area = 'Filter Town, Coimbatore';
  await api.addProperty({ title: 'Sale flat', area, price: 65, bhk: 2, panorama: 'https://img.test/360.jpg', images: ['https://img.test/1.jpg'] });
  await api.addProperty({ title: 'Sale house', area, price: 125.5, bhk: 3, type: 'House/Villa' });
  await api.addProperty({ title: 'Rent flat', area, price: 18000, bhk: 2, listing: 'Rent' });
  await api.addProperty({ title: 'Waiting', area, price: 65, status: 'pending' });
  const titles = async query => (await v1('GET', `/properties?locality=Filter%20Town&${query}`)).body.data.map(p => p.title);
  assert.deepEqual(await titles('sort=PRICE_DESC'), ['Sale house', 'Sale flat']);
  assert.deepEqual(await titles('minPrice=4000000&maxPrice=9000000'), ['Sale flat']);
  assert.deepEqual(await titles('category=VILLA,PLOT'), ['Sale house']);
  assert.deepEqual(await titles('bedrooms=2,4'), ['Sale flat']);
  assert.deepEqual(await titles('city=Madurai'), []);
  assert.deepEqual(await titles('city=coimbatore&transactionType=RENT&maxPrice=20000'), ['Rent flat']);
  const [rent] = (await v1('GET', '/properties?locality=Filter%20Town&transactionType=RENT')).body.data;
  assert.deepEqual(rent.price, { amount: 18000, currency: 'INR', priceUnit: 'MONTHLY' });
  const [sale] = (await v1('GET', '/properties?locality=Filter%20Town&bedrooms=2')).body.data;
  assert.deepEqual(sale.price, { amount: 6500000, currency: 'INR', priceUnit: 'TOTAL' });
  assert.deepEqual(sale.media, { coverImage: 'https://img.test/1.jpg', has360Tour: true });
});

test('search explains bad filters', async () => {
  const reply = await v1('GET', '/properties?limit=101&page=0&transactionType=constructor&category=CASTLE&bedrooms=x&minPrice=-1&sort=toString&colour=red');
  fails(reply, 400, 'VALIDATION_ERROR');
  assert.deepEqual(Object.keys(reply.body.error.fields), ['colour']);
  const known = await v1('GET', '/properties?limit=101&page=0&transactionType=constructor&category=CASTLE&bedrooms=x&minPrice=-1&sort=toString');
  assert.deepEqual(Object.keys(known.body.error.fields).sort(), ['bedrooms', 'category', 'limit', 'minPrice', 'page', 'sort', 'transactionType']);
  fails(await v1('GET', '/properties?minPrice=9&maxPrice=1'), 400, 'VALIDATION_ERROR');
  assert.equal((await v1('GET', '/properties?locality=(((')).status, 200);
});

test('one property shows its media and hides private fields', async () => {
  const business = await api.addBusiness();
  const home = await api.addProperty({ owner: business._id, images: ['https://img.test/a.jpg', 'https://img.test/b.jpg'], panorama: 'https://img.test/360.jpg' });
  const reply = await v1('GET', `/properties/${home._id}`);
  assert.equal(reply.status, 200);
  assert.deepEqual(Object.keys(reply.body.data).sort(), ['areaSqft', 'bathrooms', 'bedrooms', 'category', 'description', 'id', 'listedAt', 'location', 'media', 'possession', 'price', 'sample', 'title', 'transactionType']);
  assert.equal(reply.body.data.media.images.length, 2);
  assert.equal(reply.body.data.media.panorama, 'https://img.test/360.jpg');
  assert.ok(!JSON.stringify(reply.body).includes(String(business._id)));
  const hidden = await api.addProperty({ status: 'pending' });
  for (const id of [hidden._id, 'f'.repeat(24), 'abc']) fails(await v1('GET', `/properties/${id}`), 404, 'NOT_FOUND');
});

test('saved homes are kept on the server, private and safe to repeat', async () => {
  const { accessToken: token } = await api.appLogin(await api.addUser()), { accessToken: stranger } = await api.appLogin(await api.addUser());
  const a = await api.addProperty(), b = await api.addProperty();
  const save = (home, id = 'default', as = token) => v1('POST', `/shortlists/${id}/items`, { token: as, body: { propertyId: String(home._id) } });
  // First use from several requests at once must still leave one default list.
  await Promise.all([v1('GET', '/shortlists', { token }), save(a), save(a), save(a)]);
  await save(b);
  const lists = (await v1('GET', '/shortlists', { token })).body.data;
  assert.equal(lists.length, 1);
  assert.equal(lists[0].isDefault, true);
  assert.deepEqual(lists[0].propertyIds, [String(b._id), String(a._id)]);
  assert.equal(lists[0].items[0].id, String(b._id));

  const named = await v1('POST', '/shortlists', { token, body: { name: 'For parents' } });
  assert.equal(named.status, 201);
  assert.equal((await save(a, named.body.data.id)).status, 200);
  fails(await save(a, named.body.data.id, stranger), 404, 'NOT_FOUND');
  fails(await v1('DELETE', `/shortlists/${named.body.data.id}/items/${a._id}`, { token: stranger }), 404, 'NOT_FOUND');
  assert.deepEqual((await v1('GET', '/shortlists', { token: stranger })).body.data[0].propertyIds, []);

  for (let i = 0; i < 2; i++) assert.deepEqual((await v1('DELETE', `/shortlists/default/items/${a._id}`, { token })).body.data.propertyIds, [String(b._id)]);
  await api.db.collection('properties').updateOne({ _id: b._id }, { $set: { status: 'rejected' } });
  const after = (await v1('GET', '/shortlists', { token })).body.data[0];
  assert.deepEqual([after.propertyIds.length, after.items.length], [1, 0]);
  fails(await save(b), 404, 'NOT_FOUND');
  fails(await v1('POST', '/shortlists/default/items', { token, body: { propertyId: 'abc' } }), 400, 'VALIDATION_ERROR');
  fails(await v1('GET', '/shortlists'), 401, 'UNAUTHENTICATED');
});

test('bad JSON and unknown endpoints use the v1 error shape', async () => {
  fails(await v1('POST', '/auth/login', { raw: '{bad' }), 400, 'INVALID_JSON');
  fails(await v1('GET', '/nothing'), 404, 'NOT_FOUND');
});
