import { sql as vercelSql } from '@vercel/postgres';

/**
 * Shared PostgreSQL query helper built on @vercel/postgres's pooled `sql.query`.
 *
 * Why this exists:
 * `@vercel/postgres`'s tagged template `sql\`...\`` invokes `neon()` over stateless
 * HTTP fetch on every query (no connection reuse, ~1s+ overhead and occasional
 * UND_ERR_SOCKET failures), whereas `sql.query()` delegates to `VercelPool`
 * (`@neondatabase/serverless` WebSocket Pool) and reuses persistent pooled
 * connections within a request and across warm serverless invocations.
 */
export function sql(strings, ...values) {
  if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
    throw new TypeError('sql must be called as a tagged template literal');
  }
  let text = strings[0] ?? '';
  for (let i = 1; i < strings.length; i++) {
    text += `$${i}${strings[i] ?? ''}`;
  }
  return vercelSql.query(text, values);
}

sql.query = (text, params) => vercelSql.query(text, params);

export default sql;
