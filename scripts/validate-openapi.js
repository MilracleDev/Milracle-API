import fs from 'fs';
import path from 'path';

const file = path.resolve(process.cwd(), 'api-documentation.json');

try {
  const raw = fs.readFileSync(file, 'utf-8');
  const data = JSON.parse(raw);

  if (!data.openapi || !data.paths || !data.components) {
    console.error('Not a valid OpenAPI doc — missing expected top-level keys (openapi, paths, components).');
    process.exit(2);
  }

  console.log(`api-documentation.json parsed successfully (openapi ${data.openapi}, ${Object.keys(data.paths).length} paths).`);

  // Mandatory semantic validation. swagger-parser is now a devDependency, so a
  // missing install / failed validation MUST fail the build (non-zero exit) —
  // never silently pass on a bare JSON.parse again.
  let SwaggerParser;
  try {
    ({ default: SwaggerParser } = await import('@apidevtools/swagger-parser'));
  } catch (e) {
    console.error(
      'Failed to load @apidevtools/swagger-parser. Run `pnpm install` (it is a devDependency).\n',
      e && e.message ? e.message : e,
    );
    process.exit(3);
  }

  try {
    await SwaggerParser.validate(file);
    console.log('swagger-parser: OK — OpenAPI document is semantically valid.');
  } catch (e) {
    console.error('swagger-parser: FAILED — OpenAPI semantic validation error:');
    console.error(e && e.message ? e.message : e);
    if (e && Array.isArray(e.details) && e.details.length > 0) {
      console.error(`\n  ${e.details.length} validation detail(s):`);
      for (const d of e.details) {
        console.error(`   - [${d.path ? d.path.join('/') : '?'}] ${d.message}`);
      }
    }
    process.exit(1);
  }

  process.exit(0);
} catch (e) {
  console.error('Failed to parse api-documentation.json:', e.message);
  process.exit(1);
}
