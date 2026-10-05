import { sendVerificationEmail } from '../api/_utils/email.js';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

const to = process.argv[2];
const code = process.argv[3] || Math.floor(100000 + Math.random()*900000).toString();

if (!to) {
  console.error('Usage: node send-to-address.js <email> [code]');
  process.exit(2);
}

(async ()=>{
  try{
    console.log('Sending verification email to', to);
    const info = await sendVerificationEmail(to, code);
    console.log('Send result:', info);
    process.exit(0);
  }catch(e){
    console.error('Send failed:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
})();
