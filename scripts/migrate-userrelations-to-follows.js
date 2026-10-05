import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    // Copy unique relations from UserRelations -> Follows if missing
    await sql`
      INSERT INTO Follows (follower_id, following_id, created_at)
      SELECT ur.follower_id, ur.following_id, ur.created_at
      FROM UserRelations ur
      LEFT JOIN Follows f ON f.follower_id = ur.follower_id AND f.following_id = ur.following_id
      WHERE f.follower_id IS NULL
    `;

    // Optionally drop the old table if ?drop=1 is given (use with caution)
    const url = req?.url || '';
    if (url && url.includes('drop=1')) {
      await sql`DROP TABLE IF EXISTS UserRelations`;
      return res.status(200).json({ message: 'Migration applied and UserRelations dropped' });
    }

    return res.status(200).json({ message: 'Migration applied (no drop). To drop the old table, call with ?drop=1 after confirming backup.' });
  } catch (error) {
    console.error('migrate-userrelations-to-follows error:', error);
    return res.status(500).json({ error: error.message });
  }
}
