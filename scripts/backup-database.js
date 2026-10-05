#!/usr/bin/env node

/**
 * PostgreSQL Database Backup Script for Vercel Postgres → Cloudflare R2
 *
 * This script:
 * 1. Connects to Vercel Postgres database
 * 2. Exports all data to SQL format
 * 3. Compresses the backup using gzip
 * 4. Uploads to Cloudflare R2 storage at /db/milracle/
 * 5. Keeps backups for specified retention period
 *
 * Usage:
 *   node scripts/backup-database.js
 *
 * Environment Variables Required:
 *   - POSTGRES_URL: Vercel Postgres connection string
 *   - R2_ACCOUNT_ID: Cloudflare R2 account ID
 *   - R2_ACCESS_KEY_ID: R2 access key
 *   - R2_SECRET_ACCESS_KEY: R2 secret key
 *   - R2_BUCKET_NAME: R2 bucket name
 */

// sql will be dynamically imported AFTER env is loaded to ensure connection string is available
// (we import it with top-level await below)

import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createGzip } from 'zlib';
import { Readable } from 'stream';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from repo root .env.local if present
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

// Ensure a Postgres connection string is available (try POSTGRES_URL or DATABASE_URL)
if (!process.env.POSTGRES_URL && !process.env.DATABASE_URL) {
  console.error('Missing POSTGRES_URL or DATABASE_URL in environment. Please set it in your .env.local or environment.');
  process.exit(1);
}

// Prefer POSTGRES_URL but fall back to DATABASE_URL
if (!process.env.POSTGRES_URL && process.env.DATABASE_URL) process.env.POSTGRES_URL = process.env.DATABASE_URL;

// Import @vercel/postgres AFTER loading env so it can pick up the connection string
const { sql } = await import('@vercel/postgres');

// Configuration
const BACKUP_DIR = 'db/milracle';
const RETENTION_DAYS = 30; // Keep backups for 30 days
const TABLES = ['Users', 'Charts', 'Scores', 'Announcements', 'TeamMembers', 'Creations', 'Downloads', 'Follows', 'VerificationCodes', 'PasswordResetCodes'];

// Initialize R2 client if credentials are available, otherwise we'll fallback to local save
let r2 = null;
let SKIP_UPLOAD_TO_R2 = false;
if (process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET_NAME) {
  r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
} else {
  SKIP_UPLOAD_TO_R2 = true;
  console.warn('R2 credentials or bucket not found in env; backups will be written to local ./backups instead of uploading to R2.');
}

/**
 * Generate SQL dump for a table
 */
async function dumpTable(tableName) {
  // Validate table name against whitelist
  if (!TABLES.includes(tableName)) {
    throw new Error(`Invalid table name: ${tableName}`);
  }

  console.log(`Backing up table: ${tableName}`);

  try {
    // Get table data
    const dataResult = await sql.query(`SELECT * FROM ${tableName}`);

    let sqlDump = `\n-- Table: ${tableName}\n`;
    sqlDump += `-- Records: ${dataResult.rows.length}\n\n`;

    // Generate CREATE TABLE statement (simplified)
    sqlDump += `-- DROP TABLE IF EXISTS "${tableName}" CASCADE;\n\n`;

    // Generate INSERT statements
    if (dataResult.rows.length > 0) {
      for (const row of dataResult.rows) {
        const columns = Object.keys(row);
        const values = columns.map(col => {
          const val = row[col];
          if (val === null) return 'NULL';
          if (typeof val === 'string') return `'${val.replace(/'/g, "''")}'`;
          if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
          if (val instanceof Date) return `'${val.toISOString()}'`;
          return val;
        });

        sqlDump += `INSERT INTO "${tableName}" (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${values.join(', ')});\n`;
      }
    }

    return sqlDump;
  } catch (error) {
    console.error(`Error backing up table ${tableName}:`, error);
    return `-- Error backing up table ${tableName}: ${error.message}\n`;
  }
}

/**
 * Create full database backup
 */
