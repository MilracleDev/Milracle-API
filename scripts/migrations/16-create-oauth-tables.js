import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    // 1. OAuth Clients Table
    await sql`
      CREATE TABLE IF NOT EXISTS OAuthClients (
        client_id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        author VARCHAR(255),
        redirect_uris TEXT NOT NULL, -- Comma-separated or JSON list
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 2. OAuth Authorization Codes Table
    await sql`
      CREATE TABLE IF NOT EXISTS OAuthAuthorizationCodes (
        code VARCHAR(255) PRIMARY KEY,
        client_id VARCHAR(100) REFERENCES OAuthClients(client_id),
        user_id INTEGER REFERENCES Users(id),
        redirect_uri TEXT,
        code_challenge TEXT,
        code_challenge_method VARCHAR(20), -- 'S256'
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 3. Insert the default client requested by the user
    // Client ID: milracle
    // Application Name: Example App
    // Author: User
    // Redirect URI: (will use a placeholder if not provided, or ask user)
    // For now, I'll just create the tables.

    return res.status(200).json({ message: 'OAuth tables created successfully!' });
  } catch (error) {
    console.error('Migration failed:', error);
    return res.status(500).json({ error: error.message });
  }
}
