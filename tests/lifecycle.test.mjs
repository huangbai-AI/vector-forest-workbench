import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-lifecycle-test-'))
process.env.WORKBENCH_DATA = tempDir
process.env.WORKBENCH_REVIEW_CLEANUP_MS = '1000'
process.env.WORKBENCH_COVER_CLEANUP_MS = '1000'

const { cleanupExpiredReviewVideos, syncVideoCompletion } = await import('../review.mjs')
const { cleanupExpiredCoverHistory, finalizeCover, listCoverHistory } = await import('../cover.mjs')
const { writeJson } = await import('../storage.mjs')

test.after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('审片视频全部修改完成后 3 天自动清理文件，切回待修改则取消清理', async () => {
  const stageId = 'stage-1'
  const videoId = 'vid-1'
  const videoFile = join(tempDir, 'review-videos', stageId, `${videoId}.mp4`)
  await mkdir(join(tempDir, 'review-videos', stageId), { recursive: true })
  await writeFile(videoFile, Buffer.from('fake-mp4'))

  const data = {
    stages: [{
      id: stageId,
      kind: '粗剪',
      videos: [{ id: videoId, name: 'v1.mp4', extension: 'mp4', size: 8, createdAt: new Date().toISOString() }],
    }],
  }

  const t0 = Date.now()
  assert.equal(syncVideoCompletion(data.stages[0], videoId, true, t0), true)
  assert.ok(data.stages[0].videos[0].cleanupAt)

  // Re-opening cancels cleanup
  assert.equal(syncVideoCompletion(data.stages[0], videoId, false, t0 + 100), true)
  assert.equal(data.stages[0].videos[0].cleanupAt, undefined)

  // Completing again and advancing past expiry cleans up the file
  assert.equal(syncVideoCompletion(data.stages[0], videoId, true, t0 + 200), true)
  const { cleanedCount } = await cleanupExpiredReviewVideos(data, t0 + 2000)
  assert.equal(cleanedCount, 1)
  assert.equal(data.stages[0].videos.length, 0)
  assert.equal(data.stages[0].archivedVideos[0].reason, 'auto_cleanup_3d')
  await assert.rejects(() => stat(videoFile), { code: 'ENOENT' })
})

test('封面选定最终版后，同文档旧版本 2 天后自动清理，最终版永久保留', async () => {
  const imgDir = join(tempDir, 'cover-images')
  await mkdir(imgDir, { recursive: true })
  const finalId = '11111111-1111-4111-8111-111111111111.png'
  const draftId = '22222222-2222-4222-8222-222222222222.png'
  await writeFile(join(imgDir, finalId), Buffer.from('final'))
  await writeFile(join(imgDir, draftId), Buffer.from('draft'))

  const docKey = 'doc:https://demo.feishu.cn/wiki/ABC12345'
  await writeJson('cover-history.json', {
    items: [
      { id: 'c-final', docKey, imageUrl: `/api/workbench?coverImage=${finalId}`, isFinal: false, expiresAt: '' },
      { id: 'c-draft', docKey, imageUrl: `/api/workbench?coverImage=${draftId}`, isFinal: false, expiresAt: '' },
    ],
  })

  const afterSelect = await finalizeCover({ id: 'c-final', docKey })
  assert.equal(afterSelect.find(i => i.id === 'c-final').isFinal, true)
  assert.equal(afterSelect.find(i => i.id === 'c-final').expiresAt, '')
  assert.ok(afterSelect.find(i => i.id === 'c-draft').expiresAt)

  const { cleanedCount } = await cleanupExpiredCoverHistory(Date.now() + 5000)
  assert.equal(cleanedCount, 1)
  const remaining = await listCoverHistory(docKey)
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].id, 'c-final')
  await assert.doesNotReject(() => stat(join(imgDir, finalId)))
  await assert.rejects(() => stat(join(imgDir, draftId)), { code: 'ENOENT' })
})
