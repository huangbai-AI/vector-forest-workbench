import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliverReviewEvents } from '../feishu-review.mjs'

test('飞书全员审发群，终审只发指定账号。无映射、重试及已处理时不误发', async t => {
  const env = {
    FEISHU_APP_ID: 'mock', FEISHU_APP_SECRET: 'mock', WORKBENCH_ORIGIN: 'https://example.test',
    FEISHU_REVIEW_CHAT_ID: 'oc_team', FEISHU_REVIEWER_OPEN_ID: 'ou_legacy',
    FEISHU_MEMBER_MAP: JSON.stringify({ editor: 'ou_editor', admin: 'ou_admin' }),
  }
  const previous = { ...process.env }
  Object.assign(process.env, env)
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (previous[k] === undefined) delete process.env[k]
      else process.env[k] = previous[k]
    }
  })
  const messages = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'mock' })
    messages.push({ url, ...JSON.parse(options.body) })
    return Response.json({ code: 0, data: { message_id: 'mock' } })
  })
  const review = {
    status: 'submitted', phase: 'team', submitter: '作者', submittedAt: '2026-12-31T03:00:00Z',
    notifications: { submitted: { state: 'pending' } },
  }
  const data = {
    revision: 1, projects: [{ id: 'p1', name: '示例项目' }],
    stages: [{ id: 's1', kind: '视频初稿', projectId: 'p1', reviewerId: 'editor', videos: [{ id: 'v1', name: '一版.mp4', review }] }],
  }
  const deliver = () => deliverReviewEvents({
    input: { stageId: 's1', videoId: 'v1' }, loadData: async () => ({ data }), persist: async () => {},
  })
  await deliver()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].receive_id, 'oc_team')
  assert.match(messages[0].url, /receive_id_type=chat_id/)
  assert.match(messages[0].content, /全员审片/)

  Object.assign(review, { phase: 'final', finalSubmittedAt: '2026-12-31T04:00:00Z' })
  review.notifications.submitted = { state: 'failed' }
  review.notifications.final = { state: 'pending' }
  await deliver()
  assert.equal(review.notifications.submitted.state, 'skipped')
  assert.equal(review.notifications.final.state, 'unconfigured')
  review.finalReviewerId = 'unmapped'
  await deliver()
  assert.equal(messages.length, 1)
  delete process.env.FEISHU_REVIEW_CHAT_ID
  review.finalReviewerId = 'admin'
  await Promise.all([deliver(), deliver()])
  assert.equal(messages.length, 2)
  assert.equal(messages[1].receive_id, 'ou_admin')
  assert.match(messages[1].url, /receive_id_type=open_id/)
  assert.match(messages[1].content, /终审/)
  assert.doesNotMatch(messages[1].content, /ou_editor|ou_legacy/)
  assert.equal(JSON.parse(messages[1].content).elements[1].actions[0].url, 'https://example.test/#review/s1/v1')
  assert.notEqual(messages[0].uuid, messages[1].uuid)

  review.status = 'approved'
  review.notifications.final = { state: 'failed' }
  await deliver()
  assert.equal(review.notifications.final.state, 'skipped')
  assert.equal(messages.length, 2)
})
