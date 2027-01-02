import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { ApiError, invalid, send, strings } from './http.js';

const profile = u => ({ id: u.id, name: u.name ?? '', email: u.email, role: u.role });

export const accountRoutes = ({ User, sessions, requireUser, blocked, isStaff }) => {
  const router = Router();
  // Older accounts keep the capital letters they were typed with, so match email without regard to case.
  const byEmail = email => User.find({ email }).collation({ locale: 'en', strength: 2 }).limit(2);
  const credentials = body => {
    const { email = '' } = strings(body, ['email', 'password']);
    return { email, password: body?.password ?? '' }; // not trimmed: spaces can be part of a password
  };
  const signedIn = async (res, user, status) => send(res, { ...await sessions.start(user), user: profile(user) }, { status });
  const assertAllowed = user => { if (blocked(user)) throw new ApiError(403, 'ACCOUNT_DISABLED', blocked(user)); };

  router.post('/auth/register', async (req, res) => {
    const { email, password } = credentials(req.body);
    const fields = {};
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) fields.email = 'Enter a valid email';
    if (password.length < 8) fields.password = 'Use 8 or more characters';
    if (Object.keys(fields).length) throw invalid(fields);
    const taken = () => new ApiError(409, 'EMAIL_TAKEN', 'This email is already registered');
    if ((await byEmail(email)).length) throw taken();
    let user;
    try { user = await User.create({ email: email.toLowerCase(), password: await bcrypt.hash(password, 10) }); }
    catch (error) { throw error.code === 11000 ? taken() : error; }
    await signedIn(res, user, 201);
  });
  router.post('/auth/login', async (req, res) => {
    const { email, password } = credentials(req.body);
    const matches = await byEmail(email);
    const user = matches.length > 1 ? await User.findOne({ email }) : matches[0];
    if (!user || !(await bcrypt.compare(password, user.password))) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    if (isStaff(user)) throw new ApiError(403, 'STAFF_ACCOUNT', 'Use the staff sign-in page on the website');
    assertAllowed(user);
    await signedIn(res, user);
  });
  router.post('/auth/refresh', async (req, res) => {
    const { refreshToken = '' } = strings(req.body, ['refreshToken']);
    const pair = await sessions.rotate(refreshToken, async id => {
      const user = await User.findById(id);
      if (user) assertAllowed(user);
      return user;
    });
    if (!pair) throw new ApiError(401, 'SESSION_EXPIRED', 'Please log in again');
    send(res, pair);
  });
  router.post('/auth/logout', async (req, res) => {
    const { refreshToken = '' } = strings(req.body, ['refreshToken']);
    await sessions.end(refreshToken);
    send(res, { loggedOut: true });
  });
  router.get('/me', requireUser, (req, res) => send(res, profile(req.user)));
  router.patch('/me', requireUser, async (req, res) => {
    const { name } = strings(req.body, ['name']);
    if (!name || name.length > 100) throw invalid({ name: 'Enter a name of up to 100 characters' });
    req.user.name = name;
    await req.user.save();
    send(res, profile(req.user));
  });
  return router;
};
