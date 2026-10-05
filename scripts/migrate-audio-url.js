import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    // Add audio_url to Charts
    await sql`
      ALTER TABLE Charts
      ADD COLUMN IF NOT EXISTS audio_url TEXT;
    `;

    return res.status(200).json({ message: 'Migration successful' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
}
