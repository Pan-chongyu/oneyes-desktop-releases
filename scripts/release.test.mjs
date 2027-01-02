import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const programs = [...workflow.matchAll(/node --input-type=module(?: - [^\n]*)? <<'NODE'\r?\n([\s\S]*?)\r?\n          NODE/g)]
  .map(match => match[1].replace(/^          /gm, '').replace(/^import .*;\r?\n/gm, ''));
const recovery = programs.find(program => program.includes('const runId ='));
const inventory = programs.find(program => program.includes('const [inventory, ...files]'));
assert.ok(recovery && inventory, 'Recovery and publication validation must exist');

function validateRecovery(change = {}) {
  const platforms = ['windows-x86_64', 'linux-x86_64', 'darwin-x86_64', 'darwin-aarch64'];
  const run = { status: 'completed', event: 'workflow_dispatch', path: '.github/workflows/release.yml', ...change.run };
  const jobs = platforms.map((platform, index) => ({ id: index + 2, name: `Build ${platform}`, conclusion: 'success' }));
  jobs.push({ id: 1, name: 'Resolve private source release tag', conclusion: 'success' });
  if (change.missingBuild) jobs.pop();
  if (change.failedBuild) jobs[0].conclusion = 'failure';
  const artifacts = platforms.map(platform => ({ name: `release-${platform}`, expired: !!change.expired }));
  let output = '';
  const env = { GITHUB_REPOSITORY: 'owner/releases', ARTIFACTS_RUN_ID: change.id ?? '1234', SOURCE_TAG: 'v0.1.127', SOURCE_COMMIT: 'a'.repeat(40) };
  const gh = (_api, path) => path.endsWith('/logs') ? `Building v0.1.127 (${(change.commit ?? 'a').repeat(40)})`
    : path.includes('/jobs?') ? JSON.stringify({ jobs })
    : path.includes('/artifacts?') ? JSON.stringify({ artifacts }) : JSON.stringify(run);
  new Function('env', 'gh', 'appendFileSync', recovery.replaceAll('process.env.', 'env.').replace(/const gh = .*;\r?\n/, ''))(env, gh, (_path, value) => { output += value; });
  assert.equal(output, 'run_id=1234\n');
}

test('artifact recovery binds all successful platforms to the exact source commit', () => {
  validateRecovery();
  for (const invalid of [{ id: '../bad' }, { run: { status: 'in_progress' } }, { run: { path: 'untrusted.yml' } }, { failedBuild: true }, { missingBuild: true }, { expired: true }, { commit: 'b' }]) {
    assert.throws(() => validateRecovery(invalid));
  }
});

function validateInventory(files, assets, contents = { '/release/a.exe': Buffer.from('signed artifact') }) {
  new Function('argv', 'readFileSync', 'statSync', 'basename', 'createHash', inventory.replace('process.argv.slice(2)', 'argv'))(
    ['inventory.json', ...files],
    file => file === 'inventory.json' ? JSON.stringify({ assets }) : contents[file],
    file => ({ size: contents[file].length }), basename, createHash,
  );
}
test('only a complete publication with unique names and matching sizes/digests becomes public', () => {
  const bytes = Buffer.from('signed artifact');
  const asset = { name: 'a.exe', size: bytes.length, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
  validateInventory(['/release/a.exe'], [asset]);
  assert.throws(() => validateInventory(['/release/a.exe'], []));
  assert.throws(() => validateInventory(['/release/a.exe'], [{ ...asset, size: 1 }]));
  assert.throws(() => validateInventory(['/release/a.exe'], [{ ...asset, digest: 'sha256:bad' }]));
  assert.throws(() => validateInventory(['/release/a.exe', '/other/a.exe'], [asset, asset]));
});

const restore = programs.find(program => program.includes('const published = await response.json()'));
async function restorePublished(changes = {}) {
  const tag = 'v0.1.127', repo = 'owner/releases';
  const env = { RELEASE_REPO: repo, RELEASE_TAG: tag };
  const status = changes.status ?? 200;
  const info = {
    tag_name: tag, prerelease: false, draft: false,
    assets: [{ state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64) }], ...changes.info,
  };
  const url = changes.url ?? 'https://github.com/owner/releases/releases/download/v0.1.127/package.delta';
  const manifest = { version: '0.1.127', platforms: { test: { delta: { url } } }, ...changes.manifest };
  const exec = Object.getPrototypeOf(async function(){}).constructor;
  const steps = [];
  await new exec('env', 'fetch', 'readFileSync', 'appendFileSync', 'releasePlatforms', 'execFileSync',
    restore.replaceAll('process.env', 'env'))(env,
    async () => ({ ok: status === 200, status, json: async () => info }),
    () => JSON.stringify(manifest),
    (_file, value) => steps.push(value),
    [{ key: 'test', directory: 'platform' }],
    (bin, argv) => {
      assert.equal(bin, 'gh');
      assert.deepEqual(argv.slice(0, 6), ['release', 'download', tag, '--repo', repo, '--pattern']);
      assert.equal(argv[7], '--dir');
      steps.push(argv[8] + '/' + argv[6]);
    });
  return steps;
}

