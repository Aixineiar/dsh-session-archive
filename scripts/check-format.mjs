/**
 * Zero-dependency repository hygiene gate.
 *
 * The project deliberately carries no ESLint / Prettier / TypeScript
 * toolchain. This script enforces the `.editorconfig` rules that matter for
 * review diffs (UTF-8 without BOM, LF endings, one final newline, no trailing
 * whitespace outside Markdown, spaces for indentation in code), checks JSON
 * and JavaScript/MJS syntax, and keeps `#!` executable bits self-consistent.
 *
 * It only reads files. Run it directly (`node scripts/check-format.mjs`) or
 * through `npm run check:format` / `npm run verify`.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.zip', '.gz', '.tgz',
])
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.part'])
const SYNTAX_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const TRAILING_WHITESPACE_EXEMPT = new Set(['.md'])

function git(root, args, options = {}) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
}

/** Existing, non-ignored paths: tracked files plus untracked files Git would consider. */
export function repositoryFiles(root = ROOT) {
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  return listed.split('\0').filter((rel) => rel && existsSync(join(root, rel))).sort()
}

/** Tracked path -> Git mode (e.g. `100644`, `100755`). Untracked files are absent. */
export function trackedModes(root = ROOT) {
  const modes = new Map()
  const listed = git(root, ['ls-files', '-s', '-z'])
  for (const entry of listed.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab === -1) continue
    const mode = entry.slice(0, 6)
    const path = entry.slice(tab + 1)
    modes.set(path, mode)
  }
  return modes
}

/**
 * Audit one text file. Returns human-readable messages without the path prefix.
 * `text` is the decoded UTF-8 content (no BOM expected).
 */
export function textFileIssues(rel, buffer) {
  const issues = []
  if (buffer.length === 0) return issues
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    issues.push('has a UTF-8 BOM; .editorconfig declares plain utf-8')
  }
  if (buffer.includes(0x0d)) {
    issues.push('contains CR bytes; line endings must be LF')
  }
  if (buffer[buffer.length - 1] !== 0x0a) {
    issues.push('does not end with a final LF')
  }
  const ext = extname(rel).toLowerCase()
  const lines = buffer.toString('utf8').split('\n')
  if (!TRAILING_WHITESPACE_EXEMPT.has(ext)) {
    for (let i = 0; i < lines.length; i += 1) {
      if (/[ \t]+$/.test(lines[i])) {
        issues.push(`trailing whitespace on line ${i + 1}`)
        break
      }
    }
  }
  if (CODE_EXTENSIONS.has(ext)) {
    for (let i = 0; i < lines.length; i += 1) {
      if (/^ *\t/.test(lines[i])) {
        issues.push(`tab indentation on line ${i + 1}; .editorconfig declares indent_style = space`)
        break
      }
    }
  }
  return issues
}

/** A `#!` line is only meaningful when the Git mode is executable. */
export function shebangIssue(rel, buffer, modes) {
  if (buffer.length < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21) return null
  const mode = modes.get(rel)
  if (mode === undefined) return null
  if (mode !== '100755') {
    return `starts with #! but Git mode is ${mode}; make it 100755 or remove the shebang (npm scripts call node explicitly)`
  }
  return null
}

/** Run every hygiene check. Returns `{ files, syntaxChecked, issues }`. */
export function audit(root = ROOT) {
  const files = repositoryFiles(root)
  const modes = trackedModes(root)
  const issues = []
  let syntaxChecked = 0
  for (const rel of files) {
    if (BINARY_EXTENSIONS.has(extname(rel).toLowerCase())) continue
    const buffer = readFileSync(join(root, rel))
    if (buffer.includes(0x00)) continue
    for (const message of textFileIssues(rel, buffer)) issues.push({ path: rel, message })
    const shebang = shebangIssue(rel, buffer, modes)
    if (shebang !== null) issues.push({ path: rel, message: shebang })
    const ext = extname(rel).toLowerCase()
    if (ext === '.json') {
      try {
        JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''))
      } catch (error) {
        issues.push({ path: rel, message: `invalid JSON: ${error.message}` })
      }
    }
    if (SYNTAX_EXTENSIONS.has(ext)) {
      syntaxChecked += 1
      try {
        execFileSync(process.execPath, ['--check', join(root, rel)], { cwd: root, stdio: 'pipe' })
      } catch (error) {
        const detail = String(error.stderr || error.stdout || error.message).trim().split(/\r?\n/).slice(0, 6).join(' | ')
        issues.push({ path: rel, message: `node --check failed: ${detail}` })
      }
    }
  }
  return { files, syntaxChecked, issues }
}

function main() {
  const root = ROOT
  const { files, syntaxChecked, issues } = audit(root)
  if (issues.length > 0) {
    console.error(`check-format: ${issues.length} issue(s) in ${files.length} files`)
    for (const issue of issues) {
      console.error(`${relative(root, join(root, issue.path)) || issue.path}: ${issue.message}`)
    }
    process.exitCode = 1
    return
  }
  console.log(`check-format: OK (${files.length} non-ignored files; ${syntaxChecked} JS/MJS files passed node --check)`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
