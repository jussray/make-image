import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const read = (path) => readFile(new URL('../' + path, import.meta.url), 'utf8');
const home = 'https://makeimage.jussco.company/';
test('canonical discovery lists only public MakeImage root; training remains denied', async () => {
  const [html, robots, sitemap, crawlers, llms, build] = await Promise.all(['web/index.html','web/robots.txt','web/sitemap.xml','web/crawlers.json','web/llms.txt','scripts/build.mjs'].map(read));
  assert.ok(html.includes('<link rel="canonical" href="' + home + '" />'));
  assert.ok(html.includes('<meta property="og:url" content="' + home + '" />'));
  assert.deepEqual([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(x=>x[1]), [home]);
  assert.ok(robots.includes('Sitemap: ' + home + 'sitemap.xml'));
  for (const bot of ['GPTBot','ClaudeBot','Google-Extended']) assert.ok(robots.includes('User-agent: ' + bot + '\nDisallow: /'));
  for (const group of robots.split(/\n\n+/).filter(x=>x.startsWith('User-agent: ') && x.includes('Allow: /$'))) assert.ok(group.includes('Allow: /sitemap.xml$'));
  const contract = JSON.parse(crawlers);
  assert.equal(contract.policy.model_training,'deny-by-default');
  assert.ok(contract.public_paths.includes('/sitemap.xml'));
  assert.ok(llms.includes(home));
  assert.ok(build.includes("'web/sitemap.xml'"));
});
