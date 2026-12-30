import assert from 'node:assert/strict'

export async function selfReview(post, stageId, videoId, auth) {
  for (const round of [1, 2]) {
    const res = await post('review.self', { stageId, videoId, round, note: round === 1 ? '核对片头字幕' : '本轮检查无修改' }, auth)
    assert.equal(res.status, 200, res.data?.error)
  }
}

export async function sendFinal(post, stageId, videoId, auth) {
  const res = await post('review.final', { stageId, videoId }, auth)
  assert.equal(res.status, 200, res.data?.error)
}
