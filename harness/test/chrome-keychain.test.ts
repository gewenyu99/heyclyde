import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repoRoot } from '../src/config.ts'
import { chromeLaunches, repoChromeLaunches } from './chrome-launches.ts'

const invoke = (name: string, args: string) => `${name}(${args})`
const shell = (program: string, args: string) => `${program} ${args}`

test('every Chrome launch in the repo uses a mock keychain, so macOS never asks for a missing one', () => {
  const launches = repoChromeLaunches(repoRoot())
  assert.ok(launches.some((l) => l.file === 'harness/test/memory/ui-host.ts'), 'the scan reaches the harness launches')
  assert.ok(launches.some((l) => l.file === 'plugins/orca/tests/shots/shoot.sh'), 'the scan reaches the shell launches')
  assert.deepEqual(launches.filter((l) => !l.mocksKeychain).map((l) => `${l.file}:${l.line}`), [], 'add --use-mock-keychain to these Chrome launches')
})

test('the scan catches each way to launch Chrome, and passes it once the keychain is mocked', () => {
  const launches: [string, (flag: string) => string][] = [
    ['a.ts', (flag) => invoke('spawnSync', `CHROME!, ['--headless=new'${flag && `, '${flag}'`}]`)],
    ['a.ts', (flag) => `const FLAGS = ['--headless'${flag && `, '${flag}'`}]\n${invoke('spawn', 'browser, [...FLAGS, url]')}`],
    ['a.ts', (flag) => invoke('launch', `chromePath, [\n  '--dump-dom',\n  '${flag}',\n]`)],
    ['a.mjs', (flag) => invoke('chromium.launch', `{ args: ['${flag}'] }`)],
    ['a.mjs', (flag) => invoke('puppeteer.launch', `{ args: ['${flag}'] }`)],
    ['a.py', (flag) => invoke('subprocess.run', `[chrome, "--headless", "${flag}"]`)],
    ['a.sh', (flag) => shell('"$chrome"', `--headless ${flag} "$url"`)],
    ['a.sh', (flag) => shell('"$CHROME_BIN"', `--headless \\\n  ${flag} "$url"`)],
    ['a.yml', (flag) => `run: ${shell('google-chrome', `--headless ${flag}`)}`],
  ]
  for (const [file, source] of launches) {
    assert.deepEqual(chromeLaunches(file, source('')).map((l) => l.mocksKeychain), [false], source(''))
    assert.deepEqual(chromeLaunches(file, source('--use-mock-keychain')).map((l) => l.mocksKeychain), [true], source('--use-mock-keychain'))
  }
})

test('one mocked launch does not cover the one beside it', () => {
  const pair = [shell('"$chrome"', '--headless a'), shell('"$chrome"', '--headless --use-mock-keychain b')].join('; ')
  assert.deepEqual(chromeLaunches('a.sh', pair).map((l) => l.mocksKeychain), [false, true])
})

test('the scan leaves other programs and mentions of Chrome alone', () => {
  assert.deepEqual(chromeLaunches('a.ts', `const app = 'Google Chrome'\n${invoke('spawnSync', "'git', ['status']")}`), [])
  assert.deepEqual(chromeLaunches('a.sh', '# "$chrome" --headless\nexport CHROME_BIN="${CHROME_BIN:-$CHROME}"\n'), [])
})
