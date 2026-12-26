import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const readBytes = (path) => readFile(new URL(path, import.meta.url));

test('the package declares a DSH bundle and its runtime files', async () => {
  const manifest = JSON.parse(await read('../package.json'));
  assert.equal(manifest.name, 'dsh-remote-device-hub');
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.main, 'index.js');
  assert.equal(manifest.engines.dsh, '>=0.2.0');
  assert.ok(manifest.dependencies['@modelcontextprotocol/sdk']);
  assert.equal(manifest.dependencies['mcp-remote'], undefined);
  assert.ok(manifest.dependencies['@deepseek-ai/schemastery']);
  assert.equal(manifest.exports['./client'], './client.js');
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));
  for (const path of [
    'index.js',
    'permissions.js',
    'parallel-reads.js',
    'client.js',
    'bin/launcher.mjs',
    'bin/oauth-fetch.mjs',
    'bin/config.mjs',
    'cordis.patch.yml',
    'locale/en.json',
    'locale/zh.json',
    'skills/rdh/SKILL.md',
    'README.md',
    'README.zh.md',
    'LICENSE',
  ]) {
    await stat(new URL(`../${path}`, import.meta.url));
  }
});

test('the patch mounts the MCP bridge and the Host half', async () => {
  const patch = await read('../cordis.patch.yml');
  assert.match(patch, /@deepseek-ai\/dsh-mcp-client/u);
  assert.match(patch, /serverName: remote-device-hub/u);
  assert.match(patch, /node_modules\/dsh-remote-device-hub\/bin\/launcher\.mjs/u);
  assert.match(patch, /ELECTRON_RUN_AS_NODE: '1'/u);
  assert.match(patch, /name: dsh-remote-device-hub/u);
  assert.match(patch, /confirmMutations: true/u);
});

test('locale resources carry display metadata', async () => {
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(await read(`../locale/${locale}.json`));
    assert.equal(data.meta.title, 'Remote Device Hub');
    assert.ok(data.meta.description.length > 20);
  }
});

test('the manifest and package export reference the bundled SVG icon', async () => {
  const manifest = JSON.parse(await read('../package.json'));
  assert.equal(manifest.icon, './assets/icon.svg');
  assert.equal(manifest.exports['./icon'], manifest.icon);
  assert.ok(manifest.files.includes('assets/*.svg'));
  const icon = await readBytes('../assets/icon.svg');
  assert.match(icon.toString('utf8'), /<svg\b[^>]*viewBox="0 0 256 256"/u);
  assert.ok(icon.byteLength < 10_000);
});

test('the bundled skill has valid frontmatter', async () => {
  const body = await read('../skills/rdh/SKILL.md');
  const match = /^---\n([\s\S]*?)\n---/u.exec(body);
  assert.ok(match, 'frontmatter is present');
  assert.match(match[1], /^name: rdh$/mu);
  assert.match(match[1], /^description: .{40,}$/mu);
  // The Harness lists the skill by the description registered in index.js.
  // It must be the one in SKILL.md, or the model selects on different text.
  const description = /^description: (.+)$/mu.exec(match[1])[1];
  assert.ok((await read('../index.js')).includes(description), 'registered description differs');
  const references = ['browser', 'devices', 'files', 'local-mcp', 'processes', 'recovery'];
  for (const reference of references) {
    await stat(new URL(`../skills/rdh/references/${reference}.md`, import.meta.url));
  }
});

test('the distribution runs precompiled ESM without install-time compilation', async () => {
  const manifest = JSON.parse(await read('../package.json'));
  assert.equal(manifest.private, undefined);
  assert.equal(typeof manifest.scripts.build, 'string');
  assert.equal(manifest.scripts.prepare, undefined);
  assert.equal(manifest.scripts.install, undefined);
  assert.equal(manifest.scripts.postinstall, undefined);
  assert.equal(manifest.dependencies.typescript, undefined);
  assert.equal(manifest.dependencies['@types/node'], undefined);
  assert.equal(
    manifest.files.some((path) => /^(?:src|node_modules|tsconfig)/u.test(path)),
    false,
  );
  assert.equal(typeof (await import('../index.js')).apply, 'function');
  assert.ok(manifest.devDependencies['@deepseek-ai/dsh-plugin-market-index']);
  assert.ok(root.endsWith('/'));
});
