import fs from 'fs';
import path from 'path';
import { buildVerificationHtml } from '../api/_utils/email.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outDir = path.resolve(__dirname, '../tmp');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'verification-preview.html');
const html = buildVerificationHtml('123456');
fs.writeFileSync(outPath, html, 'utf8');
console.log('Wrote preview to:', outPath);
