/**
 * 接口层：页面只跟这里打交道，永远不直接 callFunction，也不直接 require mock。
 *
 * 两条通道：
 *   cloud —— utils/env.js 填了 ENV_ID 才启用
 *   mock  —— 本地模拟，断网 / 没配环境 / 云函数挂了都能玩
 *
 * 降级规则（重要，别改）：
 *   joinRoom 失败 → 整个会话切到 mock，不再来回切。
 *     「一会儿云上 7 个人、一会儿本地 7 个人」比用不了更糟：座位和名字会跳。
 *   poll    失败 → 不降级，只是这次不更新。倒计时是本地按 endAt 算的，
 *     页面不会停；真要彻底不可用，下一次 start/finish 会报错并提示。
 *   getReport 失败 → 返回 null，这次不弹小札，不影响进房间。
 */

const env = require('./env')
const mock = require('./mock')

let mode = env.ENV_ID ? 'cloud' : 'mock'
let degraded = false
let degradeHandler = null

function cloudReady() {
  return mode === 'cloud' && !degraded && typeof wx !== 'undefined' && !!wx.cloud
}

function degrade(err) {
  if (degraded) return
  degraded = true
  mode = 'mock'
  console.warn('[api] 云函数不可用，本次会话回退到本地模拟：', (err && err.message) || err)

  // 降级是「静默」的：页面照样 8 席、照样能烧香，只是那 7 个人全是本地假人。
  // 早先这件事只有 console 一行 —— 环境 ID 填错、云函数没上传、没部署新的
  // 定时器，用户能连着玩几天都以为自己在线上（数据其实一次都没落库）。
  // 现在把「我降级了」这件事交给页面去说一句，页面愿意弹就弹。
  const cb = degradeHandler
  if (typeof cb === 'function') {
    try { cb(err) } catch (e) { /* 提示失败不能影响进房 */ }
  }
}

/** 调云函数：带超时，结果统一取 result */
function call(name, data) {
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      reject(new Error('cloud-timeout:' + name))
    }, env.CLOUD_TIMEOUT)

    wx.cloud.callFunction({ name, data })
      .then(res => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(res && res.result)
      })
      .catch(err => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(err || new Error('cloud-fail:' + name))
      })
  })
}

