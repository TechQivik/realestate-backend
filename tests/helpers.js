// Starts the real server.js against a throwaway database. It never reads your .env or MONGO_URL.
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const SERVER = process.env.TEST_SERVER_FILE || fileURLToPath(new URL('../server.js', import.meta.url));
export const PASSWORD = 'password-123';
const freePort = () => new Promise(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

export async function startApi(extraEnv = {}) {
  // TEST_MONGO_URL is for machines that cannot download MongoDB. Use a local test server, never the live one.
  const memory = process.env.TEST_MONGO_URL ? null : await MongoMemoryServer.create();
  const uri = new URL(memory ? memory.getUri() : process.env.TEST_MONGO_URL);
  uri.pathname = `/test_${randomBytes(6).toString('hex')}`;
  const db = await mongoose.createConnection(uri.href).asPromise();
  const port = await freePort(), cwd = mkdtempSync(path.join(tmpdir(), 'api-test-'));
  const child = spawn(process.execPath, [SERVER], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, MONGO_URL: uri.href, JWT_SECRET: 'test-secret', PORT: String(port), ...extraEnv } });
  let log = '';
  await new Promise((resolve, reject) => {
    for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { log += text; if (log.includes('API ready')) resolve(); });
    child.once('exit', code => reject(new Error(`server.js stopped with code ${code}\n${log}`)));
  });
  const request = async (method, url, { token, body, raw } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, { method, body: raw ?? (body && JSON.stringify(body)),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) } });
    return { status: response.status, body: await response.json() };
  };
  const hash = await bcrypt.hash(PASSWORD, 4);
  const days = n => new Date(Date.now() + n * 864e5);
  const insert = async (name, doc) => ({ ...doc, _id: (await db.collection(name).insertOne(doc)).insertedId });
  let n = 0;
  return {
    db, request, days,
    addUser: (fields = {}) => insert('users', { email: `user${++n}@example.test`, password: hash, role: 'user', ...fields }),
    addBusiness: (fields = {}) => insert('users', { email: `business${++n}@example.test`, password: hash, role: 'admin', until: days(30), ...fields }),
    addProperty: (fields = {}) => insert('properties', { title: `Home ${++n}`, area: 'Velachery', bhk: 2, type: 'Flat', listing: 'Sale', price: 50, images: [], panorama: '', status: 'approved', ...fields }),
    webLogin: async (user, portal) => request('POST', '/api/login', { body: { email: user.email, password: PASSWORD, ...(portal && { portal }) } }),
    appLogin: async user => (await request('POST', '/api/v1/auth/login', { body: { email: user.email, password: PASSWORD } })).body.data,
    async stop() {
      child.removeAllListeners('exit');
      const stopped = new Promise(resolve => child.once('exit', resolve));
      child.kill(); await stopped;
      await db.dropDatabase(); await db.close(); await memory?.stop();
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}
