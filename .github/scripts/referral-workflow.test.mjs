import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const workflow = name => readFileSync(new URL(`../workflows/${name}.yml`, import.meta.url), 'utf8')
const personalized = workflow('referral')
function matrix(source) {
  return [...source.matchAll(/- platform: ([\w-]+)\s+os: ([\w.-]+)\s+target: ([^\r\n]+)/g)]
    .map(([,platform,os,target]) => ({ platform, os, target }))
}

test('personalized builds use the same supported native runners as stable releases', () => {
  const expected = matrix(workflow('release'))
  assert.equal(expected.length, 4)
  assert.deepEqual(matrix(personalized), expected)
  assert.doesNotMatch(personalized, /os: macos-14\b/)
})

test('personalized build attempts are bound to both claim and report callbacks', () => {
  assert.match(personalized, /attempt:\s+description:/)
  assert.equal([...personalized.matchAll(/REFERRAL_ATTEMPT: \$\{\{ inputs.attempt \}\}/g)].length, 2)
  for (const value of ['', '0', '-1', '4', 'NaN', '2.1']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('referral-worker.mjs', import.meta.url))], {
      encoding: 'utf8', env: { ...process.env, REFERRAL_JOB: 'a248820b-e4e8-45cb-8876-570b65833f83', REFERRAL_BUILD_CALLBACK_KEY: 'test-key-with-no-production-permissions', REFERRAL_ATTEMPT: value },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Invalid build attempt/)
  }
})

test('personalized installers keep signed platform artifacts and stable OTA isolated', () => {
  assert.match(personalized, /npm run release:assets/)
  assert.match(personalized, /release-signing\.mjs summary/)
  assert.match(personalized, /test "\$\{#files\[@\]\}" -eq 17/)
  assert.match(personalized, /--prerelease --latest=false/)
  assert.match(personalized, /tag="referral-\$REFERRAL_JOB"/)
  assert.doesNotMatch(personalized, /build-update-manifest|build-sparkle-appcast|release create "\$RELEASE_TAG"/)
})

test('macOS only repeats the full packaged smoke test after initial focus loss', () => {
  const body = personalized.match(/python3 - "[^"\n]+\/macos\/OneYes\.app" <<'PY'\r?\n([\s\S]*?)\r?\n          PY/)[1]
    .replace(/^          /gm, '')
  const simulate = [
    'import json, subprocess, sys, time',
    'checks = json.loads(sys.argv[1])',
    'sys.argv = ["-", "signed.app"]',
    'time.sleep = lambda delay: None',
    'def launch(command, **options):',
    '    assert command == [sys.executable, "scripts/smoke-macos-sparkle.py", "signed.app"]',
    '    print("FULL_CHECK")',
    '    code, output = checks.pop(0)',
    '    return subprocess.CompletedProcess(command, code, output)',
    'subprocess.run = launch',
    body
  ].join('\n')
  const focus = 'ONEYES_DOCK_REOPEN_FAILED Main window did not settle: expected restored=true minimized=false; actual visible=true minimized=false focused=false'
  const startup = 'ONEYES_AUTOSTART_TRAY_READY\n'
  const failure = [1, startup + focus + '\nPackaged macOS app exited early: 1\n']
  const ok = [0, 'all checks passed']
  function run(checks, expected, count) {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-c', simulate, JSON.stringify(checks)], {encoding:'utf8',timeout:5000})
    assert.equal(result.status, expected, result.stderr)
    assert.equal(result.stdout.split('FULL_CHECK').length - 1, count)
  }
  run([ok], 0, 1)
  run([failure, ok], 0, 2)
  run([failure, failure, failure, ok], 1, 3)
  run([failure, [1, 'signature rejection missing'], ok], 1, 2)
  for (const output of [
    'ONEYES_SPARKLE_SMOKE_ERROR', 'timeout', failure[1].replace('visible=true','visible=false'),
    failure[1].replace('focused=false','focused=true'), 'ONEYES_DOCK_REOPEN_CASE hidden\n' + failure[1],
    'ONEYES_LOGIN_INTERACTIVE\n' + failure[1], failure[1] + 'Traceback (most recent call last):\n'
  ]) run([[1,output],ok], 1, 1)
})
