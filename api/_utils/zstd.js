import zlib from 'node:zlib';

/**
 * Decompress a Zstandard-compressed buffer using Node's built-in zlib support.
 */
export function decompressZstd(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  // 解压上限：压缩端的大小限制管不住解压端（可放大数十倍），防内存被打爆
  const MAX_OUTPUT = 64 * 1024 * 1024;
  return zlib.zstdDecompressSync(buf, { maxOutputLength: MAX_OUTPUT });
}