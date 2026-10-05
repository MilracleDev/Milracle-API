export async function up(sql) {
  await sql`
    ALTER TABLE Charts ADD COLUMN IF NOT EXISTS thumbnail_url TEXT;
  `;
}
