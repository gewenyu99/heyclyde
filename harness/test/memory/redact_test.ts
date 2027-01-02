/**
 * Finding 9: a prompt or a tool's output can carry a secret under any name, in a header or in a web address. Each form below
 * leaves with [redacted:<kind>] in its place, and ordinary code stays as it is, since a match also refuses an edit or upload.
 * Every value here is made up.
 */
import assert from 'node:assert/strict'
import { redact, redactText } from '../../../memory/supabase/functions/memory/core/redact.ts'

const V = 'Zq8vT2nLw4Rb7Xc1Pd9K'
const HEX = '9f3c1ab27de04586b1c9'
const B64 = 'wJ4lrXU8nFEMI/K7MDENGbPxR2fiCY9zQp+T3'
const basic = (s: string) => `Basic ${btoa(s)}`

/** [text, the part that must be gone] */
const SECRETS: [string, string][] = [
  // Names with a prefix, as .env files, shells and compose files write them.
  [`DB_PASSWORD=${V}`, V],
  [`export AWS_SECRET_ACCESS_KEY=${B64}`, B64],
  [`OPENAI_API_KEY=${V}`, V],
  [`STRIPE_WEBHOOK_SECRET="${V}"`, V],
  [`  POSTGRES_PASSWORD: ${V}`, V],
  [`DB_PASSWORD=hunter-22!`, 'hunter-22!'],
  [`SMTP_PASS=${V}`, V],
  [`DJANGO_SECRET_KEY='${V}'`, V],
  [`API_KEY_PROD=${V}`, V],
  [`GITHUB_TOKEN = "${HEX}"`, HEX],
  [`PGPASSWORD=${V} psql -h db`, V],
  [`spring.datasource.password=${V}`, V],
  // camelCase, in code, JSON and JSON inside a string.
  [`accessToken: "${V}"`, V],
  [`const refreshToken = '${HEX}'`, HEX],
  [`{"clientSecret":"${V}"}`, V],
  [`{\\"dbPassword\\": \\"${V}\\"}`, V],
  [`accessToken: ${V}`, V],
  [`'apiKey' => '${V}'`, V],
  [`adminPassword: "Tr0ub4dor&3"`, 'Tr0ub4dor&3'],
  // The names that were always covered, whatever the value.
  ['password: hunter2x', 'hunter2x'],
  ['password: $unny4day', '$unny4day'],
  ['the password: mary.poppins, as before', 'mary.poppins'],
  [`client_secret=${V}`, V],
  // Basic auth.
  [`Authorization: ${basic('admin:s3cr3t-pw')}`, btoa('admin:s3cr3t-pw')],
  [`{"authorization":"${basic('svc:passwort')}"}`, btoa('svc:passwort')],
  [`curl -u admin:${V} https://api.example.com`, V],
  [`curl -s --user "admin:s3cr3t-pw" https://api.example.com`, 's3cr3t-pw'],
  // Web addresses.
  [`https://${V}@example.com/repo`, V],
  [`https://example.com/hook?access_token=${V}&x=1`, V],
  [`https://example.com/f?sig=${V}`, V],
  [`redis://:s3cr3tpw@cache:6379`, 's3cr3tpw'],
  [`postgres://app:s3cr3tpw@db/app`, 's3cr3tpw'],
  // Git remotes.
  [`https://oauth2:${V}@gitlab.example.com/team/repo.git`, V],
  [`https://${HEX}:x-oauth-basic@github.com/team/repo.git`, HEX],
  [`https://${HEX}:@github.com/team/repo.git`, HEX],
  [`https://${HEX}@github.com/team/repo.git`, HEX],
]

Deno.test('secrets under any name, in a header or in a web address are redacted', () => {
  const kept = SECRETS.filter(([text, gone]) => redactText(text)[0].includes(gone)).map(([text]) => text)
  assert.deepEqual(kept, [])
  for (const [text] of SECRETS) assert.ok(redactText(text)[0].includes('[redacted:'), text)
})