const api = {
  /** 首屏同步兜底。真的会走云时才返回 null：
   *  宁可空 180ms，也不要先画一批本地假人再被云端换掉。
   *
   *  判断用 cloudReady() 而不是 mode：mode 只看 ENV_ID 有没有填。
   *  一旦 ENV_ID 填了、但运行环境里没有 wx.cloud（老基础库、单元测试、
   *  或者 init 失败），其它接口都会老老实实走本地，唯独这里返回 null ——
   *  结果就是首帧空房间，等到 joinRoom 回来才有 8 席。 */
  localSnapshot() {
    if (cloudReady()) return null
    return mock.localSnapshot()
  },

  /**
   * 进房。wantNo = 分享链接带来的目标房号（内部序号，不是那个固定的展示号 108）。
   * 带上它时服务端会优先送你去那间房：有人暂离就顶掉、真坐满 8 个活人则顺延新间。
   * 不带（普通冷启动）则走原来的「回原位 / 从头找空房」逻辑，行为完全不变。
   */
  joinRoom(wantNo) {
    if (!cloudReady()) return mock.joinRoom(wantNo)
    return call('room', { action: 'join', wantNo: wantNo || 0 })
      .then(r => {
        if (!r || !r.ok || !r.snapshot) throw new Error((r && r.reason) || 'join-failed')
        // notice = 「你不在的时候那炷香已经替你结算了」（带一次就没了）。
        // 挂在 snapshot 上一起往上返：页面只接一个返回值，不用再记第二个来源。
        if (r.notice) r.snapshot.notice = r.notice
        return r.snapshot
      })
      .catch(err => {
        degrade(err)
        return mock.joinRoom()
      })
  },

  poll() {
    if (!cloudReady()) return mock.poll()
    return call('room', { action: 'state' })
      .then(r => (r && r.ok ? r.snapshot : null))
      .catch(err => {
        console.warn('[api] state 失败，本次不更新：', (err && err.message) || err)
        return null
      })
  },

  /**
   * 开始一炷香。
   * 云模式下 type 只是「我想要哪种」，服务端会验白名单并回权威 endAt。
   */
  startIncense(typeKey) {
    if (!cloudReady()) return mock.startIncense(typeKey)
    return call('incense', { action: 'start', type: typeKey })
  },

  /** 当前小程序版本：订阅消息要按版本下发，否则体验版/开发版收不到正式版的消息。
   *  envVersion: develop → developer、trial → trial、release → formal */
  miniprogramState() {
    if (typeof wx === 'undefined' || !wx.getAccountInfoSync) return 'formal'
    try {
      const v = (wx.getAccountInfoSync().miniProgram || {}).envVersion
      return v === 'develop' ? 'developer' : v === 'trial' ? 'trial' : 'formal'
    } catch (e) {
      return 'formal'
    }
  },

  /** 这炷香已拿到一次性订阅授权，让后端记下 startAt（去重键）和环境版本。
   *  辅助调用失败了只记日志，不能把整个会话降级成 mock。 */
  markRemind(startAt) {
    if (!cloudReady()) return Promise.resolve({ ok: false, reason: 'mock' })
    return call('incense', {
      action: 'remind',
      startAt,
      miniprogramState: api.miniprogramState()
    })
      .catch(err => {
        console.warn('[api] remind 失败：', (err && err.message) || err)
        return { ok: false }
      })
  },

  /** 页面前后台状态。后端靠它决定燃尽时发推送还是留给本地提示音。
   *  必须带版本：模拟器和真机常登同一个微信号（同一 openid），若共用一个
   *  foreground 字段，模拟器持续报前台会把真机判成前台、推送被吞。 */
  reportPresence(foreground) {
    if (!cloudReady()) return Promise.resolve({ ok: false, reason: 'mock' })
    return call('incense', {
      action: 'presence',
      foreground: !!foreground,
      miniprogramState: api.miniprogramState()
    })
      .catch(err => {
        console.warn('[api] presence 失败：', (err && err.message) || err)
        return { ok: false }
      })
  },

  /**
   * 结束一炷香。
   * success / noRank 两个参数只在 mock 通道有效 —— 云端由服务端按
   * 「真实经过时长」和「是否 22 点后开始」自己判，客户端说了不算。
   */
  finishIncense(success, noRank) {
    if (!cloudReady()) return mock.finishIncense(success !== false,!!noRank)
    return call('incense', { action: 'finish' })
  },

  /**
   * 改花名。服务端会重新校验 + 查重，并把房间座位上的名字一起改掉。
   * 云调用失败不降级 —— 从「我的」页点一下不该把整个会话踢到本地假房间。
   */
  rename(name) {
    if (!cloudReady()) return mock.rename(name)
    return call('room', { action: 'rename', name })
      .catch(err => ({
        ok: false,
        reason: 'cloud',
        text: '云深不知处，稍后再试'
      }))
  },

  getReport() {
    if (!cloudReady()) return mock.getReport()
    return call('settle', { action: 'report' })
      .then(r => (r && r.report) || null)
      .catch(err => {
        console.warn('[api] report 失败：', (err && err.message) || err)
        return null
      })
  },

  /**
   * 调试：一眼看清现在走的是云还是本地。
   *
   * Console 里执行 getApp().globalData.api.status()（app.js 已挂上去）。
   * 为什么要这个：降级是静默的 —— 环境 ID 填错时页面照样能玩，
   * 只是数据全在本地。靠"用起来像不像真的"判断通道，一定会判断错。
   */
  status() {
    let inited = false
    try {
      inited = !!(typeof getApp === 'function' && getApp().globalData && getApp().globalData.cloud)
    } catch (e) { /* 没有 App 实例（单测环境）就当未 init */ }

    return {
      mode,                      // 'cloud' 走云函数 / 'mock' 走本地
      degraded,                  // true = 调过但失败，本次会话已锁本地
      envId: env.ENV_ID || '(空)',
      cloudInited: inited,       // app.js 里 wx.cloud.init 是否成功
      cloudReady: cloudReady()
    }
  },

  /**
   * 注册「降级了」的回调（页面用它提示一句）。
   *
   * 只在真正切到本地那一刻调一次 —— 不是每次请求失败都调：
   * poll 失败压根不降级（见文件头），join 失败也只降一次。
   */
  onDegraded(fn) {
    degradeHandler = typeof fn === 'function' ? fn : null
  },

  /** 调试：清空本地存档，并把模式复位（下次冷启动重新试云） */
  reset() {
    mock.reset()
    degraded = false
    mode = env.ENV_ID ? 'cloud' : 'mock'
  }
}

module.exports = api
