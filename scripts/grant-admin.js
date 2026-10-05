import dotenv from 'dotenv';
import { sql } from '@vercel/postgres';

dotenv.config({ path: '.env.local' });

async function grantAdmin() {
  try {
    console.log('Granting admin role to user ID 1...');
    const result = await sql`
      UPDATE users
      SET role = 'admin'
      WHERE id = 1
      RETURNING id, username, role;
    `;

    if (result.rowCount > 0) {
      console.log('Success! User updated:', result.rows[0]);
    } else {
      console.log('User ID 1 not found.');
    }
  } catch (error) {
    console.error('Error updating user:', error);
  }
}

grantAdmin();
