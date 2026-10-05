import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    await sql`ALTER TABLE Charts ADD COLUMN IF NOT EXISTS published BOOLEAN DEFAULT FALSE`;
    return res.status(200).json({ message: 'Added published column to Charts' });
  } catch (error) {
    console.error('08-add-published-column error:', error);
    return res.status(500).json({ error: error.message });
  }
}
