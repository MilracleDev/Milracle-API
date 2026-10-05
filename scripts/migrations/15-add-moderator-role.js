export const name = '15-add-moderator-role'

export const up = async (sql) => {
  // Add a simple Roles table to track available roles; insert 'moderator' as a supported role.
  await sql`CREATE TABLE IF NOT EXISTS Roles (
    name VARCHAR(50) PRIMARY KEY,
    description TEXT
  )`;
  await sql`INSERT INTO Roles (name, description) VALUES ('moderator', 'Moderator role: can perform review/publish and most moderation tasks except changing user roles') ON CONFLICT DO NOTHING`;
}

export const down = async (sql) => {
  await sql`DELETE FROM Roles WHERE name = 'moderator'`;
  await sql`DROP TABLE IF EXISTS Roles`;
}
