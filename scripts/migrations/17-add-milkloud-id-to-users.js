export async function up(sql) {
  // 1. Add milkloud_id column to Users table
  await sql`
    ALTER TABLE Users ADD COLUMN IF NOT EXISTS milkloud_id VARCHAR(255) UNIQUE;
  `;
}
