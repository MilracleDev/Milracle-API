// Drop the obsolete UNIQUE(user_id, chart_hash) constraint on Replays.
// Replays now keep up to 4 records per (user_id, chart_hash); the old
// constraint was only valid when exactly one record was allowed.
export async function up(sql) {
  await sql`
    ALTER TABLE Replays
    DROP CONSTRAINT IF EXISTS Replays_user_id_chart_hash_key
  `;
}
