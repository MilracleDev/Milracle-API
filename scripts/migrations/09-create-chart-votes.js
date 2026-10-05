import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS ChartVotes (
        chart_id INTEGER REFERENCES Charts(id),
        voter_id INTEGER REFERENCES Users(id),
        vote VARCHAR(10) NOT NULL, -- 'approve' or 'reject'
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (chart_id, voter_id)
      );
    `;
    return res.status(200).json({ message: 'ChartVotes table created' });
  } catch (error) {
    console.error('09-create-chart-votes error:', error);
    return res.status(500).json({ error: error.message });
  }
}
