// Strict email validation & normalization shared across auth and user endpoints.
// Rejects any whitespace (leading, trailing, or internal) so malformed addresses
// can never silently register and later fail lookup during password reset.

export const STRICT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Strictly validates an email address without silently stripping whitespace.
 * @param {unknown} raw
 * @returns {{ ok: true, email: string } | { ok: false, code: string, error: string }}
 */
export function validateStrictEmail(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, code: 'invalid_email', error: '请输入邮箱地址' };
  }
  if (/\s/.test(raw)) {
    return { ok: false, code: 'email_contains_whitespace', error: '邮箱地址不能包含空格' };
  }
  if (raw.length > 254 || !STRICT_EMAIL_RE.test(raw)) {
    return { ok: false, code: 'invalid_email', error: '邮箱格式不正确' };
  }
  return { ok: true, email: raw.toLowerCase() };
}

/**
 * Validates a login identifier (either email or username).
 * Rejects whitespace when the identifier looks like an email address.
 * @param {unknown} raw
 * @returns {{ ok: true, isEmail: boolean, value: string, normalizedEmail: string | null } | { ok: false, code: string, error: string }}
 */
export function validateLoginIdentifier(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, code: 'invalid_request', error: 'Login and password are required' };
  }
  if (raw.includes('@')) {
    const emailCheck = validateStrictEmail(raw);
    if (!emailCheck.ok) return emailCheck;
    return { ok: true, isEmail: true, value: emailCheck.email, normalizedEmail: emailCheck.email };
  }
  return { ok: true, isEmail: false, value: raw, normalizedEmail: raw.trim().toLowerCase() };
}
