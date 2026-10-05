import { sql } from '@vercel/postgres';
import dotenv from 'dotenv';

dotenv.config();

async function register() {
  const clientId = 'milracle';
  const name = 'Milracle Third-party Application';
  const author = 'SeRazon'; // Based on repo owner
  const redirectUris = 'http://localhost:3000/milkloud,https://milracle.xhsr.org.cn/milkloud';

  try {
    await sql`
      INSERT INTO OAuthClients (client_id, name, author, redirect_uris)
      VALUES (${clientId}, ${name}, ${author}, ${redirectUris})
      ON CONFLICT (client_id) DO UPDATE SET
        name = EXCLUDED.name,
        author = EXCLUDED.author,
        redirect_uris = EXCLUDED.redirect_uris
    `;
    console.log('Client registered successfully!');
    console.log('Client ID:', clientId);
    console.log('Application Name:', name);
    console.log('Author:', author);
    console.log('Redirect URIs:', redirectUris);
  } catch (error) {
    console.error('Failed to register client:', error);
  }
}

register();
