import jwt from 'jsonwebtoken';
import { JWT_SECRET } from './config.js';

export function verifyToken(req) {
  const authHeader = req.headers.authorization;
  let token;
  if (authHeader) {
    const parts = authHeader.split(' ');
    const candidate = parts.length > 1 ? parts[1] : parts[0];
    if (candidate && candidate !== 'null' && candidate !== 'undefined' && candidate !== 'Bearer') {
      token = candidate;
    }
  }

  // If no token from Authorization header, try cookie named 'token'
  if (!token && req.headers && req.headers.cookie) {
    const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(s => {
      const [k,v] = s.split('=')
      return [k && k.trim(), v && v.trim()]
    }).filter(Boolean))
    token = cookies['token']
  }

  if (!token) {
    throw new Error('No token provided');
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    return decoded;
  } catch {
    throw new Error('Invalid token');
  }
}

export function isAdmin(user) {
  return user && (user.role === 'admin');
}

// Reviewer / moderator / admin all have moderation privileges (e.g. chart & resource pack review)
export function isPrivileged(user) {
  return user && ['admin', 'reviewer', 'moderator'].includes(user.role);
}

// Moderator / admin have management privileges beyond reviewing
// (e.g. ticket handling, comment/content moderation, chart deletion, admin file upload)
export function isModerator(user) {
  return user && ['admin', 'moderator'].includes(user.role);
}
