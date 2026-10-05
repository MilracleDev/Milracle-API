export const name = '12-normalize-creations-type'

export const up = async (sql) => {
  // Normalize existing 'type' values into the new category set
  await sql`
    UPDATE Creations
    SET type = CASE
      WHEN type IS NULL OR trim(type) = '' THEN 'other'
      WHEN lower(type) IN ('art','artwork','illustration','image','pic','painting','art') THEN 'illustration'
      WHEN lower(type) IN ('character') THEN 'character'
      WHEN lower(type) IN ('story','stories','fanfic','fanfiction','script','novel') THEN 'script'
      ELSE 'other'
    END
  `

  // Set default for future rows to 'illustration'
  await sql`ALTER TABLE Creations ALTER COLUMN type SET DEFAULT 'illustration'`
}

export const down = async (sql) => {
  // Revert default to previous value 'character' (note: this does not revert changed row data)
  await sql`ALTER TABLE Creations ALTER COLUMN type SET DEFAULT 'character'`
}
