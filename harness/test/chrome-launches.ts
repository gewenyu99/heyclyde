import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'

export type Launch = { file: string; line: number; mocksKeychain: boolean }

const MOCK_KEYCHAIN = /--use-mock-keychain(?![\w-])/
const CODE = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py'])
const SHELL = new Set(['', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.nix', '.json', '.toml'])

const PROCESS_CALL = /(?<![\w.])(?:(?:cp|child_process|Bun|Deno|subprocess|os)\.)?(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|Command|Popen|run|call|check_call|check_output|system)\(/g
const BROWSER_ARGS_CALL = /(?<![\w.])[\w.]+\(\s*[\w.]*chrom(?:e|ium)\w*!?\s*,\s*\[/gi
const DRIVER_LAUNCH = /\b(?:chromium|chrome|puppeteer)\.launch\w*\(/g
const NAMES_CHROME = /chrom(?:e(?!-devtools)|ium)|--(?:headless|dump-dom|user-data-dir|remote-debugging-p\w+)/i
const SHELL_LAUNCH = /(?:\$\{?\w*chrom\w*\}?|chromium(?:-browser)?|google-chrome(?:-stable)?|chrome-headless-shell|Google Chrome)["']?\s+(?=-|"?\$)/gi

function balanced(source: string, open: number): string {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const c = source[i]
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < source.length && source[i] !== c; i++) if (source[i] === '\\') i++
    } else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c) && --depth === 0) return source.slice(open, i + 1)
  }
  return source.slice(open).split('\n', 1)[0]
}

function withNamedLists(source: string, args: string): string {
  const names = new Set(args.match(/[A-Za-z_]\w*/g) ?? [])
  const lists = [...source.matchAll(/\b([A-Za-z_]\w*)(?:\s*:[^=\n]+)?\s*=\s*\[/g)].filter((m) => names.has(m[1]))
  return [args, ...lists.map((m) => balanced(source, m.index + m[0].length - 1))].join('\n')
}

function codeLaunches(source: string): Map<number, string> {
  const found = new Map<number, string>()
  for (const pattern of [PROCESS_CALL, BROWSER_ARGS_CALL, DRIVER_LAUNCH]) {
    for (const m of source.matchAll(pattern)) {
      const args = withNamedLists(source, balanced(source, source.indexOf('(', m.index)))
      if (pattern !== PROCESS_CALL || NAMES_CHROME.test(args)) found.set(m.index, args)
    }
  }
  return found
}

function shellLaunches(source: string): Map<number, string> {
  const commands = source.replace(/^[ \t]*#.*$/gm, (comment) => ' '.repeat(comment.length)).replace(/\\\n/g, '  ')
  const starts = [...commands.matchAll(SHELL_LAUNCH)].map((m) => m.index)
  return new Map(starts.map((start, i) => [start, commands.slice(start, starts[i + 1]).split('\n', 1)[0]]))
}

export function chromeLaunches(file: string, source: string): Launch[] {
  const extension = extname(basename(file))
  const found = CODE.has(extension) ? codeLaunches(source) : SHELL.has(extension) ? shellLaunches(source) : new Map<number, string>()
  return [...found].sort(([a], [b]) => a - b)
    .map(([index, command]) => ({ file, line: source.slice(0, index).split('\n').length, mocksKeychain: MOCK_KEYCHAIN.test(command) }))
}

export function repoChromeLaunches(root: string): Launch[] {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\0')
  return [...new Set(files)].filter((file) => file && statSync(join(root, file), { throwIfNoEntry: false })?.isFile() && (CODE.has(extname(file)) || SHELL.has(extname(file))))
    .flatMap((file) => chromeLaunches(file, readFileSync(join(root, file), 'utf8')))
}