async function createBackup() {
  console.log('Starting database backup...');

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup-${timestamp}.sql`;

  let sqlDump = `-- Milracle Database Backup\n`;
  sqlDump += `-- Generated: ${new Date().toISOString()}\n`;
  sqlDump += `-- Database: Vercel Postgres\n`;
  sqlDump += `--\n\n`;

  // Backup all tables
  for (const table of TABLES) {
    const tableDump = await dumpTable(table);
    sqlDump += tableDump;
  }

  console.log('Database dump created, compressing...');

  // Compress the SQL dump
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

  console.log(`Compressed size: ${(compressedBuffer.length / 1024).toFixed(2)} KB`);

  // Upload to R2 (or fallback to local file)
  const key = `${BACKUP_DIR}/${filename}.gz`;

  if (SKIP_UPLOAD_TO_R2) {
    const outDir = path.resolve(__dirname, '../backups');
    await fs.mkdir(outDir, { recursive: true });
    const outPath = path.join(outDir, `${filename}.gz`);
    await fs.writeFile(outPath, compressedBuffer);
    console.log(`✅ Backup saved locally: ${outPath}`);
    return outPath;
  }

  try {
    await r2.send(new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
      Body: compressedBuffer,
      ContentType: 'application/gzip',
      Metadata: {
        'backup-date': new Date().toISOString(),
        'tables': TABLES.join(','),
      },
    }));

    console.log(`✅ Backup uploaded successfully: ${key}`);
    return key;
  } catch (error) {
    console.error('❌ Failed to upload backup:', error);
    throw error;
  }
}

/**
 * Clean up old backups
 */
async function cleanupOldBackups() {
  console.log(`\nCleaning up backups older than ${RETENTION_DAYS} days...`);

  try {
    const now = new Date();
    const cutoffDate = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);

    if (SKIP_UPLOAD_TO_R2) {
      // Clean up local backups directory
      const outDir = path.resolve(__dirname, '../backups');
      try {
        const files = await fs.readdir(outDir);
        let deletedCount = 0;
        for (const f of files) {
          if (!f.endsWith('.gz')) continue;
          const p = path.join(outDir, f);
          const stat = await fs.stat(p);
          if (stat.mtime < cutoffDate) {
            await fs.unlink(p);
            console.log(`Deleted local old backup: ${p}`);
            deletedCount++;
          }
        }
        console.log(`✅ Cleaned up ${deletedCount} old local backup(s)`);
      } catch (err) {
        if (err.code === 'ENOENT') {
          console.log('No local backups directory found; nothing to clean.');
        } else {
          console.error('❌ Error during local cleanup:', err);
        }
      }
      return;
    }

    const listCommand = new ListObjectsV2Command({
      Bucket: process.env.R2_BUCKET_NAME,
      Prefix: BACKUP_DIR + '/',
    });

    const response = await r2.send(listCommand);

    if (!response.Contents || response.Contents.length === 0) {
      console.log('No backups found to clean up.');
      return;
    }

    let deletedCount = 0;

    for (const obj of response.Contents) {
      if (obj.LastModified < cutoffDate) {
        await r2.send(new DeleteObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: obj.Key,
        }));
        console.log(`Deleted old backup: ${obj.Key}`);
        deletedCount++;
      }
    }

    console.log(`✅ Cleaned up ${deletedCount} old backup(s)`);
  } catch (error) {
    console.error('❌ Error during cleanup:', error);
  }
}

/**
 * Main execution
 */
async function main() {
  try {
    console.log('='.repeat(60));
    console.log('Milracle Database Backup');
    console.log('='.repeat(60));
    console.log();

    // Create backup
    await createBackup();

    // Cleanup old backups
    await cleanupOldBackups();

    console.log();
    console.log('='.repeat(60));
    console.log('Backup completed successfully!');
    console.log('='.repeat(60));

    process.exit(0);
  } catch (error) {
    console.error('\n❌ Backup failed:', error);
    process.exit(1);
  }
}

// Run the script
main();
