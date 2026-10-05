export async function up(sql) {
  // Remove thumbnail_url column (redundant with cover_url)
  await sql`ALTER TABLE Charts DROP COLUMN IF EXISTS thumbnail_url;`;

  // Add chart_url column for chart JSON source file URL
  await sql`ALTER TABLE Charts ADD COLUMN IF NOT EXISTS chart_url TEXT;`;
}