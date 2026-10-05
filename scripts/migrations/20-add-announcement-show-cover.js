export async function up(sql) {
  await sql`
    ALTER TABLE Announcements
    ADD COLUMN IF NOT EXISTS show_cover BOOLEAN DEFAULT FALSE;
  `;
}
