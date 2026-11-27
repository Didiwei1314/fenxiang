/**
 * 验证订阅消息双通道下发：云调用优先，token 类错误自动切 HTTP 兜底。
 * 纯 mock，不联网、不碰真实用户。
 */
const assert = require('assert')
const Module = require('module')
const path = require('path')
const { EventEmitter } = require('events')

let cloudMode = 'ok'          // ok | token-error | other-error
let httpMode = 'ok'           // ok | fail
const calls = { cloud: 0, httpToken: 0, httpSend: 0 }

const fakeUser = {
  _id: 'tester',
  remindStartAt: 1000,
  notifiedStartAt: 0,
  miniprogramState: 'trial',
  roomId: 'r1'
}

const fakeSDK = {
  DYNAMIC_CURRENT_ENV: 'fake-env',
  init() {},
  database: () => ({
    collection: () => ({
      doc: () => ({ get: async () => ({ data: Object.assign({}, fakeUser) }) }),
      where: () => ({ get: async () => ({ data: [] }) })
    })
  }),
  getWXContext: () => ({ OPENID: 'tester', APPID: 'wx0df2faf6812e9352' }),
  openapi: {
    subscribeMessage: {
      async send() {
        calls.cloud++
        if (cloudMode === 'token-error') {
          const e = new Error('errCode: -501007 invalid parameters | errMsg: subscribeMessage.send:fail Invalid wxCloudApiToken')
          e.errCode = -501007
          e.errMsg = 'subscribeMessage.send:fail Invalid wxCloudApiToken'
          throw e
        }
        if (cloudMode === 'other-error') {
          const e = new Error('user refuse')
          e.errCode = 43101
          e.errMsg = 'user refuse'
          throw e
        }
        return { errCode: 0 }
      }
    }
  }
}

function fakeRequest(options, cb) {
  const req = new EventEmitter()
  req.setTimeout = () => {}
  req.write = () => {}
  req.end = () => {
    if (options.path.indexOf('/cgi-bin/token') === 0) {
      calls.httpToken++
      const body = httpMode === 'ok'
        ? { access_token: 'FAKE_TOKEN', expires_in: 7200 }
        : { errcode: 40164, errmsg: 'invalid ip' }
      respond(cb, body)
    } else if (options.path.indexOf('/cgi-bin/message/subscribe/send') === 0) {
      calls.httpSend++
      assert(options.path.indexOf('access_token=FAKE_TOKEN') > 0, 'HTTP 下发要带 access_token')
      respond(cb, httpMode === 'ok' ? { errcode: 0, errmsg: 'ok' } : { errcode: 40003, errmsg: 'invalid openid' })
    } else {
      respond(cb, { errcode: 404, errmsg: 'unknown path' })
    }
  }
  return req
}

function respond(cb, json) {
  const res = new EventEmitter()
  res.statusCode = 200
  res.setEncoding = () => {}
  cb(res)
  process.nextTick(() => {
    res.emit('data', JSON.stringify(json))
    res.emit('end')
  })
}

process.env.WX_APPID = 'wx0df2faf6812e9352'
process.env.WX_APPSECRET = 'FAKE_SECRET'

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeSDK
  if (request === 'https') return { request: fakeRequest }
  return origLoad.call(this, request, parent, isMain)
}

const fn = require(path.join(__dirname, '..', 'cloudfunctions/incense/index.js'))

async function run() {
  // 1. 云调用正常 → 走 cloud，不碰 HTTP
  calls.cloud = calls.httpToken = calls.httpSend = 0
  cloudMode = 'ok'; httpMode = 'ok'
  let r = await fn.main({ action: 'testPush' })
  assert.strictEqual(calls.cloud, 1, '云调用应被尝试')
  assert.strictEqual(calls.httpToken, 0, '云调用成功时不该换 token')
  assert.strictEqual(r.tried[0].via, 'cloud', '成功通道应记为 cloud')
  console.log('  ✓ 云调用成功走 cloud，不触发 HTTP')

  // 2. token 失效 → 自动切 HTTP 兜底
  calls.cloud = calls.httpToken = calls.httpSend = 0
  cloudMode = 'token-error'; httpMode = 'ok'
  r = await fn.main({ action: 'testPush' })
  assert.strictEqual(calls.cloud, 1)
  assert.strictEqual(calls.httpToken, 1, 'token 失效应换一次 access_token')
  assert.strictEqual(calls.httpSend, 1, '应通过 HTTP 下发一次')
  assert.strictEqual(r.ok, true, 'HTTP 兜底应成功')
  assert.strictEqual(r.tried[0].via, 'http', '成功通道应记为 http')
  console.log('  ✓ wxCloudApiToken 失效自动切 HTTP 并成功')

  // 3. 非 token 错误（用户拒收）→ 不切 HTTP，切了也救不回来
  calls.cloud = calls.httpToken = calls.httpSend = 0
  cloudMode = 'other-error'; httpMode = 'ok'
  r = await fn.main({ action: 'testPush' })
  assert.strictEqual(calls.cloud, 1)
  assert.strictEqual(calls.httpToken, 0, '拒收类错误不该切 HTTP')
  assert.strictEqual(r.ok, false)
  console.log('  ✓ 用户拒收等非 token 错误不切 HTTP')

  // 4. forceHttp → 跳过云调用，直连 HTTP
  calls.cloud = calls.httpToken = calls.httpSend = 0
  cloudMode = 'ok'; httpMode = 'ok'
  r = await fn.main({ action: 'testPush', forceHttp: true })
  assert.strictEqual(calls.cloud, 0, 'forceHttp 应跳过云调用')
  assert.strictEqual(calls.httpSend, 1)
  assert.strictEqual(r.ok, true)
  assert.strictEqual(r.tried[0].via, 'http')
  console.log('  ✓ forceHttp 直连 HTTP 通道')

  // 5. HTTP 也失败 → 错误带回来
  calls.cloud = calls.httpToken = calls.httpSend = 0
  cloudMode = 'token-error'; httpMode = 'fail'
  r = await fn.main({ action: 'testPush' })
  assert.strictEqual(r.ok, false)
  assert(r.lastErr && r.lastErr.via === 'http', '应带回 HTTP 错误')
  assert(r.lastErr.cloudErr, '应同时保留云调用错误作旁证')
  console.log('  ✓ 两条通道都失败时错误完整带回')

  console.log('\n下发双通道测试全部通过 ✅')
}

run().catch(e => { console.error(e); process.exit(1) })
