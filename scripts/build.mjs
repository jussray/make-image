import { cp, mkdir, rm, stat, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const root = process.cwd();
const inputs = ['web/index.html', 'web/app.js', 'web/styles.css', 'web/proof.js', 'web/offline.js', 'web/sw.js', 'web/robots.txt', 'web/sitemap.xml', 'web/llms.txt', 'web/crawlers.json'];
for (const entry of inputs) {
  const info = await stat(path.join(root, entry));
  if (!info.isFile() || info.size === 0) {
    throw new Error('Missing site source: ' + entry);
  }
}
const output = path.join(root, 'dist');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp(path.join(root, 'web'), output, { recursive: true });
// Bind the offline shell to the actual immutable files of this build. Only
// these five anonymous static responses can enter the application cache.
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const offlineAssets = [
  ['','index.html','text/html'], ['app.js','app.js','javascript'],
  ['proof.js','proof.js','javascript'], ['offline.js','offline.js','javascript'],
  ['styles.css','styles.css','text/css'],
];
const contract = await Promise.all(offlineAssets.map(async ([url, file, type]) => ({
  url, type, sha256: sha256(await readFile(path.join(output, file))),
})));
const template = await readFile(path.join(output, 'sw.js'), 'utf8');
const marker = '"__MAKEIMAGE_OFFLINE_BUILD__"';
if (template.split(marker).length !== 2) throw new Error('Offline build marker missing or ambiguous');
const id = sha256(JSON.stringify({contract, template}));
await writeFile(path.join(output, 'sw.js'), template.replace(marker, JSON.stringify({id, contract})), 'utf8');
console.log('MakeImage static studio ready: dist/');
