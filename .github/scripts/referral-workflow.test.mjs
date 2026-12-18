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
    'import json, os, subprocess, sys, time',
    'os.environ["RUNNER_TEMP"] = "/tmp"',
    'class Observer:',
    '    def __init__(self, args):',
    '        assert os.path.basename(args[0]) == "first-window"',
    '        assert args[1] == os.path.realpath("signed.app")',
    '        print("OBSERVER_START")',
    '    def poll(self): return None',
    '    def terminate(self): print("OBSERVER_STOP")',
    '    def wait(self, timeout): return 0',
    'subprocess.Popen = Observer',
    'checks = json.loads(sys.argv[1])',
    'sys.argv = ["-", "signed.app"]',
    'time.sleep = lambda delay: None',
    'def launch(command, **options):',
    '    if command[:2] == ["/usr/bin/xcrun", "swiftc"]:',
    '        assert options["check"] is True',
    '        print("COMPILE_HELPER")',
    '        return subprocess.CompletedProcess(command, 0)',
    '    assert command == [sys.executable, "scripts/smoke-macos-sparkle.py", "signed.app"]',
    '    path = options["env"]["CFFIXED_USER_HOME"]',
    '    assert os.path.isdir(path) and path not in seen and not any(map(os.path.exists, seen))',
    '    seen.add(path)',
    '    print("FULL_CHECK")',
    '    code, output = checks.pop(0)',
    '    return subprocess.CompletedProcess(command, code, output)',
    'seen = set()',
    'os.environ["RUNNER_TEMP"] = __import__("tempfile").gettempdir()',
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
    assert.equal(result.stdout.split('COMPILE_HELPER').length - 1, 1)
    assert.equal(result.stdout.split('OBSERVER_START').length - 1, count)
    assert.equal(result.stdout.split('OBSERVER_STOP').length - 1, count)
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

test('only the exact running bundle with an onscreen main window gets a single activation', () => {
  const helper = personalized.match(/<<'SWIFT'\r?\n([\s\S]*?)\r?\n          SWIFT/)[1]
  assert.match(helper, /bundleURL\?\.resolvingSymlinksInPath\(\).path == bundle/)
  assert.match(helper, /pid.int32Value == app.processIdentifier/)
  assert.match(helper, /optionOnScreenOnly/)
  assert.match(helper, /if visible && !app.isTerminated/)
  assert.match(helper, /request.arguments = \["-a", bundle\]/)
  assert.equal(helper.split('try request.run()').length, 2)
  assert.match(helper, /exit\(request.terminationStatus\)/)
})

test('native preflight extracts only the actual packaged smoke step with valid heredoc boundaries', () => {
  const driver = workflow('referral-focus-test').split('Run the complete referral startup step on a real release')[1]
  const extractor = driver.match(/python3 - <<'PY'\r?\n([\s\S]*?)\r?\n          PY/)[1].replace(/^          /gm, '')
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-c', 'import sys\nfrom pathlib import Path\nPath.read_text = lambda self: sys.stdin.read()\nPath.write_text = lambda self, text: print(text, end="")\n' + extractor],
    { encoding:'utf8', input:personalized, timeout:5000 })
  assert.equal(result.status, 0, result.stderr)
  const content = result.stdout.replace(/\r/g, '')
  assert.match(content, /^python3 - "bundle\/macos\/OneYes\.app" <<'PY'$/m)
  assert.match(content, /\nSWIFT\n/)
  assert.ok(content.endsWith('\nPY\n'))
  assert.doesNotMatch(content, /(^\s*- name:|^ +(?:SWIFT|PY)$)/m)
})
