#!/usr/bin/env node

/**
 * PostgreSQL Database Restore Script from Cloudflare R2
 * 
 * This script:
 * 1. Lists available backups from R2
 * 2. Downloads the specified backup
 * 3. Decompresses the backup
 * 4. Restores data to Vercel Postgres
 * 
 * Usage:
 *   node scripts/restore-database.js [backup-filename]
 *   node scripts/restore-database.js --list  (to list available backups)
 * 
 * Example:
 *   node scripts/restore-database.js backup-2025-12-09T10-30-00-000Z.sql.gz
 */

import { sql } from '@vercel/postgres';
import { S3Client, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { createGunzip } from 'zlib';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

const BACKUP_DIR = 'db/milracle';

// Initialize R2 client
const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

/**
 * List available backups
 */
async function listBackups() {
  console.log('Available backups:\n');
  
  try {
    const response = await r2.send(new ListObjectsV2Command({
      Bucket: process.env.R2_BUCKET_NAME,
      Prefix: BACKUP_DIR + '/',
    }));
    
    if (!response.Contents || response.Contents.length === 0) {
      console.log('No backups found.');
      return [];
    }
    
    const backups = response.Contents
      .filter(obj => obj.Key.endsWith('.sql.gz'))
      .sort((a, b) => b.LastModified - a.LastModified);
    
    backups.forEach((backup, index) => {
      const filename = backup.Key.split('/').pop();
      const size = (backup.Size / 1024).toFixed(2);
      const date = backup.LastModified.toLocaleString();
      console.log(`${index + 1}. ${filename}`);
      console.log(`   Date: ${date}`);
      console.log(`   Size: ${size} KB\n`);
    });
    
    return backups;
  } catch (error) {
    console.error('Error listing backups:', error);
    return [];
  }
}

/**
 * Download and decompress backup
 */
async function downloadBackup(filename) {
  const key = `${BACKUP_DIR}/${filename}`;
  
  console.log(`Downloading backup: ${key}...`);
  
  try {
    const response = await r2.send(new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
    }));
    
    const gunzip = createGunzip();
    const chunks = [];
    
    const decompressed = new Promise((resolve, reject) => {
      gunzip.on('data', (chunk) => chunks.push(chunk));
      gunzip.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      gunzip.on('error', reject);
      response.Body.on('error', reject);
    });
    
    response.Body.pipe(gunzip);
    const sqlContent = await decompressed;
    
    console.log(`✅ Backup downloaded and decompressed (${(sqlContent.length / 1024).toFixed(2)} KB)`);
    return sqlContent;
  } catch (error) {
    console.error('❌ Error downloading backup:', error);
    throw error;
  }
}

/**
 * Restore database from SQL content
 */
async function restoreDatabase(sqlContent) {
  console.log('\n⚠️  WARNING: This will execute SQL statements from the backup.');
  console.log('⚠️  Make sure you have reviewed the backup file.');
  console.log('\nStarting restoration...\n');
  
  // Split SQL into individual statements
  const statements = sqlContent
    .split('\n')
    .filter(line => !line.startsWith('--') && line.trim().length > 0)
    .join('\n')
    .split(';')
    .filter(stmt => stmt.trim().length > 0);
  
  let successCount = 0;
  let errorCount = 0;
  
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i].trim();
    if (!stmt) continue;
    
    try {
      await sql.query(stmt);
      successCount++;
      
      if (i % 100 === 0) {
        console.log(`Progress: ${i}/${statements.length} statements executed...`);
      }
    } catch (error) {
      errorCount++;
      console.error(`Error executing statement ${i}:`, error.message);
      // Continue with other statements
    }
  }
  
  console.log(`\n✅ Restoration completed`);
  console.log(`   Success: ${successCount} statements`);
  console.log(`   Errors: ${errorCount} statements`);
}

/**
 * Confirm action with user
 */
async function confirm(message) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  
  return new Promise((resolve) => {
    rl.question(`${message} (yes/no): `, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'yes');
    });
  });
}

/**
 * Main execution
 */
async function main() {
  const args = process.argv.slice(2);
  
  console.log('='.repeat(60));
  console.log('Milracle Database Restore');
  console.log('='.repeat(60));
  console.log();
  
  // List backups mode
  if (args[0] === '--list' || args.length === 0) {
    await listBackups();
    
    if (args.length === 0) {
      console.log('\nUsage: node scripts/restore-database.js <backup-filename>');
      console.log('       node scripts/restore-database.js --list\n');
    }
    
    process.exit(0);
  }
  
  const filename = args[0];
  
  // Confirm restoration
  console.log(`You are about to restore from: ${filename}`);
  const confirmed = await confirm('\n⚠️  This will overwrite current database data. Continue?');
  
  if (!confirmed) {
    console.log('Restoration cancelled.');
    process.exit(0);
  }
  
  try {
    // Download backup
    const sqlContent = await downloadBackup(filename);
    
    // Restore database
    await restoreDatabase(sqlContent);
    
    console.log('\n' + '='.repeat(60));
    console.log('Database restored successfully!');
    console.log('='.repeat(60));
    
    process.exit(0);
  } catch (error) {
    console.error('\n❌ Restoration failed:', error);
    process.exit(1);
  }
}

main();
