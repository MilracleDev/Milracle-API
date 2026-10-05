/**
 * Shared HTTP helpers for every handler under api/v2.
 *
 * The Milracle API is intentionally public: it is consumed from the web app,
 * player builds and third-party tooling, so every response carries a
 * permissive CORS header. Because `Access-Control-Allow-Origin: *` is
 * incompatible with credentialed requests, cross-origin callers must
 * authenticate with `Authorization: Bearer <jwt>` — cookies only work for
 * same-origin / top-level navigation flows.
 */

const ALLOW_METHODS = 'GET, POST, PUT, DELETE, OPTIONS';
const ALLOW_HEADERS = 'Content-Type, Authorization, Range';
const PREFLIGHT_MAX_AGE = '86400'; // cache preflight responses for 24h

/**
 * Applies the permissive CORS headers shared by all API endpoints.
 *
 * Returns `true` when the request was an OPTIONS preflight and has already
 * been answered with 204 — the caller must return immediately:
 *
 *   if (applyCors(req, res)) return;
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {boolean}
 */
export function applyCors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', ALLOW_METHODS);
    res.setHeader('Access-Control-Allow-Headers', ALLOW_HEADERS);
    res.setHeader('Access-Control-Max-Age', PREFLIGHT_MAX_AGE);
    res.status(204).end();
    return true;
  }
  return false;
}
