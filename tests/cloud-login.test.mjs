import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

test('线上入口无需团队访问口令，业务数据仍要求个人登录', async t => {
  process.env.VERCEL = '1'
  delete process.env.WORKBENCH_PASSWORD
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const endpoint = 'http://127.0.0.1:'+server.address().port+'/api/workbench'
  const account = await fetch(endpoint+'?account=1')
  assert.equal(account.status,200)
  assert.deepEqual(await account.json(),{user:null})
  const workspace = await fetch(endpoint)
  assert.equal(workspace.status,401)
  assert.equal((await workspace.json()).code,'ACCOUNT_REQUIRED')
})
