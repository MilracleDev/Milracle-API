export const name = '13-drop-default-creations-type'

export const up = async (sql) => {
  await sql`ALTER TABLE Creations ALTER COLUMN type DROP DEFAULT`
}

export const down = async (sql) => {
  await sql`ALTER TABLE Creations ALTER COLUMN type SET DEFAULT 'illustration'`
}