// Lines as they stand in real code, configs, shells and notes.
const CODE = [
  'accessToken = getAccessToken()',
  'const accessToken = await getAccessToken();',
  'const accessToken = session.accessToken;',
  'this.accessToken = accessToken;',
  'accessToken: string;',
  'refreshToken?: string | null',
  'type Auth = { accessToken: string; refreshToken: string }',
  'interface Login { password: string; token: string }',
  'function login(user: string, password: string) {}',
  'const token = getToken();',
  'token: opts.token,',
  'password=$DB_PASSWORD',
  'const token = jwt.sign({ sub: user.id }, privateKey, { expiresIn: "1h" });',
  'password: process.env.DB_PASSWORD,',
  'apiKey: process.env.OPENAI_API_KEY,',
  'apiKey: Deno.env.get("OPENAI_API_KEY") ?? "",',
  'DB_PASSWORD = os.environ["DB_PASSWORD"]',
  'DB_PASSWORD=${DB_PASSWORD}',
  'DB_PASSWORD="$DB_PASSWORD"',
  'export PGPASSWORD=$(cat /run/secrets/db_password)',
  'POSTGRES_PASSWORD: ${{ secrets.POSTGRES_PASSWORD }}',
  'GITHUB_TOKEN: ${{ github.token }}',
  'OPENAI_API_KEY=your-api-key-here',
  'OPENAI_API_KEY=<your key>',
  'STRIPE_SECRET_KEY=sk_test_xxxxxxxxxxxx',
  'API_KEY_HEADER = "X-Api-Key"',
  'csrfToken: req.csrfToken(),',
  'nextPageToken: page.nextPageToken,',
  'nextPageToken = response["next_page_token"]',
  'accessToken: null,',
  'accessToken: undefined,',
  'maxTokens: 4096,',
  'max_tokens = 200000',
  'openai_tokens_month: 2000000',
  'inputTokens = usage.input_tokens',
  'tokenizer = AutoTokenizer.from_pretrained("bert-base-uncased")',
  'token_sha256: "abc"',
  'accessTokenExpiresAt = Date.now() + 3600_000',
  'grant_type: "refresh_token"',
  'const TOKEN_KEY = "access_token";',
  'localStorage.setItem("accessToken", accessToken)',
  'resetPassword: "/reset-password/:id",',
  'forgotPassword: "Forgot your password?",',
  'passwordField: "#password-input",',
  'confirmPassword: z.string().min(8),',
  'hashedPassword = await bcrypt.hash(password, 10)',
  'if (accessToken === storedToken) return;',
  'secretAccessKey: config.aws.secretAccessKey,',
  'credentials: { accessKeyId, secretAccessKey },',
  'secretName: "database-credentials"',
  'api_key: Optional[str] = None',
  'def connect(db_password=None, api_token=None):',
  'user.accessToken = decodeBase64(raw)',
  'token := r.Header.Get("X-Token")',
  'authToken := os.Getenv("AUTH_TOKEN")',
  'private String accessToken = Objects.requireNonNull(token);',
  'accessToken: oauth2Client.credentials.access_token,',
  'let refreshToken = tokens[1]',
  'const url = `https://${user}:${token}@github.com/${repo}.git`',
  'git clone git@github.com:team/repo.git',
  'ssh://git@github.com/team/repo.git',
  'https://build-agent@dev.azure.com/team/project/_git/repo',
  'postgresql://postgres@localhost:5432/app',
  'https://medium.com/@someone/a-post-about-tokens-1a2b3c4d5e6f',
  'https://www.npmjs.com/package/@scope/name',
  'https://example.com/search?key=name&sort=asc',
  'fetch(`/api/items?token=${token}`)',
  'Basic authentication needs a username and a password.',
  'Basic requirements: Node 22 and Postgres 17.',
  'headers: { Authorization: `Basic ${btoa(user + ":" + pass)}` }',
  'headers["Authorization"] = "Bearer " + accessToken',
  'curl -u "$USER:$PASS" https://api.example.com',
  'docker run -u 1000:1000 image',
  'const token = `device-${randomBytes(8).toString("hex")}`',
  'commit 9f3c1ab27de04586b1c99f3c1ab27de04586b1c9',
  'session 7b0e8a52-3f0d-4b8e-9d51-0c2a4f6e8b13',
  '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  'All the tests pass: 249 passed, 0 failed',
  'bypass = shouldBypass(request)',
  'Set DB_PASSWORD and AWS_SECRET_ACCESS_KEY in the dashboard.',
  'The access token expires after an hour, so refresh it.',
]

Deno.test('ordinary code, configs and prose stay as they are', () => {
  const hit = CODE.map((line) => [line, redactText(line)]).filter(([, [, kinds]]) => (kinds as string[]).length).map(([line, [out]]) => `${line}  ->  ${out}`)
  assert.deepEqual(hit, [])
})

