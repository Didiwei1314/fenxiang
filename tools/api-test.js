/**
 * utils/api.js 双通道与降级测试
 *
 * 这一层最怕的不是「云挂了」，而是「云挂了之后来回切」——
 * 一会儿云上 7 个人、一会儿本地 7 个人，座位和名字都会跳。
 * 所以重点验三件事：
 *   1) ENV_ID 空 → 全走本地，行为与以前完全一样
 *   2) joinRoom 失败 → 整个会话转 mock，之后不再碰云（不会来回跳）
 *   3) poll 失败 → 只这次不更新，不降级（倒计时本来就本地算，别因一次抖动换房间）
 *
 * 跑：node tools/api-test.js
 */

const path = require('path')
const Module = require('module')
const ROOT = path.join(__dirname, '..')

/* ---------- 假 wx ---------- */
const storage = {}
let cloudCalls = []

function installWx({ callFunction, hasCloud = true } = {}) {
  global.wx = {
    getStorageSync: k => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : ''),
    setStorageSync: (k, v) => { storage[k] = JSON.parse(JSON.stringify(v)) },
    removeStorageSync: k => { delete storage[k] },
    setKeepScreenOn: () => {},
    vibrateShort: () => {},
    cloud: hasCloud ? {
      init: () => {},
      callFunction: opts => {
        cloudCalls.push(opts.name + ':' + ((opts.data && opts.data.action) || ''))
        return callFunction(opts)
      }
    } : undefined
  }
}

/* ---------- 可控的 env ---------- */
let fakeEnv = { ENV_ID: '', POLL_MS: 20000, CLOUD_TIMEOUT: 100 }
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === './env' && parent && /utils[\\/]api\.js$/.test(parent.filename)) return fakeEnv
  if (request === 'wx-server-sdk') return require(path.join(ROOT, 'cloudfunctions/room/lib.js')) && {}
  return origLoad.call(this, request, parent, isMain)
}

/** 每次都要拿到一个全新的 api 实例（mode / degraded 是模块级的） */
function freshApi() {
  Object.keys(require.cache).forEach(k => {
    if (k.indexOf(path.join(ROOT, 'utils')) === 0) delete require.cache[k]
  })
  return require(path.join(ROOT, 'utils/api.js'))
}

let ok = true
const ck = (c, m, e) => {
  console.log((c ? '  ✓ ' : '  ✗ ') + m + (e !== undefined ? '：' + JSON.stringify(e) : ''))
  if (!c) ok = false
}

/* ---------- 一个最小的云函数返回值 ---------- */
const snapshot = (n) => ({
  ok: true,
  snapshot: {
    roomId: 108, realCount: 1, npcCount: 7, date: '2026-11-24',
    self: { dailyQi: 0, totalQi: 0, minutes: 0, sticks: 0 },
    seats: Array.from({ length: 8 }, (_, i) => ({
      uid: 'u' + i, name: '某人' + i, avatar: '隐士', isNpc: i > 0, isSelf: i === 0,
      qi: 0, rank: i + 1, row: Math.floor(i / 4), col: i % 4, medal: '',
      halo: '0.16', state: 'idle', tag: '静坐', remainSec: 0, endAt: 0, totalSec: 0
    }))
  },
  serverNow: Date.now()
})

