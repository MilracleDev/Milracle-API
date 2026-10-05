// Chart package overhaul (28):
//   meta_url         — standalone URL of the uploaded meta.json inside the package
//   extra_url        — standalone URL of the uploaded extra.json (may be null)
//   assets_manifest  — JSON string describing every uploaded asset under
//                      charts/{packageId}/... (path, key, url, size, contentType,
//                      optional referenced flag)
//   file_url         — dropped NOT NULL: new uploads no longer store the original
//                      zip (the package is unpacked object-by-object instead).
//
// All additive/nullable; existing rows keep NULL and fall back gracefully.
export async function up(sql) {
  await sql`ALTER TABLE Charts ADD COLUMN IF NOT EXISTS meta_url TEXT`;
  await sql`ALTER TABLE Charts ADD COLUMN IF NOT EXISTS extra_url TEXT`;
  await sql`ALTER TABLE Charts ADD COLUMN IF NOT EXISTS assets_manifest TEXT`;
  await sql`ALTER TABLE Charts ALTER COLUMN file_url DROP NOT NULL`;
}