test('post-publication recovery reads the original manifests and exact delta, then verifies the full inventory', async () => {
  const metadata = ['release/latest.json', 'release/appcast-darwin-x86_64.xml', 'release/appcast-darwin-aarch64.xml'];
  assert.deepEqual(await restorePublished(), [...metadata, 'release/platform/package.delta', 'existing=true\n']);
  assert.deepEqual(await restorePublished({manifest: {platforms: {test: {}}}}), [...metadata, 'existing=true\n']);
  assert.deepEqual(await restorePublished({info: {draft: true}}), []);
  assert.deepEqual(await restorePublished({status: 404}), []);
  for (const invalid of [
    {status: 503}, {info: {prerelease: true}}, {info: {tag_name: 'v0.1.126'}},
    {info: {assets: [{state: 'uploaded'}]}}, {manifest: {version: '0.1.126'}},
    {url: 'https://invalid.example/package.delta'},
    {url: 'https://github.com/owner/releases/releases/download/v0.1.127/*.delta'},
    {url: 'https://github.com/owner/releases/releases/download/v0.1.127/../package.delta'},
  ]) await assert.rejects(restorePublished(invalid));
  assert.equal(workflow.match(/if: steps\.published\.outputs\.existing != 'true'/g)?.length, 3);
  assert.match(workflow, /if \[\[ "\$PUBLISHED_RECOVERY" == true && "\$draft" != false \]\]; then exit 1; fi/);
  assert.match(workflow, /if \[\[ "\$PUBLISHED_RECOVERY" != true \]\] && ! gh release view/);
  assert.match(workflow, /Validate updater manifest[\s\S]*?Publish assets[\s\S]*?if node scripts\/label-github-releases\.mjs; then exit 0; fi\s+done\s+exit 1/);
});

test('macOS native tests and Codex helpers share a test-only profile without debug symbols', () => {
  const steps = workflow.replaceAll('\r\n', '\n').split(/^      - name: /m);
  const native = steps.find(s => s.startsWith('Test macOS local credentials and encrypted session restart\n'));
  const codex = steps.find(s => s.startsWith('Verify official Codex desktop HTTP compatibility\n'));
  assert.equal(workflow.match(/CARGO_PROFILE_TEST_DEBUG/g)?.length, 2);
  for (const step of [native, codex]) {
    assert.match(step, /^          CARGO_PROFILE_TEST_DEBUG: "0"$/m);
    assert.doesNotMatch(step, /continue-on-error|CARGO_PROFILE_TEST_DEBUG_ASSERTIONS/);
  }
  assert.match(native, /^        run: cargo test --locked --manifest-path src-tauri\/Cargo\.toml --lib$/m);
  assert.match(codex, /^        if: matrix\.platform == 'darwin-aarch64' && hashFiles\('scripts\/test-codex-desktop-compat\.mjs'\) != ''$/m);
  assert.match(codex, /^        run: node scripts\/test-codex-desktop-compat\.mjs$/m);
});
