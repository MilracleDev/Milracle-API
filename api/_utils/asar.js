/**
 * Minimal ASAR archive reader, following the client `AsarUnpacker` layout:
 *   - seek(4): skip the first 4 bytes
 *   - read i32 headerSize, subtract 8
 *   - skip another 8 bytes
 *   - read headerSize bytes as the UTF-8 JSON header
 *   - the remaining bytes form the data area
 */

export function parseAsar(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (buf.length < 16) {
    throw new Error('Milracle ASAR buffer too small');
  }

  const headerSize = buf.readInt32LE(4) - 8;
  if (headerSize < 0) {
    throw new Error('Milracle ASAR header size invalid');
  }

  const jsonStart = 16;
  const jsonEnd = jsonStart + headerSize;
  if (buf.length < jsonEnd) {
    throw new Error('Milracle ASAR header truncated');
  }

  const header = JSON.parse(buf.toString('utf8', jsonStart, jsonEnd));
  const dataArea = buf.subarray(jsonEnd);

  return { header, dataArea };
}

function normalizePath(path) {
  if (typeof path !== 'string') return null;

  let normalized = path.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return null;

  const segments = normalized
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');

  if (segments.some((segment) => segment === '..')) return null;

  return segments;
}

/**
 * Read a file from a parsed ASAR archive by its path. Returns a Buffer, or
 * null when the path is a directory, points outside the archive, or is absent.
 */
export function readFile(asar, path) {
  const segments = normalizePath(path);
  if (!segments || !asar || typeof asar !== 'object') return null;

  let node = asar.header && asar.header.files;
  if (!node || typeof node !== 'object') return null;

  for (const segment of segments) {
    if (!node || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, segment)) {
      return null;
    }
    const child = node[segment];
    // Descend into directory nodes (which hold a nested `files` map).
    if (child && typeof child === 'object' && child.files && typeof child.files === 'object') {
      node = child.files;
    } else {
      node = child;
    }
  }

  if (!node || typeof node !== 'object') return null;
  if (typeof node.offset !== 'number' || typeof node.size !== 'number') return null;
  if (node.offset < 0 || node.size < 0) return null;

  return Buffer.from(asar.dataArea.subarray(node.offset, node.offset + node.size));
}