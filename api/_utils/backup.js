/**
 * Database backup utility (Vercel Cron) — 原 scripts/backup-database.js 的函数化版本。
 * 由 admin.js 的 cron 分支调用：Vercel Cron 触发 /api/v2/admin，
 * 携带 `Authorization: Bearer $CRON_SECRET` 时执行本模块。
 * 流程：动态读取 public schema 全部表 → SELECT 导出 → gzip 压缩 → 上传 R2（db/milracle/backup-*.sql.gz）→ 清理 30 天前备份。
 */
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createGzip } from 'zlib';
import { Readable } from 'stream';
import { sql } from '@vercel/postgres';

const BACKUP_DIR = 'db/milracle';
const RETENTION_DAYS = 30;

function getR2() {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME) {
    throw new Error('R2 credentials are not configured');
  }
  return new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    },
  });
}

async function listTables() {
  const result = await sql.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  return result.rows.map((r) => r.tablename);
}

async function dumpTable(tableName) {
  const dataResult = await sql.query(`SELECT * FROM ${tableName}`);
  let sqlDump = `\n-- Table: ${tableName}\n`;
  sqlDump += `-- Records: ${dataResult.rows.length}\n\n`;
  sqlDump += `-- DROP TABLE IF EXISTS "${tableName}" CASCADE;\n\n`;
  if (dataResult.rows.length > 0) {
    for (const row of dataResult.rows) {
      const columns = Object.keys(row);
      const values = columns.map((col) => {
        const val = row[col];
        if (val === null) return 'NULL';
        if (typeof val === 'string') return `'${val.replace(/'/g, "''")}'`;
        if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
        if (val instanceof Date) return `'${val.toISOString()}'`;
        return val;
      });
      sqlDump += `INSERT INTO "${tableName}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${values.join(', ')});\n`;
    }
  }
  return sqlDump;
}

async function createBackup(r2, bucketName) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup-${timestamp}.sql`;

  let sqlDump = `-- Milracle Database Backup\n`;
  sqlDump += `-- Generated: ${new Date().toISOString()}\n`;
  sqlDump += `-- Database: Vercel Postgres\n--\n\n`;

  const tables = await listTables();
  for (const table of tables) {
    const tableDump = await dumpTable(table);
    sqlDump += tableDump;
  }

  const gzip = createGzip();
  const input = Readable.from(sqlDump);
  const chunks = [];
  const compressed = new Promise((resolve, reject) => {
    gzip.on('data', (chunk) => chunks.push(chunk));
    gzip.on('end', () => resolve(Buffer.concat(chunks)));
    gzip.on('error', reject);
    input.on('error', reject);
  });
  input.pipe(gzip);
  const compressedBuffer = await compressed;

  const key = `${BACKUP_DIR}/${filename}.gz`;
  await r2.send(new PutObjectCommand({
    Bucket: bucketName,
    Key: key,
    Body: compressedBuffer,
    ContentType: 'application/gzip',
    Metadata: {
      'backup-date': new Date().toISOString(),
      tables: tables.join(','),
    },
  }));

  return { key, compressedSizeKB: (compressedBuffer.length / 1024).toFixed(2) };
}

async function cleanupOldBackups(r2, bucketName) {
  const cutoffDate = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const response = await r2.send(new ListObjectsV2Command({
    Bucket: bucketName,
    Prefix: BACKUP_DIR + '/',
  }));
  let deleted = 0;
  if (response.Contents) {
    for (const obj of response.Contents) {
      if (obj.LastModified && new Date(obj.LastModified) < cutoffDate) {
        await r2.send(new DeleteObjectCommand({ Bucket: bucketName, Key: obj.Key }));
        deleted++;
      }
    }
  }
  return deleted;
}

export async function runBackup() {
  const r2 = getR2();
  const bucketName = process.env.R2_BUCKET_NAME;
  const { key, compressedSizeKB } = await createBackup(r2, bucketName);
  const cleaned = await cleanupOldBackups(r2, bucketName);
  return { uploaded: key, compressedSizeKB, cleanedOldBackups: cleaned };
}
