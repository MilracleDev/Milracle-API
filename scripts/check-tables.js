import { sql } from '@vercel/postgres';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

const tables = ['verificationcodes','passwordresetcodes','follows'];
(async ()=>{
  try{
    for(const t of tables){
      const { rows } = await sql`SELECT to_regclass(${t}) as exists`;
      console.log(t, 'exists:', rows[0].exists !== null);
    }
    process.exit(0);
  }catch(e){
    console.error(e);
    process.exit(1);
  }
})();
