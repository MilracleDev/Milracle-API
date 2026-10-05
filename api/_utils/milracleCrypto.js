import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Constant tables mirror `milracleEncryptPartCustom` in the client
// (see milracle_crypto.cpp for the authoritative values).

const FAKE_HEADER = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x01, 0x00];
const SIZE_XOR = [129, 87, 169, 171];

const SWAP_TABLE = [
  [4, 3], [14, 13], [4, 9], [5, 5],
  [8, 8], [14, 3], [7, 5], [0, 7],
  [2, 0], [11, 5], [13, 8], [9, 13],
  [14, 4], [10, 5], [12, 8], [7, 0],
];

const LINK_XOR_JMP_TABLE = [
  4, 4, 6, 5, 5, 4, 1, 8, 1, 7, 6, 8, 3, 6, 2, 6, 2, 4, 3, 5, 2, 5, 1, 1, 6, 2, 6, 2, 3, 8, 5, 7, 3, 7, 1, 1, 3, 4, 4, 5, 2, 7, 4, 1, 7, 4, 8, 1, 2, 6, 7, 8, 4, 1, 1, 5, 5, 6, 1, 3, 2, 4, 3, 8, 5, 1, 5, 8, 6, 8, 1, 4, 3, 8, 5, 6, 3, 4, 4, 4, 6, 1, 1, 6, 3, 6, 4, 4, 1, 8, 5, 6, 2, 4, 8, 3, 7, 3, 4, 2, 4, 6, 5, 3, 8, 3, 4, 1, 6, 4, 3, 8, 2, 6, 2, 6, 8, 7, 3, 4, 6, 6, 1, 3, 8, 4, 7, 1, 3, 6, 3, 7, 5, 7, 7, 4, 2, 2, 8, 5, 1, 2, 6, 1, 3, 8, 1, 3, 6, 7, 5, 8, 6, 5, 8, 6, 5, 7, 1, 5, 5, 5, 2, 7, 8, 7, 7, 1, 4, 1, 1, 4, 1, 6, 8, 6, 3, 6, 1, 1, 4, 6, 1, 4, 1, 7, 1, 8, 4, 2, 4, 3, 5, 7, 6, 3, 4, 2, 7, 5, 8, 5, 1, 4, 8, 2, 2, 2, 2, 8, 6, 5, 2, 3, 6, 4, 2, 6, 5, 1, 8, 1, 8, 6, 4, 2, 1, 8, 2, 5, 6, 7, 5, 1, 6, 7, 7, 4, 5, 8, 7, 6, 6, 7, 6, 8, 3, 2, 8, 7, 3, 8, 5, 4, 3, 8, 5, 6, 2, 4, 1, 1, 7, 3, 6, 8, 4, 2, 8, 8, 5, 6, 4, 2, 8, 8, 4, 4, 4, 5, 6, 5, 1, 8, 4, 1, 4, 1, 2, 8, 3, 1, 2, 5, 6, 6, 5, 7, 7, 2, 6, 5, 6, 4, 1, 7, 6, 7, 5, 6, 5, 4, 3, 3, 6, 4, 6, 8, 6, 4, 4, 5, 1, 3, 5, 6, 7, 3, 1, 8, 4, 7, 4, 6, 2, 7, 6, 2, 5, 1, 7, 1, 6, 6, 3, 1, 6, 4, 7, 6, 5, 6, 5, 7, 5, 1, 8, 1, 2, 6, 4, 8, 2, 2, 7, 4, 1, 3, 8, 2, 2, 4, 6, 6, 4, 7, 3, 7, 4, 7, 4, 6, 3, 1, 6, 3, 4, 4, 3, 5, 5, 4, 7, 7, 6, 4, 2, 8, 7, 4, 8, 8, 8, 7, 4, 4, 1, 1, 3, 7, 1, 1, 5, 5, 5, 7, 4, 8, 6, 7, 2, 1, 5, 7, 5, 1, 8, 8, 5, 6, 5, 1, 8, 7, 4, 4, 6, 5, 3, 7, 7, 4, 4, 7, 3, 2, 2, 2, 4, 2, 6, 3, 3, 2, 8, 3, 2, 3, 1, 4, 3, 4, 4, 1, 1, 6, 8, 7, 4, 6, 3, 8, 7, 5, 5, 8, 5, 1, 8, 4, 1, 6, 7, 5, 6, 6, 6, 8, 5, 5, 3, 7, 1, 4, 5, 2, 6, 7, 3, 4, 2, 4, 7, 7, 8, 2, 7, 2, 6, 5, 5, 5,
];

const ROLL_TABLE = [7, 1, 4, 0, 0, 4, 1, 5, 1, 0, 7, 2, 1, 7, 1, 7];
const XOR_TABLE = [184, 181, 163, 13, 151, 128, 35, 223, 38, 16, 167, 73, 47, 236, 219, 27];
const OFFSET_TABLE = [195, 200, 33, 81, 22, 40, 90, 148, 241, 236, 11, 131, 117, 52, 192, 2];

