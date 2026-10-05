export async function up(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS ResourcePacks (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      version TEXT,
      author TEXT,
      license TEXT,
      other_information TEXT,
      create_time BIGINT,
      update_time BIGINT,
      file_url TEXT,
      uploader_id INTEGER REFERENCES Users(id) ON DELETE CASCADE,
      status VARCHAR(20) DEFAULT 'pending',
      download_count INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `;
}