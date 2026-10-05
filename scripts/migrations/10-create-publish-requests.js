import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS PublishRequests (
        id SERIAL PRIMARY KEY,
        chart_id INTEGER REFERENCES Charts(id),
        requested_by INTEGER REFERENCES Users(id),
        requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        processed BOOLEAN DEFAULT FALSE,
        processed_by INTEGER NULL REFERENCES Users(id),
        processed_at TIMESTAMP NULL,
        approved BOOLEAN NULL
      );
    `;
    return res.status(200).json({ message: 'PublishRequests table created' });
  } catch (error) {
    console.error('10-create-publish-requests error:', error);
    return res.status(500).json({ error: error.message });
  }
}
