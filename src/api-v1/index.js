import { Router } from 'express';
import { accountRoutes } from './accounts.js';
import { ApiError, errorHandler, notFound } from './http.js';
import { propertyRoutes } from './properties.js';
import { shortlistRoutes } from './shortlists.js';

// Contract: docs/api-v1.md. Models and the shared sign-in check come from server.js.
export const createApiV1 = deps => {
  const requireUser = async (req, res, next) => {
    const { user, status, error } = await deps.authenticate(req.headers.authorization);
    if (!user) throw new ApiError(status, status === 401 ? 'UNAUTHENTICATED' : 'ACCOUNT_DISABLED', error);
    req.user = user; next();
  };
  const shared = { ...deps, requireUser };
  const router = Router();
  router.use(accountRoutes(shared), propertyRoutes(shared), shortlistRoutes(shared));
  router.use(() => { throw notFound('No such endpoint'); });
  return router;
};
export { errorHandler };