Deno.test('a secret under its own key in a tool call is redacted, and the call\'s other fields stay', () => {
  const call = {
    session_id: '11111111-1111-4111-8111-111111111111', tool_name: 'deploy', git_remote: `https://oauth2:${V}@github.com/team/repo.git`,
    tool_input: { env: { DB_PASSWORD: V, NODE_ENV: 'production' }, accessToken: HEX, token: 'csrf', max_tokens: 4096, password: null, apiKey: ['a'] },
  }
  assert.deepEqual(redact(call), {
    ...call, git_remote: 'https://oauth2:[redacted:url-credentials]@github.com/team/repo.git',
    tool_input: { ...call.tool_input, env: { DB_PASSWORD: '[redacted:secret]', NODE_ENV: 'production' }, accessToken: '[redacted:secret]' },
  })
})

Deno.test('redacting twice changes nothing, so a restore keeps a backup\'s text', () => {
  for (const [text] of SECRETS) {
    const once = redactText(text)[0]
    assert.deepEqual(redactText(once), [once, []], text)
  }
})

Deno.test('a UUID is an id, whatever its digits look like', () => {
  // 16 digits and hyphens that pass the card check.
  const id = '41111111-1111-4111-8000-00000000abcd'
  assert.equal(redact({ id }).id, id)
})

Deno.test('random values are caught at the usual lengths, all but 3 in 100', () => {
  const alphabets = { hex: '0123456789abcdef', base62: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789' }
  // A fixed generator, so a run always sees the same values.
  let seed = 126
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  for (const [name, letters] of Object.entries(alphabets)) {
    for (const length of [20, 32, 40]) {
      let missed = 0
      for (let i = 0; i < 2000; i++) {
        const v = Array.from({ length }, () => letters[Math.floor(next() * letters.length)]).join('')
        if (redactText(`serviceToken: "${v}"`)[0].includes(v)) missed++
      }
      assert.ok(missed <= 60, `${name} ${length}: missed ${missed} of 2000`)
    }
  }
})

Deno.test('a long text is redacted in linear time', () => {
  for (const unit of ['token ', 'a-', 'accessToken', 'x', 'https://', 'Basic ', 'curl ', '?key=', 'password="', '    ']) {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length))
    const started = performance.now()
    redactText(text)
    const ms = performance.now() - started
    assert.ok(ms < 2000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`)
  }
})

// Made up, and joined here so no file holds anything shaped like a key.
const GOOGLE_KEYS = [
  'AIza' + 'k'.repeat(35),
  'AIza' + 'k'.repeat(34) + '-',
  'AIza' + 'k'.repeat(34) + '_',
  'AIza' + 'k'.repeat(32) + '---',
  'AQ.' + 'z'.repeat(48),
  'AQ.' + 'z'.repeat(47) + '-',
  'AQ.' + 'Ab8_z-'.repeat(8),
]

Deno.test('a Google key is redacted whole, bare or quoted, whatever character it ends in', () => {
  const missed: string[] = []
  for (const key of GOOGLE_KEYS) {
    const mark = '[redacted:google-key]'
    for (const [before, after] of [['', ''], ['The key ', ' is suspended.'], ["'", "'"], ['"', '"'], ['`', '`'], ['(', ').'], ['{"error":"', '"}'], ['at-', ''], ['', '\n'], ['', ', then']]) {
      const [out, kinds] = redactText(before + key + after)
      if (out !== before + mark + after || kinds.join() !== 'google-key') missed.push(`${before}${key}${after}  ->  ${out}`)
    }
    // Text joined on with a hyphen can't be told from the key, so it goes too.
    if (redactText(`${key}-prod`)[0] !== mark) missed.push(`${key}-prod`)
    // In a web address the rule for its parameters may name it first.
    if (!/^https:\/\/example\.com\/v1\?key=\[redacted:(?:url-token|google-key)\]&x=1$/.test(redactText(`https://example.com/v1?key=${key}&x=1`)[0])) missed.push(`?key=${key}`)
    // Around the 200 characters an alert quotes.
    for (const pad of [150, 165, 196, 199, 200, 201]) {
      const out = redactText(`${'w'.repeat(pad)} '${key}' is suspended.`)[0]
      if (out !== `${'w'.repeat(pad)} '${mark}' is suspended.`) missed.push(`${key} after ${pad} characters  ->  ${out}`)
    }
    assert.deepEqual(redactText(mark), [mark, []])
  }
  assert.deepEqual(missed, [])
})

