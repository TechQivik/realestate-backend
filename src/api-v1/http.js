import { randomUUID } from 'crypto';
import mongoose from 'mongoose';

export class ApiError extends Error {
  constructor(status, code, message, fields) { super(message); Object.assign(this, { status, code, fields }); }
}
export const invalid = (fields, message = 'Check the highlighted fields.') => new ApiError(400, 'VALIDATION_ERROR', message, fields);
export const notFound = message => new ApiError(404, 'NOT_FOUND', message);
export const isId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value) && mongoose.isValidObjectId(value);

const requestId = res => res.locals.requestId ??= `req_${randomUUID()}`;
export const send = (res, data, { status = 200, ...meta } = {}) =>
  res.status(status).json({ success: true, data, meta: { requestId: requestId(res), ...meta }, error: null });

// Rejects unknown keys and anything that is not a plain string, so query operators can never reach MongoDB.
export const strings = (source, allowed) => {
  const fields = {}, values = {};
  if (source != null && (typeof source !== 'object' || Array.isArray(source))) throw invalid({}, 'Send a JSON object.');
  for (const [key, value] of Object.entries(source ?? {})) {
    if (!allowed.includes(key)) fields[key] = 'Unknown field';
    else if (typeof value !== 'string') fields[key] = 'Must be a single text value';
    else values[key] = value.trim();
  }
  if (Object.keys(fields).length) throw invalid(fields);
  return values;
};

export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  let { status, code, message, fields } = err;
  if (!(err instanceof ApiError)) {
    if (err.type === 'entity.parse.failed') [status, code, message] = [400, 'INVALID_JSON', 'The request body is not valid JSON.'];
    else if (err.type === 'entity.too.large') [status, code, message] = [413, 'PAYLOAD_TOO_LARGE', 'The request is too large.'];
    else {
      console.error(`${requestId(res)} ${req.method} ${req.baseUrl}${req.path} failed:`, err.message);
      [status, code, message] = [500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.'];
    }
    fields = undefined;
  }
  res.status(status).json({ success: false, data: null, error: { code, message, ...(fields && { fields }) }, meta: { requestId: requestId(res) } });
};