const BLOCK_SIZE = 16;
const RSA_BLOCK_SIZE = 256; // 2048-bit RSA-OAEP ciphertext block size

function toBuffer(data) {
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function swap(block, a, b) {
  const t = block[a];
  block[a] = block[b];
  block[b] = t;
}

function rol8(x, n) {
  if (n === 0) return x;
  return ((x << n) | (x >>> (8 - n))) & 0xff;
}

function ror8(x, n) {
  if (n === 0) return x;
  return ((x >>> n) | (x << (8 - n))) & 0xff;
}

/**
 * Forward custom block transform, mirroring `milracleEncryptPartCustom`.
 * Writes an 8-byte fake header, a 4-byte XORed big-endian size, then the
 * 16-byte-block transforms. Used by tests and to replicate client output.
 */
export function customBlockEncrypt(data) {
  const input = toBuffer(data);
  const rawDataSize = input.length;
  const blockCount = Math.ceil(rawDataSize / BLOCK_SIZE);
  const out = Buffer.alloc(12 + blockCount * BLOCK_SIZE);

  for (let i = 0; i < FAKE_HEADER.length; i++) out[i] = FAKE_HEADER[i];
  out[8] = ((rawDataSize >>> 24) & 0xff) ^ SIZE_XOR[0];
  out[9] = ((rawDataSize >>> 16) & 0xff) ^ SIZE_XOR[1];
  out[10] = ((rawDataSize >>> 8) & 0xff) ^ SIZE_XOR[2];
  out[11] = (rawDataSize & 0xff) ^ SIZE_XOR[3];

  const block = Buffer.alloc(BLOCK_SIZE);
  for (let blockIndex = 0; blockIndex < blockCount; blockIndex++) {
    const start = blockIndex * BLOCK_SIZE;
    const end = Math.min(rawDataSize, start + BLOCK_SIZE);
    block.fill(0);
    input.copy(block, 0, start, end);

    for (let j = 0; j < BLOCK_SIZE; j++) {
      swap(block, SWAP_TABLE[j][0], SWAP_TABLE[j][1]);
    }

    const linkXorJmp = LINK_XOR_JMP_TABLE[blockIndex % LINK_XOR_JMP_TABLE.length];
    for (let j = linkXorJmp; j < BLOCK_SIZE; j++) {
      block[j] ^= block[j - linkXorJmp];
    }

    for (let j = 0; j < BLOCK_SIZE; j++) {
      block[j] = rol8(block[j], ROLL_TABLE[j]);
    }

    for (let j = 0; j < BLOCK_SIZE; j++) {
      block[j] ^= XOR_TABLE[j];
    }

    for (let j = 0; j < BLOCK_SIZE; j++) {
      block[j] = (block[j] + OFFSET_TABLE[j]) & 0xff;
    }

    block.copy(out, 12 + start);
  }

  return out;
}

/**
 * Reverse custom block transform: parses the 12-byte header to recover
 * `rawDataSize`, then inverts each 16-byte block in reverse order, and
 * finally truncates to the raw size.
 */
export function customBlockDecrypt(data) {
  const input = toBuffer(data);
  if (input.length < 12) {
    throw new Error('Milracle custom payload too short');
  }

  const rawDataSize =
    (((input[8] ^ SIZE_XOR[0]) << 24) |
      ((input[9] ^ SIZE_XOR[1]) << 16) |
      ((input[10] ^ SIZE_XOR[2]) << 8) |
      (input[11] ^ SIZE_XOR[3])) >>> 0;

  const blockCount = Math.ceil(rawDataSize / BLOCK_SIZE);
  const payload = input.subarray(12);
  if (payload.length < blockCount * BLOCK_SIZE) {
    throw new Error('Milracle custom payload truncated');
  }

  const out = Buffer.alloc(rawDataSize);
  const block = Buffer.alloc(BLOCK_SIZE);

  for (let blockIndex = 0; blockIndex < blockCount; blockIndex++) {
    const start = blockIndex * BLOCK_SIZE;
    block.fill(0);
    payload.copy(block, 0, start, start + BLOCK_SIZE);

    for (let j = 0; j < BLOCK_SIZE; j++) {
      block[j] = (block[j] - OFFSET_TABLE[j]) & 0xff;
    }

    for (let j = 0; j < BLOCK_SIZE; j++) {
      block[j] ^= XOR_TABLE[j];
    }

    for (let j = 0; j < BLOCK_SIZE; j++) {
      block[j] = ror8(block[j], ROLL_TABLE[j]);
    }

    const linkXorJmp = LINK_XOR_JMP_TABLE[blockIndex % LINK_XOR_JMP_TABLE.length];
    for (let j = BLOCK_SIZE - 1; j >= linkXorJmp; j--) {
      block[j] ^= block[j - linkXorJmp];
    }

    for (let j = BLOCK_SIZE - 1; j >= 0; j--) {
      swap(block, SWAP_TABLE[j][0], SWAP_TABLE[j][1]);
    }

    block.copy(out, start, 0, Math.min(BLOCK_SIZE, rawDataSize - start));
  }

  return out;
}

/**
 * Read the plaintext size encoded in the 12-byte header of a custom-encrypted
 * payload, without decrypting anything. Returns null when too short.
 */
export function readEncryptedPayloadSize(data) {
  const input = toBuffer(data);
  if (input.length < 12) return null;
  return (
    (((input[8] ^ SIZE_XOR[0]) << 24) |
      ((input[9] ^ SIZE_XOR[1]) << 16) |
      ((input[10] ^ SIZE_XOR[2]) << 8) |
      (input[11] ^ SIZE_XOR[3])) >>> 0
  );
}

/**
 * Detect whether a stored object is still in the client-encrypted format.
 *
 * An encrypted record is a 12-byte header followed by exactly
 * ceil(size / 16) * 16 payload bytes, so the size encoded in the header must
 * match the object length. `totalSize` is the full object length and may be
 * omitted when `data` already holds the whole object (e.g. a ranged read of
 * the header only).
 */
export function isEncryptedRecord(data, totalSize) {
  const input = toBuffer(data);
  const size = readEncryptedPayloadSize(input);
  if (!size) return false;

  const objectSize = Number.isFinite(totalSize) ? totalSize : input.length;
  if (!Number.isFinite(objectSize) || objectSize <= 12) return false;

  return Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE === objectSize - 12;
}

/**
 * Decrypt a record with the local RSA private key when it is still encrypted.
 * Objects that already hold plaintext are returned untouched.
 * Returns { data, decrypted }.
 */
export function decryptRecordIfNeeded(data, totalSize) {
  const input = toBuffer(data);
  if (!isEncryptedRecord(input, totalSize)) return { data: input, decrypted: false };

  try {
    return { data: decryptRecord(input), decrypted: true };
  } catch (e) {
    // Matched the encrypted layout but is not decryptable (e.g. truncated
    // upload). Serve the stored bytes instead of failing the request.
    console.warn('milracleCrypto: record looked encrypted but failed to decrypt:', e && e.message ? e.message : e);
    return { data: input, decrypted: false };
  }
}

let cachedPrivateKey = null;

const PRIVATE_KEY_ENV = 'MILRACLE_RSA_PRIVATE_KEY';

// The private key can be supplied through the environment (recommended for
// deployments) as either:
//   - the PEM text itself (real newlines, or literal \n escapes)
//   - the PEM base64-encoded on a single line
// Returns null when the variable is unset or unparseable.
function readPrivateKeyFromEnv() {
  const raw = process.env[PRIVATE_KEY_ENV];
  if (!raw) return null;

  let pem = raw.trim();

  // Env UIs often cannot store real newlines, so accept literal \n escapes.
  if (!pem.includes('\n') && pem.includes('\\n')) {
    pem = pem.replace(/\\n/g, '\n');
  }

  // No PEM header: assume the value is base64-encoded PEM.
  if (!pem.includes('-----BEGIN')) {
    pem = Buffer.from(pem, 'base64').toString('utf8');
  }

  if (!pem.includes('-----BEGIN')) {
    console.warn(`milracleCrypto: ${PRIVATE_KEY_ENV} is set but is not a PEM key — falling back to the key file`);
    return null;
  }

  return pem;
}

function getPrivateKey() {
  if (cachedPrivateKey) return cachedPrivateKey;

  let pem = null;
  try {
    pem = readPrivateKeyFromEnv();
  } catch (e) {
    console.warn(`milracleCrypto: ${PRIVATE_KEY_ENV} could not be parsed — falling back to the key file:`, e.message);
  }

  if (!pem) {
    const pemPath = path.resolve(__dirname, '../../milracle_rsa_private.pem');
    try {
      pem = fs.readFileSync(pemPath, 'utf8');
    } catch (e) {
      throw new Error(
        `Milracle RSA private key unavailable: set ${PRIVATE_KEY_ENV} or place the PEM at ${pemPath} (${e.message})`
      );
    }
  }

  cachedPrivateKey = crypto.createPrivateKey(pem);
  return cachedPrivateKey;
}

function rsaPrivateDecrypt(data) {
  const key = getPrivateKey();
  const parts = [];
  for (let offset = 0; offset < data.length; offset += RSA_BLOCK_SIZE) {
    const chunk = data.subarray(offset, offset + RSA_BLOCK_SIZE);
    if (chunk.length !== RSA_BLOCK_SIZE) {
      throw new Error('Milracle RSA ciphertext length must be a multiple of 256 bytes');
    }
    parts.push(
      crypto.privateDecrypt(
        {
          key,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha1',
        },
        chunk
      )
    );
  }
  return Buffer.concat(parts);
}

/**
 * Decrypt a client-encrypted record (MilRecord) back to its original bytes.
 * Reverses: custom(s3) -> s2, RSA-OAEP-SHA1 private decrypt -> s1,
 * custom(s1) -> original data.
 */
export function decryptRecord(buffer) {
  const s2 = customBlockDecrypt(buffer);
  const s1 = rsaPrivateDecrypt(s2);
  return customBlockDecrypt(s1);
}