import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    // 1. Add role to Users
    await sql`
      ALTER TABLE Users
      ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'user';
    `;

    // 2. Add status to Charts
    await sql`
      ALTER TABLE Charts
      ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'pending';
    `;

    // 3. Add status to Users (if missing): active, suspended, banned
    await sql`
      ALTER TABLE Users
      ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'active';
    `;

    // 4. Update existing charts to approved (optional, for dev convenience)
    await sql`
      UPDATE Charts SET status = 'approved' WHERE status IS NULL;
    `;

    return res.status(200).json({ message: 'Migration successful' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
}
