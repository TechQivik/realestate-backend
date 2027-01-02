import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const ACCESS_SECONDS = 15 * 60;
const REFRESH_SECONDS = 30 * 24 * 60 * 60;

// One record per signed-in device. currentToken is the id of the only refresh token that still works.
export const createSessions = ({ secret }) => {
  const Session = mongoose.model('Session', new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    currentToken: { type: String, required: true },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, expires: 0 }
  }, { timestamps: true }));
  const expiry = () => new Date(Date.now() + REFRESH_SECONDS * 1000);
  const live = () => ({ revokedAt: null, expiresAt: { $gt: new Date() } });
  const issue = (user, sid, jti) => ({
    accessToken: jwt.sign({ id: user.id, email: user.email, role: user.role, sid, typ: 'access' }, secret, { expiresIn: ACCESS_SECONDS }),
    refreshToken: jwt.sign({ sid, typ: 'refresh' }, secret, { expiresIn: REFRESH_SECONDS, jwtid: jti }),
    expiresIn: ACCESS_SECONDS
  });
  const read = token => {
    try { const claims = jwt.verify(token, secret); return claims.typ === 'refresh' ? claims : null; } catch { return null; }
  };
  const revoke = sid => Session.updateOne({ _id: sid, revokedAt: null }, { revokedAt: new Date() });

  return {
    async start(user) {
      const jti = randomUUID();
      const session = await Session.create({ userId: user._id, currentToken: jti, expiresAt: expiry() });
      return issue(user, session.id, jti);
    },
    // findUser returns the account, or null or an error when it may no longer sign in.
    async rotate(token, findUser) {
      const claims = read(token);
      if (!claims) return null;
      const session = await Session.findOne({ _id: claims.sid, ...live() });
      if (!session) return null;
      const user = await findUser(session.userId);
      if (!user) return null;
      const jti = randomUUID();
      const rotated = await Session.updateOne({ _id: session._id, currentToken: claims.jti, ...live() }, { currentToken: jti, expiresAt: expiry() });
      if (rotated.modifiedCount) return issue(user, session.id, jti);
      // An already used token came back, so it may have been copied. Sign this device out.
      await revoke(session._id);
      return null;
    },
    async end(token) { const claims = read(token); if (claims) await revoke(claims.sid); },
    revokeAll: userId => Session.updateMany({ userId, revokedAt: null }, { revokedAt: new Date() }),
    isActive: async sid => mongoose.isValidObjectId(sid) && Boolean(await Session.exists({ _id: sid, ...live() }))
  };
};