;(async () => {
  /* ================= A. 没配环境 ID：全走本地 ================= */
  console.log('===== A. ENV_ID 为空 → 本地模拟 =====')
  fakeEnv = { ENV_ID: '', POLL_MS: 20000, CLOUD_TIMEOUT: 100 }
  installWx()
  let api = freshApi()
  Object.keys(storage).forEach(k => delete storage[k])
  let snap = await api.joinRoom()
  ck(snap && snap.seats.length === 8, 'joinRoom 本地出 8 席')
  ck(cloudCalls.length === 0, '一次云都没调', cloudCalls)
  ck(!!api.localSnapshot(), 'localSnapshot 有值（首屏可以立刻画）')
  const r1 = await api.startIncense('normal')
  const r2 = await api.finishIncense(true, false)
  ck(r1 && r1.ok !== false && r2.gain > 0, '本地烧香能结算', r2.gain)

  /* ================= B. 云正常：走云，且只认云端快照 ================= */
  console.log('\n===== B. 配了 ENV_ID 且云正常 =====')
  fakeEnv = { ENV_ID: 'env-test', POLL_MS: 20000, CLOUD_TIMEOUT: 200 }
  installWx({ callFunction: () => Promise.resolve({ result: snapshot() }) })
  cloudCalls = []
  api = freshApi()
  ck(api.localSnapshot() === null, '云模式下 localSnapshot 故意返回 null（不先画假人再换）')
  snap = await api.joinRoom()
  ck(snap && snap.seats.length === 8, 'joinRoom 走云拿到 8 席')
  ck(cloudCalls[0] === 'room:join', '调的是 room:join', cloudCalls)
  snap = await api.poll()
  ck(snap && snap.seats.length === 8, 'poll 走 room:state', cloudCalls)
  ck(cloudCalls[1] === 'room:state', '第二次是 state', cloudCalls)

  /* ================= C. join 失败 → 整个会话转本地，不来回切 ================= */
  console.log('\n===== C. joinRoom 失败 → 转本地并锁定 =====')
  let fail = true
  installWx({
    callFunction: (opts) => {
      if (opts.name === 'room' && fail) return Promise.reject(new Error('cloud down'))
      return Promise.resolve({ result: snapshot() })
    }
  })
  cloudCalls = []
  api = freshApi()
  Object.keys(storage).forEach(k => delete storage[k])

  // 降级必须是「可感知」的：页面照样 8 席、照样能烧香，只是那 7 个人全是本地假人。
  // 不提示的话，环境 ID 填错 / 云函数没上传，用户能连着玩几天都以为在线上。
  let notices = 0
  api.onDegraded(() => { notices++ })

  snap = await api.joinRoom()
  ck(snap && snap.seats.length === 8, '降级后仍然拿到 8 席（体验不断）')
  ck(cloudCalls.length === 1, '只试了一次云就放弃', cloudCalls)
  ck(notices === 1, '降级时通知了页面一次（能弹提示，不再是静默的）', notices)

  fail = false
  cloudCalls = []
  snap = await api.poll()
  ck(snap && snap.seats.length === 8, 'poll 也走本地，仍 8 席')
  ck(cloudCalls.length === 0, '降级后不再调云（不会一会儿云一会儿本地）', cloudCalls)
  ck(!!api.localSnapshot(), 'localSnapshot 恢复可用')
  ck(notices === 1, '只通知一次（不是每次请求都弹）', notices)

  /* ================= D. poll 失败 → 只这次不更新，不降级 ================= */
  console.log('\n===== D. 只有 poll 失败 → 不降级 =====')
  let pollFail = true
  installWx({
    callFunction: (opts) => {
      if (opts.name === 'room' && opts.data && opts.data.action === 'state' && pollFail) {
        return Promise.reject(new Error('state timeout'))
      }
      return Promise.resolve({ result: snapshot() })
    }
  })
  cloudCalls = []
  api = freshApi()
  snap = await api.joinRoom()
  ck(snap && snap.seats.length === 8, '先正常进房')
  const p = await api.poll()
  ck(p === null, 'poll 失败返回 null（页面保持上一帧）', p)
  pollFail = false
  cloudCalls = []
  const p2 = await api.poll()
  ck(p2 && p2.seats.length === 8, '下一次 poll 又走通了云')
  ck(cloudCalls.length === 1 && cloudCalls[0] === 'room:state', '没有降级，仍在云端', cloudCalls)

  /* ================= E. 超时会兜住 ================= */
  console.log('\n===== E. 云函数不返回（超时） =====')
  installWx({ callFunction: () => new Promise(() => {}) })   // 永不 resolve
  api = freshApi()
  Object.keys(storage).forEach(k => delete storage[k])
  const t0 = Date.now()
  snap = await api.joinRoom()
  const cost = Date.now() - t0
  ck(cost < 1500, '超时后立刻降级，不让人干等', cost + 'ms')
  ck(snap && snap.seats.length === 8, '降级后照样进房间')

  /* ================= F. 没有 wx.cloud（老基础库） ================= */
  console.log('\n===== F. 没有 wx.cloud =====')
  fakeEnv = { ENV_ID: 'env-test', POLL_MS: 20000, CLOUD_TIMEOUT: 200 }
  installWx({ hasCloud: false })
  cloudCalls = []
  api = freshApi()
  Object.keys(storage).forEach(k => delete storage[k])
  snap = await api.joinRoom()
  ck(snap && snap.seats.length === 8, '老基础库下直接走本地，不报错')
  ck(cloudCalls.length === 0, '没有尝试调用')

  /* ================= G. presence 上报带版本（多端隔离） ================= */
  console.log('\n===== G. presence 版本上报 =====')
  fakeEnv = { ENV_ID: 'env-test', POLL_MS: 20000, CLOUD_TIMEOUT: 200 }
  let presenceOpts = null
  installWx({
    callFunction: opts => {
      if (opts.data && opts.data.action === 'presence') presenceOpts = opts.data
      return Promise.resolve({ result: { ok: true } })
    }
  })
  api = freshApi()
  global.wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'trial' } })
  await api.reportPresence(true)
  ck(presenceOpts && presenceOpts.foreground === true && presenceOpts.miniprogramState === 'trial',
    '前台上报带体验版标识', presenceOpts)
  global.wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'develop' } })
  await api.reportPresence(false)
  ck(presenceOpts && presenceOpts.foreground === false && presenceOpts.miniprogramState === 'developer',
    '后台上报带开发版标识', presenceOpts)

  console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
  process.exit(ok ? 0 : 1)
})().catch(e => {
  console.error('\n测试自身崩了：', e)
  process.exit(1)
})
