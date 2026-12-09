// Build, package and install into VS Code (Insiders when its `code-insiders` CLI is on the PATH;
// set CODE_CLI to choose).
// VS Code caches contributions per version, so each vsix gets a fresh one,
// stamped into package.json only while vsce runs.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(root)
execFileSync('node', ['esbuild.mjs'], { stdio: 'inherit' })

const pkgPath = join(root, 'package.json')
const original = readFileSync(pkgPath)
const pkg = JSON.parse(original)
const [major, minor] = pkg.version.split('.')
const version = `${major}.${minor}.${Math.floor(Date.now() / 1000)}`
const restore = () => writeFileSync(pkgPath, original)
process.on('exit', restore)
process.on('SIGINT', () => process.exit(130))

const vsix = join(root, 'dist', 'clairvoyant.vsix')
try {
  writeFileSync(pkgPath, JSON.stringify({ ...pkg, version }, null, 2) + '\n')
  execFileSync('npx', ['--no-install', 'vsce', 'package', '--no-dependencies', '-o', vsix], { stdio: ['ignore', 'ignore', 'inherit'] })
} finally {
  restore()
}
const onPath = (cli) => {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cli], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const cli = process.env.CODE_CLI || (onPath('code-insiders') ? 'code-insiders' : 'code')
execFileSync(cli, ['--install-extension', vsix, '--force'], { stdio: ['ignore', 'ignore', 'inherit'] })
console.log(`installed clairvoyant ${version}: run "Developer: Reload Window" in open windows`)
