import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { ListObjectsCommand } from '@aws-sdk/client-s3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

async function test() {
    try {
        // Dynamic import to ensure env vars are loaded first
        const { r2 } = await import('../api/_utils/r2.js');

        console.log('Testing R2 connection...');
        console.log('Bucket:', process.env.R2_BUCKET_NAME);
        console.log('Account ID:', process.env.R2_ACCOUNT_ID ? '******' + process.env.R2_ACCOUNT_ID.slice(-4) : 'Not Set');

        const command = new ListObjectsCommand({ Bucket: process.env.R2_BUCKET_NAME, MaxKeys: 1 });
        const response = await r2.send(command);
        console.log('Connection successful!');
        console.log('Bucket check:', response.Contents ? `Found ${response.Contents.length} items` : 'Bucket is empty or no items returned');
    } catch (err) {
        console.error('Connection failed:', err);
        console.error('Error details:', err.message);
    }
}

test();