Deno.test('text that only starts like a Google key stays as it is', () => {
  const plain = [
    'A key can start with "AQ." or with "AIza".', 'AQ.', 'AQ.123', 'AQ.short_id', 'See the FAQ.', `FAQ.${'z'.repeat(48)}`, 'AQ. ' + 'word '.repeat(20),
    `AQ.${'z'.repeat(29)}`, `AIza${'k'.repeat(34)}`, `xAIza${'k'.repeat(35)}`,
    '7b0e8a52-3f0d-4b8e-9d51-0c2a4f6e8b13', 'P1_MARK_a1b2c3d4e5f6', 'P2_MARK_f6e5d4c3b2a1', 'Rehearsal P1_MARK_a1b2c3d4e5f6, then P2_MARK_f6e5d4c3b2a1.',
  ]
  for (const text of plain) assert.deepEqual(redactText(text), [text, []])
})

Deno.test('a long text that nearly holds Google keys is redacted in linear time', () => {
  for (const unit of ['AIza', 'AIza ', 'AQ.', '-AQ.', '-AIza', `AQ.${'z'.repeat(29)} `, `AIza${'k'.repeat(34)} `, '-']) {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length))
    const started = performance.now()
    redactText(text)
    const ms = performance.now() - started
    assert.ok(ms < 2000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`)
  }
})

Deno.test('a Google key beside or inside another secret leaves neither behind', () => {
  const wrong: string[] = []
  const check = (text: string, want: string) => {
    const [out] = redactText(text)
    if (out !== want) wrong.push(`${text}  ->  ${out}`)
  }
  for (const key of GOOGLE_KEYS) {
    // The name goes with the key, since a hyphen joins them.
    check(`${key}-password=${V}`, '[redacted:google-key]=[redacted:secret]')
    check(`password=${key}+${V}`, 'password=[redacted:secret]')
    for (const head of [V, V.slice(0, 12)]) check(`Authorization: Bearer ${head}-${key}`, 'Authorization: Bearer [redacted:bearer-token]')
  }
  assert.deepEqual(wrong, [])
})

Deno.test('an AQ. key counts from 30 characters after the dot, and only after a dot', () => {
  const short = 'AQ.' + 'z'.repeat(29), long = 'AQ.' + 'z'.repeat(30), other = 'AQX' + 'z'.repeat(40)
  assert.deepEqual(redactText(short), [short, []])
  assert.deepEqual(redactText(long), ['[redacted:google-key]', ['google-key']])
  assert.deepEqual(redactText(other), [other, []])
})

Deno.test('the open-source audit reports every form of Google key', async () => {
  const dir = await Deno.makeTempDir()
  const audit = async () => {
    const script = new URL('../../../scripts/audit-oss.mjs', import.meta.url).pathname
    const { code, stderr } = await new Deno.Command(Deno.execPath(), { args: ['run', '--no-config', '--allow-all', script, dir] }).output()
    return { code, said: new TextDecoder().decode(stderr) }
  }
  try {
    await Deno.writeTextFile(`${dir}/plain.txt`, `A key can start with "AQ.".\nAQ.${'z'.repeat(29)}\nAQX${'z'.repeat(40)}\n`)
    const clean = await audit()
    assert.equal(clean.code, 0, clean.said)
    for (const [i, key] of GOOGLE_KEYS.entries()) await Deno.writeTextFile(`${dir}/key-${i}.txt`, `key: "${key}"\n`)
    const { code, said } = await audit()
    assert.equal(code, 1, said)
    const reported = [...said.matchAll(/\[secret-leak\] key-(\d+)\.txt:1 - Matched google-key/g)].map((m) => Number(m[1]))
    assert.deepEqual(reported, GOOGLE_KEYS.map((_, i) => i), said)
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test('a bot token never reaches storage', () => {
  const token = `clyde_bot_${'aB3-_'.repeat(8)}xyz`
  assert.deepEqual(redactText(`the answer was {"token":"${token}"} for the bot`)[0].includes(token), false)
  assert.equal(redactText(`use ${token} now`)[0], 'use [redacted:clyde-token] now')
})
