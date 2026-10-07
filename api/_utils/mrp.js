// Milracle Resource Pack (.mrp) 解析器。
//
// 文件布局（多字节整数均为大端序）：
//   char     magic[4]         "MRP0"
//   u32      formatVersion
//   MetaData
//     String  name
//     String  description
//     String  version
//     String  author
//     String  license
//     String  otherInformation
//     i64     createTime   (unix 毫秒)
//     i64     updateTime   (unix 毫秒)
//   ReservedBlock (4 String + 4 TimeStamp + 4 RawData)
//   DataArea
//     u64     blockCount
//     重复 blockCount 次:
//       String key
//       RawData data
//
// String: u64 长度 + UTF-8 字节
// RawData: u64 长度 + 原始字节

const MRP_MAGIC = 'MRP0';

class MrpReader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  remaining() {
    return this.buffer.length - this.offset;
  }

  readUInt32() {
    if (this.remaining() < 4) throw new Error('Unexpected end of file while reading u32');
    const value = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  readUInt64() {
    if (this.remaining() < 8) throw new Error('Unexpected end of file while reading u64');
    const value = this.buffer.readBigUInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  readInt64() {
    if (this.remaining() < 8) throw new Error('Unexpected end of file while reading i64');
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  readBytes(length) {
    if (typeof length === 'bigint') {
      if (length < 0n) throw new Error('Negative data length');
      if (BigInt(this.remaining()) < length) throw new Error('Unexpected end of file while reading data');
      length = Number(length);
    } else {
      if (length < 0) throw new Error('Negative data length');
      if (this.remaining() < length) throw new Error('Unexpected end of file while reading data');
    }
    const start = this.offset;
    this.offset += length;
    return this.buffer.subarray(start, this.offset);
  }

  readString() {
    const length = this.readUInt64();
    return this.readBytes(length).toString('utf8');
  }
}

// 解析 MetaData（上传入库所需的全部信息），不解析 ReservedBlock / DataArea。
export function parseMrpMeta(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new Error('File too short to be a valid resource pack');
  }

  const reader = new MrpReader(buffer);
  const magic = reader.readBytes(4).toString('ascii');
  if (magic !== MRP_MAGIC) {
    throw new Error('Bad magic (expected MRP0)');
  }

  const formatVersion = reader.readUInt32();

  return {
    formatVersion,
    name: reader.readString(),
    description: reader.readString(),
    version: reader.readString(),
    author: reader.readString(),
    license: reader.readString(),
    otherInformation: reader.readString(),
    createTime: Number(reader.readInt64()),
    updateTime: Number(reader.readInt64()),
  };
}

// 可选工具：按 key 读取 DataArea 中的数据块（未找到返回 null）。
export function readMrpDataBlock(buffer, key) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new Error('File too short to be a valid resource pack');
  }

  const reader = new MrpReader(buffer);
  const magic = reader.readBytes(4).toString('ascii');
  if (magic !== MRP_MAGIC) {
    throw new Error('Bad magic (expected MRP0)');
  }
  reader.readUInt32();

  // MetaData: 6 String + 2 TimeStamp
  for (let i = 0; i < 6; i++) reader.readString();
  reader.readInt64();
  reader.readInt64();

  // ReservedBlock: 4 String + 4 TimeStamp + 4 RawData
  for (let i = 0; i < 4; i++) reader.readString();
  for (let i = 0; i < 4; i++) reader.readInt64();
  for (let i = 0; i < 4; i++) reader.readBytes(reader.readUInt64());

  // DataArea
  const blockCount = Number(reader.readUInt64());
  for (let i = 0; i < blockCount; i++) {
    const blockKey = reader.readString();
    const data = reader.readBytes(reader.readUInt64());
    if (blockKey === key) return Buffer.from(data);
  }
  return null;
}

// —— 写入侧（分资源上传 finalize 重组用）——

class MrpWriter {
  constructor() {
    this.chunks = [];
  }

  writeBytes(bytes) {
    this.chunks.push(Buffer.from(bytes));
  }

  writeUInt32(value) {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value >>> 0);
    this.writeBytes(buf);
  }

  writeUInt64(value) {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(value));
    this.writeBytes(buf);
  }

  writeInt64(value) {
    const buf = Buffer.alloc(8);
    buf.writeBigInt64BE(BigInt(value));
    this.writeBytes(buf);
  }

  writeString(str) {
    const raw = Buffer.from(String(str ?? ''), 'utf8');
    this.writeUInt64(raw.length);
    this.writeBytes(raw);
  }

  writeRawData(data) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
    this.writeUInt64(raw.length);
    this.writeBytes(raw);
  }

  toBuffer() {
    return Buffer.concat(this.chunks);
  }
}

// 将 MetaData + 资源块重组为一个完整 .mrp 文件（与 parseMrpMeta /
// readMrpDataBlock 完全对称的布局）。用于前端解析包内资源后分资源上传、
// 服务端 finalize 重新打包的链路。
//
// meta: { formatVersion?, name, description, version, author, license,
//         otherInformation, createTime, updateTime }
// blocks: Array<{ key: string, data: Buffer }>（DataArea 数据块，按提交顺序）
export function writeMrpPackage({ meta = {}, blocks = [] } = {}) {
  const writer = new MrpWriter();
  writer.writeBytes(Buffer.from(MRP_MAGIC, 'ascii'));
  writer.writeUInt32(meta.formatVersion || 1);
  writer.writeString(meta.name);
  writer.writeString(meta.description);
  writer.writeString(meta.version);
  writer.writeString(meta.author);
  writer.writeString(meta.license);
  writer.writeString(meta.otherInformation);
  writer.writeInt64(meta.createTime || 0);
  writer.writeInt64(meta.updateTime || 0);

  // ReservedBlock: 4 String + 4 TimeStamp + 4 RawData（全部留空，与解析器跳过逻辑对应）
  for (let i = 0; i < 4; i++) writer.writeString('');
  for (let i = 0; i < 4; i++) writer.writeInt64(0);
  for (let i = 0; i < 4; i++) writer.writeRawData(Buffer.alloc(0));

  // DataArea
  writer.writeUInt64(blocks.length);
  for (const block of blocks) {
    writer.writeString(block.key);
    writer.writeRawData(block.data);
  }
  return writer.toBuffer();
}
