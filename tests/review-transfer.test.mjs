import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runVideoUpload } from '../src/review-transfer.js'

function setup(t) {
  const calls = []
  const status = []
  const network = new EventTarget()
  const controller = new AbortController()
  const job = { file:new File(['sample'],'clip.mp4'), descriptor:{stageId:'stage',name:'clip.mp4',size:6} }
  class Request {
    upload = {}
    open(method) { this.method = method }
    setRequestHeader(key,value) { if (key==='Content-Range') this.range = value }
    send(body) { if (this.method==='POST') Object.assign(this,JSON.parse(body)); calls.push(this) }
    abort() { this.onabort(); this.onloadend() }
    respond(status,response) { this.status=status; this.response=response; this.onload(); this.onloadend() }
  }
  const globals = { window:network, XMLHttpRequest:Request, navigator:{onLine:true} }
  for (const [key,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{value,configurable:true})
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key])
  }
  t.mock.timers.enable({apis:['setTimeout']})
  const start = confirmReplacement => runVideoUpload(job,controller.signal,()=>{},text=>status.push(text),confirmReplacement)
  return { start, calls, status, controller, network }
}

const target = { id:'vid', local:true, type:'video/mp4', partSize:4, resumes:[] }

test('分段一直有进度时继续，停滞 15 秒后先重新协商，最后一次提交丢失只重试同步', async t => {
  const {start,calls,status} = setup(t)
  const result = start()
  calls[0].respond(200,target)
  await nextTurn()
  assert.equal(calls[1].range,'bytes 0-3/6')
  t.mock.timers.tick(12000)
  calls[1].upload.onprogress({loaded:2})
  t.mock.timers.tick(12000)
  assert.match(status.at(-1),/等待服务器响应/)
  assert.equal(calls.length,2)
  t.mock.timers.tick(3000)
  await nextTurn()
  assert.match(status.at(-1),/自动重连/)
  t.mock.timers.tick(1000)
  await nextTurn()
  assert.deepEqual(calls[2].input.checkpoint,{id:'vid',offset:0})
  calls[2].respond(200,target)
  await nextTurn()
  calls[3].respond(200,{complete:false})
  await nextTurn()
  assert.equal(calls[4].range,'bytes 4-5/6')
  calls[4].respond(201,{ok:true})
  await nextTurn()
  calls[5].abort()
  await nextTurn()
  t.mock.timers.tick(1000)
  await nextTurn()
  assert.equal(calls[6].action,'video.commit')
  assert.equal(calls[6].input.videoId,'vid')
  calls[6].respond(200,{stages:[]})
  assert.deepEqual(await result,{stages:[]})
})

test('断网等待收到联网事件立即恢复，手动暂停会停止后台重连', async t => {
  const {start,calls,controller,network,status} = setup(t)
  const result = start()
  navigator.onLine = false
  network.dispatchEvent(new Event('offline'))
  await nextTurn()
  assert.match(status.at(-1),/网络已断开/)
  navigator.onLine = true
  network.dispatchEvent(new Event('online'))
  await nextTurn()
  assert.equal(calls[1].action,'video.begin')
  calls[1].respond(503,{})
  await nextTurn()
  controller.abort()
  await assert.rejects(result,{name:'AbortError'})
  t.mock.timers.tick(60000)
  assert.equal(calls.length,2)
})

test('失去登录权限时向用户反馈，不重复上传', async t => {
  const {start,calls} = setup(t)
  const result = start()
  calls[0].respond(401,{error:'请登录'})
  await assert.rejects(result,/请登录/)
  assert.equal(calls.length,1)
})

test('上传冲突等待弹窗答复，取消不提交，重试明确同意后只替换刚确认的版本', async t => {
  const { start, calls } = setup(t)
  const conflict = { code: 'VIDEO_REPLACEMENT_REQUIRED', replaceVideoId: 'v1', error: '确认替换上一版？' }
  const decision = Promise.withResolvers()
  const upload = start(message => {
    assert.equal(message, conflict.error)
    return decision.promise
  })
  calls[0].respond(200, target)
  await nextTurn()
  calls[1].respond(200, { complete: false })
  await nextTurn()
  calls[2].respond(201, { ok: true })
  await nextTurn()
  calls[3].respond(409, conflict)
  await nextTurn()
  assert.equal(calls.length, 4)
  decision.resolve(false)
  await assert.rejects(upload, /已保留原有版本/)
  assert.equal(calls.length, 4)

  const retry = start(async () => true)
  assert.equal(calls[4].action, 'video.commit')
  calls[4].respond(409, { ...conflict, replaceVideoId: 'v2' })
  await nextTurn()
  assert.equal(calls[5].input.replaceVideoId, 'v2')
  calls[5].respond(200, { stages: [] })
  assert.deepEqual(await retry, { stages: [] })
})
