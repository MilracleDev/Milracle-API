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
