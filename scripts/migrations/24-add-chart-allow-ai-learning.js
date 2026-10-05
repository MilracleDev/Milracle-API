export async function up(sql) {
  await sql`
    ALTER TABLE Charts
    ADD COLUMN IF NOT EXISTS allow_ai_learning BOOLEAN NOT NULL DEFAULT FALSE
  `;
}