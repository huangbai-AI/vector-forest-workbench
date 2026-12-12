import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'

const runFile = promisify(execFile)
const canvasName = '工作台封面生成'
let cachedProjectUuid = ''

function libtvEnv() {
  const home = process.env.HOME || ''
  const extra = [home && join(home, '.libtv'), home && join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean)
  return { ...process.env, PATH: [...extra, process.env.PATH || ''].filter(Boolean).join(':') }
}

function libtvBin() {
  return process.env.LIBTV_BIN?.trim() || (process.env.HOME ? join(process.env.HOME, '.libtv', 'libtv') : 'libtv')
}

async function execLibtv(args, { timeout = 300000 } = {}) {
  const { stdout } = await runFile(libtvBin(), args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: libtvEnv(),
  })
  return stdout.trim()
}

async function execLibtvJson(args, opts) {
  const raw = await execLibtv(args, opts)
  const line = raw.split('\n').map(s => s.trim()).filter(Boolean).pop() || '{}'
  return JSON.parse(line)
}

export async function getLibtvStatus() {
  try {
    const info = await execLibtvJson(['account', 'info'], { timeout: 10000 })
    const name = info?.nickname || info?.userName || info?.accountName || info?.data?.nickname || '已登录'
    return { installed: true, loggedIn: true, account: name }
  } catch (error) {
    if (error.code === 'ENOENT') return { installed: false, loggedIn: false, error: '未安装 libtv CLI' }
    const msg = String(error.stderr || error.stdout || error.message || '')
    const notLoggedIn = /401|未登录|login/i.test(msg)
    return { installed: true, loggedIn: false, error: notLoggedIn ? 'LibTV 未登录，请先在终端运行 libtv login web --open' : msg.slice(0, 160) }
  }
}

async function ensureCoverCanvas() {
  const configured = process.env.LIBTV_COVER_PROJECT_UUID?.trim()
  if (configured) return configured
  if (cachedProjectUuid) return cachedProjectUuid
  const list = await execLibtvJson(['project', 'list', '--name', canvasName, '-p', '1', '-s', '10'], { timeout: 20000 })
  const items = Array.isArray(list) ? list : (list.list || list.items || list.projects || list.data || [])
  const existing = items.find(item => item?.uuid || item?.projectUuid)
  if (existing) {
    cachedProjectUuid = existing.uuid || existing.projectUuid
    return cachedProjectUuid
  }
  const created = await execLibtvJson(['project', 'create', canvasName, '-d', '向量森林项目工作台自动封面生成'], { timeout: 20000 })
  cachedProjectUuid = created?.uuid || created?.projectUuid || created?.data?.uuid || ''
  if (!cachedProjectUuid) throw new Error('LibTV 未返回画布 UUID')
  return cachedProjectUuid
}

async function downloadNodeImage(projectUuid, nodeId, outDir) {
  for (const watermark of ['false', 'true']) {
    try {
      const stdout = await execLibtv(['download', '-p', projectUuid, '-n', nodeId, '--watermark', watermark, '-o', outDir], { timeout: 60000 })
      const filePath = stdout.split('\n').map(s => s.trim()).find(Boolean)
      if (filePath) return filePath
    } catch (error) {
      const msg = String(error.stderr || error.stdout || error.message || '')
      if (watermark === 'false' && /水印|watermark|非会员|true/i.test(msg)) continue
      throw error
    }
  }
  return ''
}

export async function renderCoverWithLibtv(prompt, face, { ratio = '3:4', refLabel = '人物参考' } = {}) {
  const status = await getLibtvStatus()
  if (!status.loggedIn) return { imageDataUrl: '', canvasUrl: '', skipped: true, reason: status.error }

  const workDir = await mkdtemp(join(tmpdir(), 'workbench-libtv-'))
  try {
    const projectUuid = await ensureCoverCanvas()
    const tag = randomUUID().slice(0, 8)
    const model = process.env.LIBTV_IMAGE_MODEL?.trim() || 'Lib Image 2.6 Pro'
    let faceNodeName = ''

    if (face?.bytes?.length) {
      const ext = face.type === 'image/png' ? 'png' : face.type === 'image/webp' ? 'webp' : 'jpg'
      const facePath = join(workDir, `face.${ext}`)
      await writeFile(facePath, face.bytes)
      faceNodeName = `${refLabel}-${tag}`
      await execLibtvJson(['upload', faceNodeName, '-p', projectUuid, '-t', 'image', '-f', facePath], { timeout: 60000 })
    }

    const coverNodeName = `封面-${ratio.replace(':', 'x')}-${tag}`
    const finalPrompt = faceNodeName
      ? `参考 {{Node "${faceNodeName}"}} 的主体与视觉特征。\n${prompt}`
      : prompt

    const args = [
      'node', 'create', coverNodeName,
      '-p', projectUuid,
      '-t', 'image',
      '--prompt', finalPrompt,
      '--set', `model=${model}`,
      '--set', `ratio=${ratio}`,
      '--set', 'quality=high',
      '--set', 'resolution=2K',
      ...(faceNodeName ? ['--left', faceNodeName] : []),
      '--run',
    ]
    const created = await execLibtvJson(args, { timeout: 300000 })
    const nodeRef = created?.nodeKey || created?.id || coverNodeName
    const downloadedPath = await downloadNodeImage(projectUuid, nodeRef, workDir)
    if (!downloadedPath) return { imageDataUrl: '', canvasUrl: `https://www.liblib.tv/canvas?projectId=${projectUuid}` }

    const bytes = await readFile(downloadedPath)
    const ext = extname(downloadedPath).toLowerCase()
    const mediaType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    return {
      imageDataUrl: `data:${mediaType};base64,${bytes.toString('base64')}`,
      canvasUrl: `https://www.liblib.tv/canvas?projectId=${projectUuid}`,
      engine: `LibTV CLI (${model})`,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}
