// /records contract additions for the Replays table:
//   props     — the client-written MilRecord::Properties JSON, stored verbatim
//               so GET /records can hand it back untouched.
//   file_hash — SHA-512 (hex) of the plaintext record file that file_url points
//               at, so clients can verify what they download.
//
// Both are additive and nullable: rows written before this migration keep
// NULL and are served through the /records fallback (props rebuilt from the
// typed columns, file_hash omitted).
export async function up(sql) {
  await sql`ALTER TABLE Replays ADD COLUMN IF NOT EXISTS props TEXT`;
  await sql`ALTER TABLE Replays ADD COLUMN IF NOT EXISTS file_hash TEXT`;
}
