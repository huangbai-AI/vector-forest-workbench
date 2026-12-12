import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

function cliEnv() {
  const home = process.env.HOME || ''
  const extra = [
    home && join(home, '.local', 'bin'),
    home && join(home, '.libtv'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean)
  return {
    ...process.env,
    PATH: [...extra, process.env.PATH || ''].filter(Boolean).join(':'),
  }
}

function resolveBin(name) {
  const home = process.env.HOME || ''
  if (name === 'codex') return process.env.CODEX_BIN?.trim() || (home ? join(home, '.local', 'bin', 'codex') : 'codex')
  if (name === 'agy' || name === 'gemini') return process.env.AGY_BIN?.trim() || (home ? join(home, '.local', 'bin', 'agy') : 'agy')
  return name
}

function spawnWithStdin(bin, args, input, { timeout = 120000, cwd = tmpdir() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill('SIGTERM')
      reject(new Error(`${bin} 执行超时`))
    }, timeout)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', err => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || stdout.trim().slice(-200) || `CLI 退出码 ${code}`))
    })
    child.stdin.end(input)
  })
}

export async function checkLocalCli(kind) {
  const bin = (kind === 'antigravity-cli' || kind === 'gemini-cli') ? resolveBin('agy') : resolveBin('codex')
  try {
    const { stdout } = await runFile(bin, ['--version'], { encoding: 'utf8', timeout: 8000, env: cliEnv() })
    return { installed: true, version: stdout.trim() || 'installed', bin }
  } catch {
    return { installed: false, version: '', bin }
  }
}

export async function runCodexCli({ system = '', prompt, model = '', timeout = 120000 }) {
  const bin = resolveBin('codex')
  const workDir = await mkdtemp(join(tmpdir(), 'workbench-codex-'))
  const outFile = join(workDir, 'reply.txt')
  try {
    const fullPrompt = system ? `${system}\n\n---\n\n${prompt}` : prompt
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-s', 'read-only',
      '-c', 'approval_policy="never"',
      ...(model && model !== 'default' ? ['-m', model] : []),
      '-o', outFile,
      '-',
    ]
    await spawnWithStdin(bin, args, fullPrompt, { timeout, cwd: workDir })
    const text = (await readFile(outFile, 'utf8').catch(() => '')).trim()
    if (!text) throw new Error('Codex CLI 未返回正文')
    return text
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function runAntigravityCli({ system = '', prompt, model = '', timeout = 120000 }) {
  const bin = resolveBin('agy')
  const fullPrompt = system ? `${system}\n\n---\n\n${prompt}` : prompt
  const args = [
    '-p', fullPrompt,
    '--output-format', 'text',
    '--mode', 'plan',
    '--disable-slash-commands',
    ...(model && model !== 'default' ? ['--model', model] : []),
  ]
  const { stdout } = await spawnWithStdin(bin, args, '', { timeout })
  const text = stdout.trim()
  if (!text) throw new Error('Antigravity CLI 未返回正文')
  return text
}

export const runGeminiCli = runAntigravityCli
