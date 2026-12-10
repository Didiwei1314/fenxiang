/**
 * 云函数端到端测试（不需要真实云环境）
 *
 * 做法：把 'wx-server-sdk' 换成一个内存版实现 —— 集合、doc、where、事务都照真实语义来
 * （事务 = 开启时整库快照，commit 才落盘，rollback 丢弃），所以测的是云函数**真实代码**，
 * 只是把数据库换成了内存。时钟也接管了，能自由「过去 25 分钟」。
 *
 * 覆盖：进房占座 / 幂等 / 点香 / 结算 / 防作弊 / 每日上限 / 22 点不计榜 / 跨天小札 / 定时结算 / 满房顺延
 *       燃尽提醒：订阅上报 / 前后台分流 / 去重 / 模板字段
 *       规模：200 人 → 25 间、800 人 → 100 间（房间数不设上限，每间正好 8 人）
 *
 * 跑：node tools/cloud-e2e.js
 */

const path = require('path')
const fs = require('fs')
const Module = require('module')

const ROOT = path.join(__dirname, '..')
const lib = require(path.join(ROOT, 'cloudfunctions/room/lib.js'))

/* ================= 假时钟 ================= */
const REAL_NOW = Date.now
let now = Date.UTC(2026, 10, 24, 2, 0, 0)   // +8 的 10:00
Date.now = () => now
const advance = ms => { now += ms }
const minutes = n => advance(n * 60 * 1000)

/* ================= 内存数据库 ================= */
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const store = new Map()   // collection -> Map(_id -> doc)

const coll = name => {
  if (!store.has(name)) store.set(name, new Map())
  return store.get(name)
}

/* 统计 users 的批量注入查询次数：状态轮询十几秒一次，不能按座位逐个读 */
let userBatchQueries = 0

function makeQuery(name, filter, order, skipN, limitN) {
  // 只实现用到的那几个命令（lt/lte/gt/gte）。真实 SDK 是 db.command.lt(v)
  const hit = (doc, k, want) => {
    if (want && typeof want === 'object' && '$in' in want) {
      return want.$in.indexOf(doc[k]) >= 0
    }
    if (want && typeof want === 'object' && ('$lt' in want || '$lte' in want || '$gt' in want || '$gte' in want)) {
      const v = doc[k]
      if ('$lt' in want) return v < want.$lt
      if ('$lte' in want) return v <= want.$lte
      if ('$gt' in want) return v > want.$gt
      return v >= want.$gte
    }
    return doc[k] === want
  }
  return {
    where(f) { return makeQuery(name, f, order, skipN, limitN) },
    orderBy(field, dir) { return makeQuery(name, filter, { field, dir }, skipN, limitN) },
    skip(n) { return makeQuery(name, filter, order, n, limitN) },
    limit(n) { return makeQuery(name, filter, order, skipN, n) },
    async get() {
      let rows = [...coll(name).values()].filter(doc =>
        Object.keys(filter || {}).every(k => hit(doc, k, filter[k]))
      )
      if (order) {
        const { field, dir } = order
        rows.sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0))
        if (dir === 'desc') rows.reverse()
      }
      const s = skipN || 0
      const l = limitN === undefined ? rows.length : limitN
      return { data: rows.slice(s, s + l).map(clone) }
    }
  }
}

/* 测试钩子：下一次读 rooms 时返回指定的旧快照（模拟「读完之后数组被压缩」） */
let staleRoomOnce = null

/* 点路径写入：云数据库支持 update({ 'seats.2.lastSeenAt': t })，
   内存版也要支持，否则心跳那条路径在测试里永远是空操作 */
const setPath = (obj, path, val) => {
  const parts = String(path).split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]
    if (cur[k] === undefined || cur[k] === null) {
      cur[k] = /^\d+$/.test(parts[i + 1]) ? [] : {}
    }
    cur = cur[k]
  }
  cur[parts[parts.length - 1]] = val
}

function makeCollection(name, map) {
  const get = id => map || coll(name)
  return {
    doc(id) {
      return {
        async get() {
          // 测试钩子：让这一次读拿到「几毫秒前的那份快照」——
          // 用来复现 P2-1（读完之后别人占座、数组被压缩，下标已经漂移）。
          // 只在事务外的真实存储读上生效，事务里的读照常读快照。
          if (name === 'rooms' && !map && staleRoomOnce && staleRoomOnce.id === id) {
            const s = staleRoomOnce
            staleRoomOnce = null
            return { data: clone(s.data) }
          }
          const d = get().get(id)
          if (!d) throw new Error('document does not exist: ' + name + '/' + id)
          return { data: clone(d) }
        },
        async set({ data }) {
          get().set(id, Object.assign({}, clone(data), { _id: id }))
          return { _id: id }
        },
        async update({ data }) {
          const cur = get().get(id)
          if (!cur) throw new Error('document does not exist: ' + name + '/' + id)
          const next = clone(cur)
          Object.keys(data).forEach(k => {
            if (k.indexOf('.') >= 0) setPath(next, k, clone(data[k]))
            else next[k] = clone(data[k])
          })
          get().set(id, next)
          return { stats: { updated: 1 } }
        },
        async remove() {
          const cur = get().get(id)
          if (!cur) throw new Error('document does not exist: ' + name + '/' + id)
          get().delete(id)
          return { stats: { removed: 1 } }
        }
      }
    },
    async add({ data }) {
      const id = data._id || 'auto_' + Math.random().toString(36).slice(2, 10)
      get().set(id, Object.assign({}, clone(data), { _id: id }))
      return { _id: id }
    },
    where(f) {
      if (name === 'users' && f && f._id && f._id.$in) userBatchQueries++
      return makeQuery(name, f)
    },
    orderBy(field, dir) { return makeQuery(name, {}, { field, dir }) },
    // 真实 SDK 的 Collection 上直接就有 skip / limit（不用先 where）
    skip(n) { return makeQuery(name, {}, null, n) },
    limit(n) { return makeQuery(name, {}, null, 0, n) },
    async get() { return makeQuery(name, {}).get() }
  }
}

const db = {
  collection: name => makeCollection(name),
  // 比较命令 + usersOf 用的批量 in
  command: {
    in: v => ({ $in: v }),
    lt: v => ({ $lt: v }),
    lte: v => ({ $lte: v }),
    gt: v => ({ $gt: v }),
    gte: v => ({ $gte: v })
  },
  async startTransaction() {
    // 整库快照：事务里看到的是开启那一刻的数据，commit 才写回
    const snap = new Map()
    store.forEach((m, k) => {
      const m2 = new Map()
      m.forEach((v, id) => m2.set(id, clone(v)))
      snap.set(k, m2)
    })
    const txColl = name => {
      if (!snap.has(name)) snap.set(name, new Map())
      return makeCollection(name, snap.get(name))
    }
    return {
      collection: txColl,
      async commit() {
        snap.forEach((m, k) => {
          if (!store.has(k)) store.set(k, new Map())
          m.forEach((v, id) => store.get(k).set(id, clone(v)))
        })
      },
      async rollback() {}
    }
  }
}

/* ================= 假 wx-server-sdk ================= */
let currentOpenid = 'oA'

// 云函数之间互调（incense.start 座位没了会调 room.join 重新入座）。
// 真实环境里 OPENID 在同一次调用链上透传，所以这里也直接读 currentOpenid，
// 不额外传参 —— 测试跑的语义要和线上一致。
const REG = {}

const sentMessages = []

const fakeSDK = {
  DYNAMIC_CURRENT_ENV: 'fake-env',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: currentOpenid, APPID: 'wxtest' }),
  openapi: {
    subscribeMessage: {
      async send(payload) {
        sentMessages.push(clone(payload))
        return { errCode: 0 }
      }
    }
  },
  async callFunction({ name, data }) {
    const fn = REG[name]
    if (!fn) throw new Error('cloud function not found: ' + name)
    return { result: await fn.main(data || {}) }
  }
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeSDK
  return origLoad.call(this, request, parent, isMain)
}

/* ================= 加载三个云函数 ================= */
const roomFn = require(path.join(ROOT, 'cloudfunctions/room/index.js'))
const incenseFn = require(path.join(ROOT, 'cloudfunctions/incense/index.js'))
const settleFn = require(path.join(ROOT, 'cloudfunctions/settle/index.js'))
REG.room = roomFn
REG.incense = incenseFn
REG.settle = settleFn

const as = openid => { currentOpenid = openid }
const call = (fn, event) => fn.main(event || {})

/**
 * 以「运维身份」调用：控制台 / 定时器没有 OPENID。
 * sweep 与 settleNow 现在被锁在 !OPENID 分支里（小程序端 wx.cloud.callFunction
 * 能直接打到这两个函数，不锁的话任何用户都能提前冻结全场小札）。
 */
const ops = async (fn, event) => {
  const prev = currentOpenid
  currentOpenid = ''
  try {
    return await fn.main(event || {})
  } finally {
    currentOpenid = prev
  }
}

/* ================= 断言 ================= */
let ok = true
const ck = (c, msg, extra) => {
  console.log((c ? '  ✓ ' : '  ✗ ') + msg + (extra !== undefined ? '：' + JSON.stringify(extra) : ''))
  if (!c) ok = false
}
const userDoc = id => coll('users').get(id)
const roomDoc = id => coll('rooms').get(id)
const me = snap => snap.seats.filter(s => s.isSelf)

;(async () => {
  /* ---------- 1. 进房间 ---------- */
  console.log('===== 1. 首次进房 =====')
  as('oA')
  let r = await call(roomFn, { action: 'join' })
  ck(r.ok, 'join 成功', r.reason)
  const s1 = r.snapshot
  ck(s1.seats.length === 8, '固定 8 席', s1.seats.length)
  ck(s1.realCount === 1 && s1.npcCount === 7, '真人 1 / 道友 7', [s1.realCount, s1.npcCount])
  ck(s1.roomId === 108, '对外房号 108', s1.roomId)
  ck(me(s1).length === 1, '只有一个人被标成「我」')
  ck(s1.self && s1.self.minutes === 0, 'snapshot.self 已下发（150 分钟上限要用）', s1.self)
  ck(!!userDoc('oA'), 'users 里落了档', userDoc('oA') && userDoc('oA').name)
  ck(!!roomDoc('2026-11-24#1'), 'rooms 里建了当天房间', [...coll('rooms').keys()])

  const slot0 = userDoc('oA').slot
  console.log('\n===== 2. 再进一次：不换座 =====')
  r = await call(roomFn, { action: 'join' })
  ck(r.ok && userDoc('oA').slot === slot0, '同一槽位（幂等，不换座）', userDoc('oA').slot)
  ck(coll('rooms').get('2026-11-24#1').seats.length === 1, '没有重复占座', coll('rooms').get('2026-11-24#1').seats.length)

  console.log('\n===== 3. 第二个人进来 =====')
  as('oB')
  r = await call(roomFn, { action: 'join' })
  const slotB = userDoc('oB').slot
  ck(r.ok && slotB !== slot0, '分到不同槽位', [slot0, slotB])
  ck(r.snapshot.realCount === 2, '同一间房 2 个真人', r.snapshot.realCount)

  console.log('\n===== 4. 轮询 state 不写库 =====')
  const roomBefore = clone(coll('rooms').get('2026-11-24#1'))
  as('oA')
  r = await call(roomFn, { action: 'state' })
  ck(r.ok && r.snapshot.seats.length === 8, 'state 返回 8 席')
  ck(JSON.stringify(roomBefore.seats) === JSON.stringify(coll('rooms').get('2026-11-24#1').seats),
    'state 一次都没写 rooms（只读）')

  /* ---------- 2. 点香与结算 ---------- */
  console.log('\n===== 5. 香型白名单 =====')
  r = await call(incenseFn, { action: 'start', type: 'hack' })
  ck(!r.ok && r.reason === 'bad-type', '非法香型被拒', r.reason)

  console.log('\n===== 6. 点一炷标准香，烧满 ----------')
  r = await call(incenseFn, { action: 'start', type: 'normal' })
  ck(r.ok, 'start 成功', r.reason)
  ck(r.endAt === now + 25 * 60 * 1000, 'endAt = 服务端 now + 25 分钟', (r.endAt - now) / 60000)
  const seatA = () => roomDoc('2026-11-24#1').seats.find(s => s.openid === 'oA')
  ck(seatA().state === 'burning' && seatA().type === 'normal', '席位进入 burning', seatA().state)

  r = await call(incenseFn, { action: 'start', type: 'long' })
  ck(r.ok && r.resumed === true, '烧香中再点一次 → 幂等返回，不重开', r.resumed)
  ck(seatA().type === 'normal' && seatA().endAt === r.endAt, '香型和 endAt 都没被改（不能靠改 type 白拿时长）', seatA().type)
  // 多设备：在 B 设备点香命中 resumed 时，必须拿到原炷的完整字段才能恢复真实进度
  ck(r.type === 'normal' && r.startAt === seatA().startAt, 'resumed 回传原炷香型与起点', [r.type, r.startAt])
  ck(r.totalSec === 25 * 60 && r.noRank === !!seatA().noRank, 'resumed 回传原炷时长与入榜标记', [r.totalSec, r.noRank])

  minutes(25)
  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.gain === 100, '烧满 25 分钟拿 100 清气', r.gain)
  ck(seatA().qi === 100, '席位 qi = 100', seatA().qi)
  ck(userDoc('oA').dailyQi === 100 && userDoc('oA').totalQi === 100, 'users.dailyQi / totalQi 同步', [userDoc('oA').dailyQi, userDoc('oA').totalQi])
  ck(userDoc('oA').minutes === 25 && userDoc('oA').sticks === 1, '分钟数与炷数已记', [userDoc('oA').minutes, userDoc('oA').sticks])
  ck(r.snapshot && me(r.snapshot)[0].qi === 100, '返回的快照里我也是 100（顶栏立刻能涨）')

  console.log('\n===== 7. 重复收香不会重复加分 =====')
  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.already === true && r.gain === 0, '第二次 finish 幂等', [r.already, r.gain])
  ck(seatA().qi === 100 && userDoc('oA').totalQi === 100, '清气没有被加第二遍', [seatA().qi, userDoc('oA').totalQi])

  console.log('\n===== 8. 提前收香（不足时长）= 白烧，但不扣分 =====')
  await call(incenseFn, { action: 'start', type: 'long' })
  minutes(44)   // 差 1 分钟
  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.early === true && r.gain === 0, '不足时长判定为 early', [r.early, r.gain])
  ck(seatA().qi === 100, '清气不变（不奖励也不惩罚）', seatA().qi)

  console.log('\n===== 9. 客户端上报不了分数 =====')
  // finish 只认 { action }，客户端塞 success:true 也无效
  await call(incenseFn, { action: 'start', type: 'long' })
  minutes(1)
  r = await call(incenseFn, { action: 'finish', success: true, gain: 180 })
  ck(r.ok && r.gain === 0 && seatA().qi === 100, '客户端传 success/gain 无效', [r.gain, seatA().qi])

  /* ---------- 3. 上限与不计榜 ---------- */
  console.log('\n===== 10. 22 点后不计榜 =====')
  const day0 = new Date(now + 8 * 3600e3).getUTCDate()
  now = Date.UTC(2026, 10, 24, 14, 30, 0)   // +8 的 22:30，同一天
  ck(new Date(now + 8 * 3600e3).getUTCDate() === day0, '仍在同一天（22:30）')
  r = await call(incenseFn, { action: 'start', type: 'short' })
  ck(r.ok && r.noRank === true, 'start 时记下 noRank', r.noRank)
  minutes(15)
  const qiBefore = seatA().qi
  const totalBefore = userDoc('oA').totalQi
  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.gain > 0 && r.qiGain === 0, 'gain 有值但 qiGain = 0', [r.gain, r.qiGain])
  ck(seatA().qi === qiBefore, '22 点后不加榜上清气', seatA().qi)
  ck(userDoc('oA').totalQi === totalBefore + r.gain, '但累计清气照加（不算白坐）', userDoc('oA').totalQi)

  /* ---------- 4. 跨天 ---------- */
  console.log('\n===== 11. 跨天：每日清零、累计保留、小札生成 =====')
  const qiEnd = seatA().qi
  const totalEnd = userDoc('oA').totalQi
  const slotKeep = userDoc('oA').slot
  now = Date.UTC(2026, 10, 25, 1, 30, 0)   // +8 次日 09:30
  r = await call(roomFn, { action: 'state' })
  ck(r.ok, '跨天后 state 自动走 join')
  const u = userDoc('oA')
  ck(u.day === '2026-11-25', 'day 已翻篇', u.day)
  ck(u.dailyQi === 0 && u.minutes === 0 && u.sticks === 0, '每日字段清零', [u.dailyQi, u.minutes, u.sticks])
  ck(u.totalQi === totalEnd, '累计清气保留', u.totalQi)
  ck(u.slot === slotKeep, '座位保留（还是自己那一席）', u.slot)
  ck(u.report && u.report.qi === qiEnd, '昨日小札记下了昨天的清气', u.report)
  ck(!!roomDoc('2026-11-25#1'), '新的一天建了新房间', [...coll('rooms').keys()].filter(k => k.startsWith('2026-11-25')))

  console.log('\n===== 12. 小札字段与 mock 一致 =====')
  r = await call(settleFn, { action: 'report' })
  ck(r.ok && r.report, 'settle.report 有数据')
  const need = ['rank', 'seats', 'sticks', 'minutes', 'qi', 'todayQi', 'totalQi', 'todayMinutes', 'yesterdayMinutes']
  const miss = need.filter(k => !(k in r.report))
  ck(miss.length === 0, '字段齐全（前端 buildCompare 依赖）', miss)
  // 席数 = 同坐的真人数（道友不算）。名次的分母就是它，所以名次不能超过席数 ——
  // 「与 7 位道友同窗却坐第 1 席」这种自相矛盾的组合必须先被这条挡住。
  ck(r.report.seats >= 1 && r.report.seats <= 8, '席数在 1~8 之间（真人，不含道友）', r.report.seats)
  ck(r.report.rank >= 1 && r.report.rank <= r.report.seats, '名次不超过同坐人数', [r.report.rank, r.report.seats])
  ck(r.report.yesterdayMinutes === r.report.minutes, '昨日分钟自洽', r.report)

  /* ---------- 5. 定时结算 ---------- */
  console.log('\n===== 13. 定时器结算昨天 =====')
  // 造一个「昨天玩过、今天还没进」的用户：直接改库模拟
  as('oC')
  await call(roomFn, { action: 'join' })
  const cMe = roomDoc('2026-11-25#1').seats.find(s => s.openid === 'oC')
  const uC = userDoc('oC')
  // 把它挪回昨天：数据、房间都回到 24 号
  uC.day = '2026-11-24'
  uC.slot = cMe.slot
  uC.dailyQi = 240
  uC.minutes = 60
  uC.sticks = 3
  uC.totalQi = 240
  uC.report = null
  uC.pendingReport = null
  coll('users').set('oC', uC)
  // 昨天的房间里放上它
  const r24 = roomDoc('2026-11-24#1')
  r24.seats = r24.seats.filter(s => s.openid !== 'oC').concat([{ slot: 6, openid: 'oC', name: uC.name, avatarId: 0, qi: 240, state: 'idle', type: 'normal', totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0 }])
  r24.settled = false
  coll('rooms').set('2026-11-24#1', r24)
  coll('users').set('oC', uC)

  // 定时器按 event 判定，不认 OPENID
  const t = await call(settleFn, { Type: 'Timer' })
  ck(t.settledRooms >= 1, '结算了至少一间房', t)
  ck(!!userDoc('oC').pendingReport, '写了 pendingReport（不碰当日字段）', userDoc('oC').pendingReport)
  ck(userDoc('oC').pendingReport.qi === 240, 'pendingReport 记的是昨天所得', userDoc('oC').pendingReport && userDoc('oC').pendingReport.qi)
  ck(roomDoc('2026-11-24#1').settled === true, '房间标记已结算')
  const again = await call(settleFn, { Type: 'Timer' })
  ck(again.settledRooms === 0, '再跑一次不重复结算', again.settledRooms)

  console.log('\n===== 14. 用户第二天进来，认领 pendingReport =====')
  as('oC')
  await call(roomFn, { action: 'join' })
  const uC2 = userDoc('oC')
  ck(uC2.report && uC2.report.qi === 240, '判待的小札被认领成 report（set() 会整份替换，必须显式搬运）', uC2.report)
  ck(!('pendingReport' in uC2), 'pendingReport 已被消费掉', Object.keys(uC2))
  ck(uC2.totalQi === 240, '累计保留、没被翻倍', uC2.totalQi)

  /* ---------- 6. 满房顺延 ---------- */
  console.log('\n===== 15. 一间房满 8 人就顺延下一间 =====')
  // 先记下 25 号第一间房已经有几个人（前面 oA/oB/oC 已经在里面了）
  const before = roomDoc('2026-11-25#1').seats.length
  const seatsBefore = [...coll('rooms').values()]
    .filter(x => x.date === '2026-11-25')
    .reduce((n, x) => n + x.seats.length, 0)

  for (let i = 0; i < 8; i++) {
    as('oFill' + i)
    await call(roomFn, { action: 'join' })
  }

  const rooms1 = [...coll('rooms').values()].filter(x => x.date === '2026-11-25')
  const totalAfter = rooms1.reduce((n, x) => n + x.seats.length, 0)
  ck(totalAfter === seatsBefore + 8, '8 个人都坐下了，没丢人', [seatsBefore, totalAfter])
  ck(rooms1.every(x => x.seats.length <= 8), '每间房都不超过 8 人', rooms1.map(x => x.seats.length))
  ck(roomDoc('2026-11-25#1').seats.length === 8, '第一间房坐满后就不再塞', roomDoc('2026-11-25#1').seats.length)
  ck(rooms1.length >= 2, '溢出的人开出了第二间房', rooms1.map(x => x._id))
  ck(userDoc('oFill7').roomId !== '2026-11-25#1', '最后进去的人确实在第二间', userDoc('oFill7').roomId)
  // 满房时不能把两个人放在同一个 slot
  const slotsOk = rooms1.every(x => {
    const set = new Set(x.seats.map(s => s.slot))
    return set.size === x.seats.length
  })
  ck(slotsOk, '同房间内槽位不重复（事务占座生效）')
  ck(before <= 8, '前置数据合法', before)

  console.log('\n===== 16. 跨天不跨炷 =====')
  as('oA')
  await call(incenseFn, { action: 'start', type: 'long' })
  now = Date.UTC(2026, 10, 26, 1, 0, 0)   // 烧到一半过夜
  r = await call(incenseFn, { action: 'finish' })
  ck(!r.ok && r.reason === 'stale', '昨天的香今天不算（stale）', r.reason)
  r = await call(roomFn, { action: 'state' })
  ck(r.ok && userDoc('oA').day === '2026-11-26', '但房间正常翻篇', userDoc('oA').day)

  /* ---------- 7. 烧完没来收，再点新香 ---------- */
  console.log('\n===== 17. 烧完了但没点收香，直接点下一炷 =====')
  as('oD')
  await call(roomFn, { action: 'join' })
  const seatD = () => roomDoc(userDoc('oD').roomId).seats.find(s => s.openid === 'oD')
  const qiD0 = userDoc('oD').dailyQi

  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(26)                        // 烧完了，但用户没回来点「收香」
  ck(seatD().state === 'burning' && seatD().qi === 0, '席位上还挂着上一炷，qi 还没入账', [seatD().state, seatD().qi])

  r = await call(incenseFn, { action: 'start', type: 'short' })
  ck(r.ok, '新的一炷能点', r.reason)
  ck(userDoc('oD').dailyQi === qiD0 + 100, '上一炷被补结算了（25 分钟没白烧）', userDoc('oD').dailyQi)
  ck(userDoc('oD').minutes === 25 && userDoc('oD').sticks === 1, '分钟/炷数也补上了', [userDoc('oD').minutes, userDoc('oD').sticks])
  ck(seatD().type === 'short' && seatD().qi === 100, '新香正常开始，qi 保留', [seatD().type, seatD().qi])

  console.log('\n===== 18. 每日上限 150 分钟 =====')
  as('oE')
  await call(roomFn, { action: 'join' })
  // 连烧 6 炷标准香 = 150 分钟
  for (let i = 0; i < 6; i++) {
    const s = await call(incenseFn, { action: 'start', type: 'normal' })
    ck(i < 6 ? s.ok : !s.ok, `第 ${i + 1} 炷 start 成功`, s.reason)
    minutes(25)
    await call(incenseFn, { action: 'finish' })
  }
  ck(userDoc('oE').minutes === 150, '累计 150 分钟', userDoc('oE').minutes)
  ck(userDoc('oE').dailyQi === 600, '6 炷 × 100 = 600 清气', userDoc('oE').dailyQi)
  r = await call(incenseFn, { action: 'start', type: 'short' })
  ck(!r.ok && r.reason === 'cap', '到上限后不许再点', r.reason)

  console.log('\n===== 19. 上限边缘：只剩 10 分钟时按比例给 =====')
  as('oF')
  await call(roomFn, { action: 'join' })
  // 直接改库到 140 分钟，再烧一炷 25 分钟
  const uF = userDoc('oF')
  uF.minutes = 140
  uF.dailyQi = 560
  uF.totalQi = 560
  coll('users').set('oF', uF)
  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(25)
  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.capped === true, '标记为「被上限截断」', r.capped)
  ck(r.gain === 40, '只记 10 分钟 → 100 × 10/25 = 40 清气', r.gain)
  ck(userDoc('oF').minutes === 165, '真实分钟数照记（165）', userDoc('oF').minutes)

  /* ---------- 8. 规模：房间无限、8 人一间 ---------- */
  console.log('\n===== 20. 200 人同一天进场 → 25 间房，每间正好 8 人 =====')
  now = Date.UTC(2026, 10, 26, 16, 0, 0)      // +8 的 27 号 00:00
  const d27 = '2026-11-27'
  let joined27 = 0
  for (let i = 1; i <= 200; i++) {
    as('s_' + i)
    const rr = await call(roomFn, { action: 'join' })
    if (rr.ok) joined27++
  }
  const rooms27 = () => [...coll('rooms').values()].filter(x => x.date === d27).sort((a, b) => a.no - b.no)
  ck(joined27 === 200, '200 人全部进场（没有「12 间房」的硬上限）', joined27)
  ck(rooms27().length === 25, '开出 25 间房（200 / 8）', rooms27().length)
  ck(rooms27().every(x => x.seats.length === 8), '每间正好 8 人', rooms27().map(x => x.seats.length))
  ck(rooms27().every((x, i) => x.no === i + 1), '房号从 1 连续，不跳号', rooms27().map(x => x.no))
  ck(rooms27().every(x => new Set(x.seats.map(s => s.slot)).size === x.seats.length), '每间房槽位不重复')
  const openids27 = rooms27().reduce((a, x) => a.concat(x.seats.map(s => s.openid)), [])
  ck(new Set(openids27).size === 200, '一个人只占一个座', new Set(openids27).size)

  console.log('\n===== 21. 房间全满时，homeNo=1 的老用户也进得来 =====')
  // 模拟「昨天来过、老位置在 1 号房、今天房间已被别人坐满」的回流用户
  coll('users').set('veteran', {
    name: '旧客', avatarId: 0, totalQi: 500, day: d27,
    dailyQi: 0, minutes: 0, sticks: 0, roomId: null, slot: 3, homeNo: 1, lastActiveAt: 0
  })
  as('veteran')
  r = await call(roomFn, { action: 'join' })
  ck(r.ok, '老用户进得来（不再被 homeNo 锁在 1~12 号里）', { ok: r.ok, reason: r.reason })
  ck(userDoc('veteran').roomId === d27 + '#26', '落在第 26 间（新房）', userDoc('veteran').roomId)

  console.log('\n===== 22. 有房间空出席位时，先补空位、不开新房 =====')
  // 5 号房走掉一个人 → 多出一个空位
  const r5 = roomDoc(d27 + '#5')
  r5.seats = r5.seats.filter((s, i) => i > 0)
  coll('rooms').set(d27 + '#5', r5)
  const roomsBefore = rooms27().length
  as('latecomer')
  await call(roomFn, { action: 'join' })
  ck(userDoc('latecomer').roomId === d27 + '#5', '补进 5 号房的空位', userDoc('latecomer').roomId)
  ck(rooms27().length === roomsBefore, '没有多开一间房', [roomsBefore, rooms27().length])
  ck(roomDoc(d27 + '#5').seats.length === 8, '5 号房重新坐满 8 人', roomDoc(d27 + '#5').seats.length)

  /* ---------- 9. 座位租约（离开判定） ---------- */
  console.log('\n===== 23. 焚香中零请求 28 分钟，座位不能被释放 =====')
  now = Date.UTC(2026, 10, 27, 16, 10, 0)     // +8 的 28 号 00:10
  as('burner')
  await call(roomFn, { action: 'join' })
  const burnerRoom = userDoc('burner').roomId
  const burnerSlot = userDoc('burner').slot
  await call(incenseFn, { action: 'start', type: 'normal' })   // 25 分钟
  minutes(28)                                                  // 香尽 3 分钟，仍在宽限内
  r = await call(roomFn, { action: 'state' })
  ck(r.ok && me(r.snapshot).length === 1, '香尽 3 分钟内还在座（等他回来收香）', r.ok ? r.snapshot.realCount : r.reason)
  ck(userDoc('burner').roomId === burnerRoom && userDoc('burner').slot === burnerSlot, '没有换房换座')
  ck(!!roomDoc(burnerRoom).seats.find(s => s.openid === 'burner'), '座位记录还在 seats 里')

  console.log('\n===== 24. 静坐 11 分钟无请求 → 让位；25. 重坐 qi 不归零 =====')
  now = Date.UTC(2026, 10, 28, 16, 10, 0)     // +8 的 29 号 00:10
  const d29 = '2026-11-29'
  const sitters = ['sitter']
  for (let i = 0; i < 7; i++) sitters.push('sit' + i)
  for (const id of sitters) { as(id); await call(roomFn, { action: 'join' }) }
  ck(roomDoc(d29 + '#1').seats.length === 8, '8 人坐满 1 号房', roomDoc(d29 + '#1').seats.length)
  ck([...coll('rooms').values()].filter(x => x.date === d29).length === 1, '只开了一间房')

  // sitter 先烧一炷短香，拿到 60 清气，然后「锁屏走人」
  as('sitter')
  await call(incenseFn, { action: 'start', type: 'short' })
  minutes(15)
  await call(incenseFn, { action: 'finish' })
  ck(userDoc('sitter').dailyQi === 60, 'sitter 当日 60 清气', userDoc('sitter').dailyQi)

  minutes(3)                                   // 其余 7 人轮询续约（超过 5 分钟节流阈值）
  for (let i = 0; i < 7; i++) { as('sit' + i); await call(roomFn, { action: 'state' }) }
  minutes(8)                                   // sitter 累计 11 分钟没请求 → 租约到期
  as('newcomer')
  r = await call(roomFn, { action: 'join' })
  ck(r.ok && userDoc('newcomer').roomId === d29 + '#1', '新人坐进 1 号房（死席让位），没有开新房', userDoc('newcomer').roomId)
  ck([...coll('rooms').values()].filter(x => x.date === d29).length === 1, '房间数没有增加')
  const seats29 = roomDoc(d29 + '#1').seats
  ck(!seats29.find(s => s.openid === 'sitter'), 'sitter 已从 seats 移出')
  const past29 = roomDoc(d29 + '#1').past || []
  ck(!!past29.find(s => s.openid === 'sitter' && s.releasedAt), 'sitter 的记录进了 past（保留 qi 与 startAt）', past29.length)
  ck(seats29.length === 8, '1 号房仍是 8 席', seats29.length)

  as('sitter')
  r = await call(roomFn, { action: 'join' })
  const reRoom = userDoc('sitter').roomId
  const reSeat = roomDoc(reRoom).seats.find(s => s.openid === 'sitter')
  ck(r.ok && !!reSeat, '被释放的人重新入座（房间已满 → 顺延到下一间）', reRoom)
  ck(reSeat && reSeat.qi === 60, '重坐后席位清气 = 当日累计（不是 0）', reSeat && reSeat.qi)
  ck(me(r.snapshot).length === 1, '快照里只有自己是「我」')

  console.log('\n===== 26. 香尽超过宽限：座位留着（暂离），补结算并留凭据 =====')
  now = Date.UTC(2026, 10, 29, 16, 10, 0)     // +8 的 30 号 00:10
  const d30 = '2026-11-30'
  as('gone')
  await call(roomFn, { action: 'join' })
  await call(incenseFn, { action: 'start', type: 'normal' })   // 25 分钟
  minutes(41)                                                  // 香尽 16 分钟：超过 15 分钟宽限
  as('probe')
  await call(roomFn, { action: 'join' })                       // 房里有真空槽：不去打扰暂离的人
  const seats30 = () => (roomDoc(d30 + '#1').seats || [])
  ck(!!seats30().find(s => s.openid === 'gone'), 'gone 的座位还留着（过期不等于被赶走）')
  ck(!(roomDoc(d30 + '#1').past || []).find(s => s.openid === 'gone'), '也没有被搬进 past')
  ck(userDoc('gone').dailyQi === 0, '补结算之前，gone 一分没拿到', userDoc('gone').dailyQi)

  let sw = await ops(incenseFn, { action: 'sweep' })
  ck(sw && sw.settled >= 1, 'sweep 补结算了 1 炷', sw)
  ck(userDoc('gone').dailyQi === 100 && userDoc('gone').sticks === 1, 'gone 的 25 分钟没有白烧', [userDoc('gone').dailyQi, userDoc('gone').sticks])
  const still30 = seats30().find(s => s.openid === 'gone')
  ck(!!still30 && still30.state === 'idle', '结算完座位还在原地（keepDead，不搬 past）', still30 && still30.state)
  ck(still30 && still30.qi === 100, '席位清气也补上了（供排名/审计）', still30 && still30.qi)
  ck(still30 && still30.lastSeenAt !== now, '结算时没刷 lastSeenAt（否则死席复活 10 分钟）')
  ck(!!userDoc('gone').pendingGain, '留了一张到账凭据（他回来时才有东西可告诉）', userDoc('gone').pendingGain)

  as('gone')
  r = await call(roomFn, { action: 'join' })
  ck(r.notice && r.notice.qi === 100, '回来的响应里带上「刚才那炷已入账」', r.notice)
  ck(!userDoc('gone').pendingGain, '凭据带一次就清掉（不会每次进房都弹）')
  r = await call(roomFn, { action: 'join' })
  ck(!r.notice, '第二次进房不再提示')

  sw = await ops(incenseFn, { action: 'sweep' })
  ck(sw && sw.settled === 0 && userDoc('gone').dailyQi === 100, '再扫一次不会重复加分', sw)

  console.log('\n===== 27. 定时冻结：23:40 就没请求的人也要有名次 =====')
  // 给 probe 一个最高的清气，同时把 lastSeenAt 拨到 3 小时前。
  // 若冻结时按「23:59 还活着」筛人，probe 会被当成道友，rankByUid 里没有他 →
  // 名次只能落到兜底的 8；按「当天在座过」算才是 1。
  const probe = userDoc('probe')
  probe.lastSeenAt = Date.now() - 3 * 3600 * 1000
  probe.dailyQi = 9999
  probe.totalQi = 9999
  coll('users').set('probe', probe)
  const pr = roomDoc(userDoc('probe').roomId)
  pr.seats = pr.seats.map(s => (s.openid === 'probe' ? Object.assign({}, s, { qi: 9999 }) : s))
  coll('rooms').set(pr._id, pr)

  const st = await ops(settleFn, { action: 'settleNow', date: d30 })
  ck(st && st.settledRooms >= 1, '冻结跑了', st)
  const p30 = userDoc('probe').pendingReport
  ck(!!p30 && p30.date === d30, '小札已写', p30)
  ck(p30 && p30.rank === 1, '名次按「当天在座过」算（不是按 23:59 是否还活着）', p30 && p30.rank)

  console.log('\n===== 28. 释放后换到别的房才回来，那炷香仍然补得到 =====')
  now = Date.UTC(2026, 10, 30, 16, 10, 0)     // +8 的 12 月 1 日 00:10
  const d01 = '2026-12-01'
  as('wander')
  await call(roomFn, { action: 'join' })
  const wanderOld = userDoc('wander').roomId
  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(41)                                  // 香尽 16 分钟：超过宽限，但还没人触发释放

  // 后面来的人一 join 就会顺手把他释放掉；灌满 8 人才会把后来的人也挤走
  for (let i = 0; i < 8; i++) { as('x' + i); await call(roomFn, { action: 'join' }) }
  ck(!!(roomDoc(d01 + '#1').past || []).find(s => s.openid === 'wander'), 'wander 已在 1 号房的 past 里')
  ck(roomDoc(d01 + '#1').seats.length === 8, '1 号房被 8 个人坐满', roomDoc(d01 + '#1').seats.length)

  as('wander')
  r = await call(roomFn, { action: 'join' })   // 1 号房满了 → 只能去 2 号房
  ck(r.ok && userDoc('wander').roomId !== wanderOld, 'wander 回来只能换房', userDoc('wander').roomId)
  ck(userDoc('wander').orphanRoom === wanderOld, '旧房间被记在 orphanRoom 上')

  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.gain === 100, '收香时顺着 orphanRoom 找到了旧房那条记录', r.gain)
  ck(userDoc('wander').dailyQi === 100, '那 25 分钟入账了', userDoc('wander').dailyQi)

  /* ---------- 9. 跨子时 ---------- */
  console.log('\n===== 29. 烧不完的跨天香，开始就不许点 =====')
  now = Date.UTC(2026, 11, 2, 15, 35, 0)        // +8 的 12 月 2 日 23:35
  as('late')
  await call(roomFn, { action: 'join' })
  r = await call(incenseFn, { action: 'start', type: 'normal' })
  ck(!r.ok && r.reason === 'crossday', '23:35 点标准香被拒（会烧到次日 00:00）', r.reason)
  r = await call(incenseFn, { action: 'start', type: 'long' })
  ck(!r.ok && r.reason === 'crossday', '23:35 点长香同样被拒', r.reason)

  now = Date.UTC(2026, 11, 2, 15, 44, 59)       // 23:44:59
  r = await call(incenseFn, { action: 'start', type: 'short' })
  ck(r.ok, '23:44:59 还能点短香（正好 23:59:59 燃尽）', r.reason)
  minutes(15)
  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.gain === 60 && r.qiGain === 0, '22 点后只影响榜单：累计 +60、进榜 0', [r.gain, r.qiGain])
  ck(userDoc('late').totalQi === 60 && userDoc('late').dailyQi === 0, '总修为加了，今日清气没加', [userDoc('late').totalQi, userDoc('late').dailyQi])

  console.log('\n===== 30. 21:25 燃尽、00:12 才回来收香：算昨天，补进小札 =====')
  now = Date.UTC(2026, 11, 3, 13, 0, 0)         // +8 的 12 月 3 日 21:00
  const d03 = '2026-12-03'
  as('nightowl')
  await call(roomFn, { action: 'join' })
  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(25)                                    // 21:25 燃尽，人锁屏走了
  ck(userDoc('nightowl').dailyQi === 0, '还没收香，先不入账')

  now = Date.UTC(2026, 11, 3, 16, 5, 0)         // 次日 00:05，定时结算
  await ops(settleFn, { action: 'settleNow', date: d03 })
  ck(!!userDoc('nightowl').pendingReport && userDoc('nightowl').pendingReport.qi === 0,
    '小札此刻还看不到这一炷', userDoc('nightowl').pendingReport)

  minutes(7)                                     // 00:12 用户打开小程序
  r = await call(roomFn, { action: 'join' })
  ck(r.ok && userDoc('nightowl').day === '2026-12-04', '房间翻到今天（座位是新房间的）', userDoc('nightowl').day)
  ck(userDoc('nightowl').report && userDoc('nightowl').report.qi === 0, '小札搬到 report，还是 0')

  r = await call(incenseFn, { action: 'finish' })
  ck(r.ok && r.gain === 100, '昨天燃尽的那炷补得回来（以前是静默 0）', [r.gain, r.qiGain])
  ck(userDoc('nightowl').report.qi === 100, '小札清气补上了', userDoc('nightowl').report)
  ck(userDoc('nightowl').report.minutes === 25 && userDoc('nightowl').report.sticks === 1,
    '小札的分钟 / 炷数也补上了', userDoc('nightowl').report)
  ck(userDoc('nightowl').totalQi === 100, '累计修为照加', userDoc('nightowl').totalQi)
  ck(userDoc('nightowl').dailyQi === 0 && userDoc('nightowl').minutes === 0,
    '今天的账一个都没被污染', [userDoc('nightowl').dailyQi, userDoc('nightowl').minutes])

  console.log('\n===== 31. sweep：补昨天的账 + 清跨天燃烧的残留 =====')
  now = Date.UTC(2026, 11, 4, 15, 0, 0)         // +8 的 12 月 4 日 23:00
  const d04 = '2026-12-04'
  as('swept')
  await call(roomFn, { action: 'join' })
  const room04 = userDoc('swept').roomId
  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(26)                                    // 23:26 香尽，人再没回来

  // 手工把他的座位搬进 past（等价于后面来的人占座时触发的懒释放），
  // 再塞一条「跨天燃烧」的历史脏数据
  const rm4 = roomDoc(room04)
  rm4.past = (rm4.past || []).concat(
    (rm4.seats || []).filter(s => s.openid === 'swept').map(s => Object.assign({}, s, { releasedAt: now }))
  )
  rm4.seats = (rm4.seats || []).filter(s => s.openid !== 'swept').concat([{
    slot: 7, openid: 'legacy', name: '旧客', avatarId: 0, qi: 0,
    state: 'burning', type: 'normal', totalSec: 1500,
    startAt: Date.UTC(2026, 11, 4, 15, 59, 50),   // 23:59:50 点火，烧到次日 00:24:50
    endAt: Date.UTC(2026, 11, 4, 16, 24, 50),
    lastSettledStartAt: 0
  }])
  coll('rooms').set(room04, rm4)

  now = Date.UTC(2026, 11, 4, 16, 30, 0)        // 次日 00:30（脏数据那条 00:24:50 才烧完）
  const swp = await ops(incenseFn, { action: 'sweep' })
  ck(swp.dates.length === 2 && swp.dates[1] === d04, 'sweep 同时扫今天和昨天', swp.dates)
  ck(swp.settled >= 1, '昨天燃尽、没人收的那炷被补结算', swp)
  ck(swp.voided >= 1, '跨天燃烧的残留被作废（不留 burning 尸体）', swp)
  ck(userDoc('swept').totalQi === 100, '补结算真的入了账（累计 +100）', userDoc('swept').totalQi)
  const legacy = (roomDoc(room04).seats || []).find(s => s.openid === 'legacy')
  ck(legacy && legacy.state === 'idle' && legacy.startAt === 0 && legacy.lastSettledStartAt > 0,
    '残留被标成「已结算但没分」，不会再被反复扫', legacy && { state: legacy.state, startAt: legacy.startAt, key: legacy.lastSettledStartAt })

  now = Date.UTC(2026, 11, 4, 23, 30, 0)        // 次日 07:30，超过 6 小时窗口
  const sw2 = await ops(incenseFn, { action: 'sweep' })
  ck(sw2.dates.length === 1, '子时后 6 小时一过就不再扫昨天（省读额度）', sw2.dates)

  console.log('\n===== 32. 被挤进 past 的人也要有小札和名次 =====')
  now = Date.UTC(2026, 11, 5, 13, 0, 0)         // +8 的 12 月 5 日 21:00
  const d05 = '2026-12-05'
  as('ghosty')
  await call(roomFn, { action: 'join' })
  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(25)
  await call(incenseFn, { action: 'finish' })
  ck(userDoc('ghosty').dailyQi === 100, '先拿到 100 清气', userDoc('ghosty').dailyQi)

  minutes(11)                                    // 静坐超时 → 再有人来就会被顶掉
  for (let i = 0; i < 8; i++) { as('g' + i); await call(roomFn, { action: 'join' }) }
  ck(!!(roomDoc(d05 + '#1').past || []).find(s => s.openid === 'ghosty'), 'ghosty 的记录进了 past', (roomDoc(d05 + '#1').past || []).length)

  now = Date.UTC(2026, 11, 5, 16, 0, 30)        // 次日 00:00:30，g0 先回来看了一眼
  as('g0')
  r = await call(roomFn, { action: 'join' })
  ck(r.ok && userDoc('g0').day === '2026-12-06', 'g0 已经跨天（rollover 走在小札前面）', userDoc('g0').day)

  now = Date.UTC(2026, 11, 5, 16, 5, 0)         // 00:05 定时结算
  await ops(settleFn, { action: 'settleNow', date: d05 })
  const pg = userDoc('ghosty').pendingReport
  ck(!!pg && pg.date === d05, '被挤走的人也有小札（以前是 undefined）', pg)
  ck(pg && pg.qi === 100 && pg.rank >= 1 && pg.rank <= 8, '小札的清气 / 名次都对', pg)
  ck(!userDoc('g0').pendingReport && userDoc('g0').report && userDoc('g0').report.date === d05,
    '已跨天的人不写 pendingReport（日期对不上，还会写坏 lastRank）', userDoc('g0').pendingReport)
  ck(userDoc('g0').report.rank >= 1 && userDoc('g0').report.rank <= 8, '但小札名次被补正了', userDoc('g0').report)

  console.log('\n===== 33. 运维入口：带 OPENID 一律拒绝（小程序端能直接打这两个函数） =====')
  now = Date.UTC(2026, 11, 7, 2, 0, 0)          // 12-07 10:00
  as('z1')
  await call(roomFn, { action: 'join' })
  const badSweep = await call(incenseFn, { action: 'sweep' })
  const badSettle = await call(settleFn, { action: 'settleNow', date: '2026-12-07' })
  ck(!badSweep.ok && badSweep.reason === 'forbidden', '用户端调 sweep 被拒', badSweep.reason)
  ck(!badSettle.ok && badSettle.reason === 'forbidden', '用户端调 settleNow 被拒', badSettle.reason)
  ck(!roomDoc(userDoc('z1').roomId).settled, '今天的房间没有被提前冻结（不可逆的那个口子堵上了）')
  const okSweep = await ops(incenseFn, { action: 'sweep' })
  ck(okSweep && okSweep.dates && okSweep.dates.length >= 1, '无 OPENID（控制台/定时器）照常能跑 sweep', okSweep.dates)
  const okSettle = await ops(settleFn, { action: 'settleNow', date: '2026-11-01' })
  ck(okSettle && typeof okSettle.settledRooms === 'number', '无 OPENID 照常能跑 settleNow', okSettle)

  console.log('\n===== 34. 白天燃尽、人走了、当天再没人进这间房（以前永远不结算） =====')
  now = Date.UTC(2026, 11, 8, 2, 0, 0)          // 12-08 10:00
  as('solo')
  await call(roomFn, { action: 'join' })
  const soloRoom = userDoc('solo').roomId
  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(25)                                    // 10:25 燃尽
  minutes(10)                                    // 10:35 还在 15 分钟宽限里
  const swGrace = await ops(incenseFn, { action: 'sweep' })
  ck(swGrace.settled === 0 && userDoc('solo').totalQi === 0,
    '宽限内不抢：留给本人点收香（否则他会看到 +0 清气）', [swGrace.settled, userDoc('solo').totalQi])
  minutes(10)                                    // 10:45 过租约
  const swDead = await ops(incenseFn, { action: 'sweep' })
  ck(swDead.settled === 1, '过了租约就兜底结算（没有第二个人进这间房也照样结）', swDead)
  ck(userDoc('solo').totalQi === 100 && userDoc('solo').minutes === 25,
    '那 25 分钟入账了', [userDoc('solo').totalQi, userDoc('solo').minutes])
  const soloAfter = roomDoc(soloRoom)
  const soloSeatAfter = (soloAfter.seats || []).find(s => s.openid === 'solo')
  ck(!!soloSeatAfter && soloSeatAfter.state === 'idle' && soloSeatAfter.qi === 100,
    '结算完座位留在原地（暂离），不是被搬进 past', soloSeatAfter && [soloSeatAfter.state, soloSeatAfter.qi])
  ck(soloSeatAfter && soloSeatAfter.lastSeenAt !== now, '结算时没刷新 lastSeenAt（刷新会让死席复活 10 分钟）', soloSeatAfter && soloSeatAfter.lastSeenAt)
  ck(lib.seatAlive(soloSeatAfter, now) === false, '这条座位依旧是「不在场」（槽位随时可以让给真人）')
  const soloSnap = lib.materialize(soloAfter, now, null)
  ck(soloSnap.realCount === 1 && soloSnap.liveCount === 0,
    '快照里他还坐在那儿（暂离），但不算「在场真人」', [soloSnap.realCount, soloSnap.liveCount])
  ck(soloSnap.seats.some(s => s.away && s.tag === '暂离'), '标签是「暂离」')
  as('solo')
  r = await call(roomFn, { action: 'join' })
  const soloSeat = (roomDoc(userDoc('solo').roomId).seats || []).find(s => s.openid === 'solo')
  ck(r.ok && soloSeat && soloSeat.qi === 100, '本人回来重新入座，席位清气 = 当日累计（不清零）', soloSeat && soloSeat.qi)

  console.log('\n===== 35. 触发器必须覆盖子时（否则跨天补结算永远不会被跑到） =====')
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'cloudfunctions/incense/config.json'), 'utf8'))
  const cron = cfg.triggers[0].config.split(/\s+/)
  ck(cron[2] === '*', 'cron 的「时」字段是 *（旧值 6-23 会让 00:00~05:59 那几趟永不触发）', cfg.triggers[0].config)
  // 微信云开发一个云函数只允许一个定时触发器：sweepStale + notifyDue 两个会被拒，
  // 所以合并成单一每分钟 incenseTick，结算频率在代码里按分钟 0/30 控制。
  ck(cfg.triggers.length === 1, '只有一个定时触发器（微信限制），提醒与结算合并', cfg.triggers.length)
  ck(cron[1] === '*' && cron[0] === '0', '每分钟整点跑（提醒每分钟、结算每 30 分钟由代码控制）', cfg.triggers[0].config)
  ck(cfg.triggers[0].name === 'incenseTick', '触发器名为 incenseTick', cfg.triggers[0].name)
  // 跨天分支的条件只在子时后 6 小时内成立，所以「时」必须是 *
  const inWindow = t => t - lib.dayEnd(t - 86400000) <= 6 * 3600 * 1000
  ck(inWindow(Date.UTC(2026, 11, 8, 16, 0, 30)) && !inWindow(Date.UTC(2026, 11, 8, 22, 0, 30)),
    '跨天窗口只在 00:00~05:59 成立 —— 与「时=*」是配套的')

  console.log('\n===== 36. 00:05 已冻结的小札，00:30 补结算要跟着涨（P0-4） =====')
  now = Date.UTC(2026, 11, 9, 15, 30, 0)        // 12-09 23:30（22 点后 → 不计榜，但记时长）
  as('nighty')
  await call(roomFn, { action: 'join' })
  r = await call(incenseFn, { action: 'start', type: 'normal' })
  ck(r.ok, '23:30 点标准香（23:55 燃尽，不跨天）', r.reason || r.endAt)
  minutes(25)                                    // 23:55 燃尽，人没点收
  minutes(10)                                    // 00:05 定时冻结
  await ops(settleFn, { action: 'settleNow', date: '2026-12-09' })
  const frozen = userDoc('nighty').pendingReport
  ck(frozen && frozen.minutes === 0, '00:05 冻结时这一炷还不在账上（小札 0 分钟）', frozen)
  minutes(25)                                    // 00:30
  const swLate = await ops(incenseFn, { action: 'sweep' })
  ck(swLate.settled === 1, '00:30 的 sweep 把昨天的座位也扫了', swLate)
  const patched = userDoc('nighty').pendingReport
  ck(patched && patched.minutes === 25 && patched.sticks === 1,
    '已冻结的小札被补记（以前 totalQi 涨了、小札还是 0 分钟）', patched)
  ck(userDoc('nighty').totalQi === 100 && userDoc('nighty').dailyQi === 0,
    '累计 +100，今天的当日字段一点没污染', [userDoc('nighty').totalQi, userDoc('nighty').dailyQi])
  as('nighty')
  await call(roomFn, { action: 'join' })
  ck(userDoc('nighty').report && userDoc('nighty').report.minutes === 25,
    '次日小札显示 25 分钟 / 1 炷', userDoc('nighty').report)

  /* ---------- 10. P1：座位兜底 / 旧小札 / 心跳 / 第二趟冻结 / 超时 ---------- */
  console.log('\n===== 37. 座位被顶掉后直接点香：内部重新入座，不报「云深不知处」 =====')
  now = Date.UTC(2026, 11, 10, 2, 0, 0)          // 12-10 10:00
  const d10 = '2026-12-10'
  as('kick')
  await call(roomFn, { action: 'join' })
  await call(incenseFn, { action: 'start', type: 'short' })   // 15 分钟
  ck(userDoc('kick').roomId === d10 + '#1', 'kick 坐在 1 号房', userDoc('kick').roomId)
  for (let i = 0; i < 7; i++) { as('k' + i); await call(roomFn, { action: 'join' }) }
  ck(roomDoc(d10 + '#1').seats.length === 8, '1 号房坐满 8 人', roomDoc(d10 + '#1').seats.length)

  // 31 分钟：kick 的香 15 分钟燃尽 + 15 分钟宽限已过 → 座位判死。
  // 陪衬的 7 人直接把 lastSeenAt 拨到现在（等价于他们一直在轮询），
  // 这样只有 kick 那一个槽位是空的，测试盯的是「被顶掉」而不是「全房清空」。
  minutes(31)
  const rk = roomDoc(d10 + '#1')
  rk.seats = rk.seats.map(s => (s.openid === 'kick' ? s : Object.assign({}, s, { lastSeenAt: now })))
  coll('rooms').set(d10 + '#1', rk)

  as('thief')
  r = await call(roomFn, { action: 'join' })
  ck(r.ok && userDoc('thief').roomId === d10 + '#1', '后来的人坐进 kick 那个槽位', userDoc('thief').roomId)
  ck(!!(roomDoc(d10 + '#1').past || []).find(s => s.openid === 'kick'), 'kick 被搬进 past')

  as('kick')
  r = await call(incenseFn, { action: 'start', type: 'short' })
  ck(r.ok, '点香成功（以前回 noroom → toast「云深不知处」）', [r.ok, r.reason])
  ck(userDoc('kick').roomId === d10 + '#2', '被顶掉的座位不复用，顺延到新房', userDoc('kick').roomId)
  ck(userDoc('kick').dailyQi === 60, '旧座上那炷 15 分钟当场补结算（没等 30 分钟后的 sweep）', userDoc('kick').dailyQi)
  const kickSeat = (roomDoc(userDoc('kick').roomId).seats || []).find(s => s.openid === 'kick')
  ck(!!kickSeat && kickSeat.state === 'burning', '新座上已经在烧新的一炷', kickSeat && kickSeat.state)
  ck(!!kickSeat && kickSeat.qi === 60, '新席位清气 = 当日累计（不清零）', kickSeat && kickSeat.qi)

  console.log('\n===== 38. 隔几天回来：旧小札不再当「昨日」弹 =====')
  // 接第 36 组：nighty 的 report.date 是 12-09
  now = Date.UTC(2026, 11, 9, 16, 35, 0)         // 12-10 00:35，prevDay 仍是 12-09
  as('nighty')
  r = await call(settleFn, { action: 'report' })
  ck(r.ok && !!r.report, '昨日（12-09）的小札照常弹', r.report && r.report.minutes)

  now = Date.UTC(2026, 11, 13, 2, 0, 0)          // 12-13 10:00，跨了三天没进
  r = await call(settleFn, { action: 'report' })
  ck(r.ok && r.report === null, '旧日期的小札不弹（否则是在说「你昨天坐了 25 分钟」）', r.report)
  ck(userDoc('nighty').report && userDoc('nighty').report.date === '2026-12-09',
    '底层数据没被删（只是这次不给前端）', userDoc('nighty').report && userDoc('nighty').report.date)

  console.log('\n===== 39. 静坐心跳：5 分钟才落一次 =====')
  now = Date.UTC(2026, 11, 14, 2, 0, 0)          // 12-14 10:00
  as('beat')
  await call(roomFn, { action: 'join' })
  const beatRoom = userDoc('beat').roomId
  const seen = () => (roomDoc(beatRoom).seats || []).find(s => s.openid === 'beat')
  const seen0 = seen().lastSeenAt
  ck(seen0 === now, 'join 本身就落了一次时间戳', (seen0 - now) / 1000)

  minutes(4)
  await call(roomFn, { action: 'state' })
  ck(seen().lastSeenAt === seen0, '4 分钟：不写（100 人挂 10 小时从 2 万写降到 1.2 万）',
    (seen().lastSeenAt - seen0) / 60000)

  minutes(2)                                     // 累计 6 分钟
  await call(roomFn, { action: 'state' })
  ck(seen().lastSeenAt === now, '6 分钟：落一次', (seen().lastSeenAt - seen0) / 60000)
  ck(lib.seatAlive(seen(), now), '心跳后仍在 10 分钟租约内', lib.seatAlive(seen(), now))

  console.log('\n===== 40. 01:05 第二趟冻结：只补漏掉的房间，不重算已冻结的 =====')
  const scfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'cloudfunctions/settle/config.json'), 'utf8'))
  const retry = (scfg.triggers || []).find(t => t.name === 'dailySettleRetry')
  ck(!!retry && retry.type === 'timer', '配了第二个触发器 dailySettleRetry', (scfg.triggers || []).map(t => t.name))
  ck(!!retry && retry.config.split(/\s+/).slice(1, 3).join(' ') === '5 1', '第二趟在 01:05', retry && retry.config)

  now = Date.UTC(2026, 11, 14, 16, 10, 0)        // 12-15 00:10（定时器结算 12-14）
  const d14 = '2026-12-14'
  const mkSeat = (id, qi) => ({
    slot: 0, openid: id, name: id, avatarId: 0, qi,
    state: 'idle', type: 'normal', totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0
  })
  const mkUser = (id, qi, min, no) => ({
    name: id, avatarId: 0, totalQi: qi, day: d14, dailyQi: qi, minutes: min, sticks: Math.round(min / 25),
    roomId: d14 + '#' + no, slot: 0, homeNo: no, lastActiveAt: 0
  })
  coll('users').set('early1', mkUser('early1', 100, 25, 1))
  coll('users').set('early2', mkUser('early2', 200, 50, 2))
  coll('rooms').set(d14 + '#1', {
    _id: d14 + '#1', date: d14, no: 1, seats: [mkSeat('early1', 100)], past: [], settled: false, snapshot: null
  })
  coll('rooms').set(d14 + '#2', {
    _id: d14 + '#2', date: d14, no: 2, seats: [mkSeat('early2', 200)], past: [], settled: false, snapshot: null
  })

  const t1 = await call(settleFn, { Type: 'Timer' })     // 00:05
  ck(t1.settledRooms === 2, '00:05 结算了两间', t1)
  const frozen1 = clone(userDoc('early1').pendingReport)
  ck(frozen1 && frozen1.date === d14 && frozen1.minutes === 25, '早客的小札已冻结', frozen1)

  // 模拟 00:05 在这间房上超时：房没标 settled、人也没 pendingReport
  coll('users').set('slow1', mkUser('slow1', 180, 45, 3))
  coll('rooms').set(d14 + '#3', {
    _id: d14 + '#3', date: d14, no: 3, seats: [mkSeat('slow1', 180)], past: [], settled: false, snapshot: null
  })
  const t2 = await call(settleFn, { Type: 'Timer' })     // 01:05
  ck(t2.settledRooms === 1, '第二趟只补漏掉的那一间（已结算的整间跳过）', t2)
  const slowRep = userDoc('slow1').pendingReport
  ck(!!slowRep && slowRep.date === d14 && slowRep.minutes === 45, '漏掉的人补上了小札', slowRep)
  ck(JSON.stringify(userDoc('early1').pendingReport) === JSON.stringify(frozen1),
    '已冻结的小札没有被重算', userDoc('early1').pendingReport)

  console.log('\n===== 41. 云函数超时：默认 3 秒不够 join 的最坏路径 =====')
  for (const name of ['room', 'incense', 'settle']) {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'cloudfunctions/' + name + '/config.json'), 'utf8'))
    ck(typeof cfg.timeout === 'number' && cfg.timeout >= 10, name + ' 配了 timeout', cfg.timeout)
    ck(!!cfg.permissions, name + ' 有 permissions 段（上传时不会被重置成默认权限）')
  }

  console.log('\n===== 42. 心跳下标必须现取：不能顺手把别人的租约续了（P2-1） =====')
  // 复现：A 读房间时 seats = [B(死), A, C]；A 的这份快照还没写完，
  // 有人占了位 → claimSeat 把死掉的 B 摘掉 → 库里变成 [A, C]。
  // 按快照下标写 seats.1，落到库上是 C —— C 明明不在线，租约被凭空续了 10 分钟。
  now = Date.UTC(2026, 11, 19, 2, 0, 0)          // 12-19 10:00
  const hd = '2026-12-19'
  const hRoom = hd + '#1'
  const mkSeatRec = (id, slot, seenAt, st) => ({
    slot, openid: id, name: id, avatarId: 0, qi: 0, state: st || 'idle', type: 'normal',
    totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0,
    joinedAt: seenAt, lastSeenAt: seenAt
  })
  const mkUserRec = (id, slot) => ({
    name: id, avatarId: 0, totalQi: 0, day: hd, dailyQi: 0, minutes: 0, sticks: 0,
    roomId: hRoom, slot, homeNo: 1, lastActiveAt: now
  })
  coll('users').set('hbA', mkUserRec('hbA', 0))
  coll('users').set('hbC', mkUserRec('hbC', 1))
  coll('rooms').set(hRoom, {
    _id: hRoom, date: hd, no: 1,
    seats: [mkSeatRec('hbA', 0, now), mkSeatRec('hbC', 1, now - 60000)],
    past: [], settled: false, snapshot: null
  })

  minutes(6)      // A 的 lastSeenAt 已经超过 5 分钟，这次 state 会落心跳
  const cSeen0 = roomDoc(hRoom).seats.find(s => s.openid === 'hbC').lastSeenAt
  const stale = clone(roomDoc(hRoom))
  stale.seats.unshift(mkSeatRec('hbB', 7, now - 20 * 60000))   // 死席还在，A 的下标是 1
  staleRoomOnce = { id: hRoom, data: stale }

  as('hbA')
  const hbRes = await call(roomFn, { action: 'state' })
  ck(hbRes.ok, 'state 正常返回', hbRes.reason)
  const hbSeen = id => (roomDoc(hRoom).seats || []).find(s => s.openid === id)
  ck(hbSeen('hbA').lastSeenAt === now, '自己的租约续上了', (hbSeen('hbA').lastSeenAt - now) / 60000 + ' 分钟')
  ck(hbSeen('hbC').lastSeenAt === cSeen0, '别人的租约没被顺手续上',
    (hbSeen('hbC').lastSeenAt - cSeen0) / 60000 + ' 分钟')
  ck(roomDoc(hRoom).seats.length === 2 && roomDoc(hRoom).seats.every(s => typeof s.slot === 'number'),
    '没有写出没有 slot 的残座', roomDoc(hRoom).seats.length)

  // 历史脏数据兜底：残座（有 openid、没有 slot）下一次有人占座就该被清掉
  roomDoc(hRoom).seats.push({ openid: 'ghost', lastSeenAt: now })
  as('hbD')
  await call(roomFn, { action: 'join' })
  const afterGhost = roomDoc(hRoom).seats
  ck(!afterGhost.some(s => s.openid === 'ghost'), '残座被清掉了',
    afterGhost.map(s => s.openid))
  ck(afterGhost.every(s => typeof s.slot === 'number' && s.slot >= 0 && s.slot < 8),
    '留下的座位都有合法 slot', afterGhost.map(s => s.slot))

  console.log('\n===== 43. past 不能无限长：同一个人只留最新，未结算的必留（P2-2） =====')
  now = Date.UTC(2026, 11, 20, 2, 0, 0)          // 12-20 10:00
  const pd = '2026-12-20'
  const pRoom = pd + '#1'
  const settledRec = (id, st) => ({
    slot: 0, openid: id, name: id, avatarId: 0, qi: 0, state: 'idle', type: 'normal',
    totalSec: 0, startAt: st, endAt: st, lastSettledStartAt: st, releasedAt: st, lastSeenAt: st
  })
  const pendingRec = (id, st) => ({
    slot: 1, openid: id, name: id, avatarId: 0, qi: 0, state: 'burning', type: 'normal',
    totalSec: 0, startAt: st, endAt: st + 25 * 60000, lastSettledStartAt: 0,
    releasedAt: st, lastSeenAt: st
  })
  const many = []
  for (let i = 0; i < 30; i++) many.push(settledRec('churn', now - (30 - i) * 60000))
  many.push(pendingRec('bump', now - 60000))          // 烧了一半被顶掉，还没入账
  coll('rooms').set(pRoom, {
    _id: pRoom, date: pd, no: 1, seats: [], past: clone(many), settled: false, snapshot: null
  })
  as('newbie')
  await call(roomFn, { action: 'join' })
  const pastAfter = roomDoc(pRoom).past || []
  const churn = pastAfter.filter(s => s.openid === 'churn')
  ck(churn.length === 1, '同一个人被顶掉 30 次，只留 1 条', churn.length)
  ck(churn[0] && churn[0].startAt === many[29].startAt, '留的是最新那条（不是最早那勺）',
    churn[0] && (churn[0].startAt - many[29].startAt))
  ck(pastAfter.some(s => s.openid === 'bump' && lib.pendingOf(s)), '还没结算的那炷留下了（丢了就是白烧）')
  ck(pastAfter.length <= lib.PAST_MAX, 'past 有条数上限', pastAfter.length)

  console.log('\n===== 44. 冻结快照的 topQi 是榜首，不是 0 号槽位（P2-4） =====')
  now = Date.UTC(2026, 11, 21, 16, 5, 0)         // 12-22 00:05（结算 12-21）
  const qd = '2026-12-21'
  const qRoom = qd + '#1'
  coll('users').set('lowQi', {
    name: 'lowQi', avatarId: 0, totalQi: 0, day: qd, dailyQi: 0, minutes: 0, sticks: 0,
    roomId: qRoom, slot: 0, homeNo: 1, lastActiveAt: 0
  })
  coll('users').set('highQi', {
    name: 'highQi', avatarId: 0, totalQi: 5000, day: qd, dailyQi: 5000, minutes: 150, sticks: 6,
    roomId: qRoom, slot: 3, homeNo: 1, lastActiveAt: 0
  })
  coll('rooms').set(qRoom, {
    _id: qRoom, date: qd, no: 1,
    seats: [
      { slot: 0, openid: 'lowQi', name: 'lowQi', avatarId: 0, qi: 0, state: 'idle', type: 'normal', totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0, lastSeenAt: now },
      { slot: 3, openid: 'highQi', name: 'highQi', avatarId: 0, qi: 5000, state: 'idle', type: 'normal', totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0, lastSeenAt: now }
    ],
    past: [], settled: false, snapshot: null
  })
  const qs = await ops(settleFn, { Type: 'Timer' })
  ck(qs.settledRooms === 1, '只结算这一间', qs)
  const qsnap = roomDoc(qRoom).snapshot
  ck(qsnap && qsnap.topQi === 5000, 'topQi 取的是最高清气（3 号槽位那位）', qsnap && qsnap.topQi)
  ck(qsnap && qsnap.realCount === 2, 'realCount 照旧', qsnap && qsnap.realCount)

  console.log('\n===== 45. 房间归档：默认只预览，只删已结算的旧房（P2-6） =====')
  const oldOk = { _id: '2026-11-01#1', date: '2026-11-01', no: 1, seats: [], past: [], settled: true, snapshot: { date: '2026-11-01' } }
  const oldNot = { _id: '2026-11-02#1', date: '2026-11-02', no: 1, seats: [], past: [], settled: false, snapshot: null }
  coll('rooms').set(oldOk._id, clone(oldOk))
  coll('rooms').set(oldNot._id, clone(oldNot))

  as('someone')                                   // 普通用户身份
  const pForbidden = await call(roomFn, { action: 'purge', before: '2026-11-20' })
  ck(pForbidden.reason === 'forbidden', '带 OPENID 调 purge 被拒（删除不可逆）', pForbidden)

  const pPreview = await ops(roomFn, { action: 'purge', before: '2026-11-20' })
  ck(pPreview.ok && pPreview.dryRun === true, '默认 dryRun：只报数不删', pPreview)
  ck(pPreview.matched === 1 && pPreview.unsettled === 1, '1 间可删、1 间没结算（不动）', pPreview)
  ck(!!roomDoc(oldOk._id), '预览之后房间还在')

  const pBad = await ops(roomFn, { action: 'purge', before: '20261120' })
  ck(pBad.reason === 'bad-date', '日期格式不对直接拒', pBad)

  const pReal = await ops(roomFn, { action: 'purge', before: '2026-11-20', dryRun: false })
  ck(pReal.ok && pReal.deleted === 1, '真删了 1 间', pReal)
  ck(!roomDoc(oldOk._id), '已结算的旧房被删了')
  ck(!!roomDoc(oldNot._id), '没结算的旧房留着（等 settle 补跑）')
  ck(!!roomDoc(hRoom), '新房间一个没动', !!roomDoc(hRoom))

  console.log('\n===== 46. 租约到期不赶人：只有真人需要槽位时才挤掉最久没来的 =====')
  now = Date.UTC(2026, 11, 9, 2, 0, 0)          // 12-09 10:00
  const d46 = '2026-12-09'
  for (let i = 0; i < 8; i++) { as('m' + i); await call(roomFn, { action: 'join' }) }
  const r46 = () => roomDoc(d46 + '#1')
  ck((r46().seats || []).length === 8, '1 号房 8 席坐满', (r46().seats || []).length)

  // 只有 m0 不再请求：11 分钟后它租约到期，其余 7 人在 6 分钟时续过约
  minutes(6)
  for (let i = 1; i < 8; i++) { as('m' + i); await call(roomFn, { action: 'state' }) }
  minutes(5)
  const m0Slot = (r46().seats || []).find(s => s.openid === 'm0').slot

  // 别人眼里的房间：m0 还坐在那儿，只是标成暂离
  as('m1')
  const look = (await call(roomFn, { action: 'state' })).snapshot
  const m0Seat = look.seats.find(s => s.name === userDoc('m0').name)
  ck(m0Seat && m0Seat.away === true && m0Seat.tag === '暂离', '过期的人还在席上，标签「暂离」', m0Seat && m0Seat.tag)
  ck(look.realCount === 8 && look.liveCount === 7, '真人 8、在场 7（顶栏不会以为他还在）', [look.realCount, look.liveCount])
  ck(!!(r46().seats || []).find(s => s.openid === 'm0'), '座位记录没被搬走（不赶人）')

  // 8 个槽都占着，新人进来才挤掉最久没来的那个
  as('m8')
  const r8 = await call(roomFn, { action: 'join' })
  ck(r8.ok && userDoc('m8').roomId === d46 + '#1', '新人坐进 1 号房（没有另开一间）', userDoc('m8').roomId)
  ck(!(r46().seats || []).find(s => s.openid === 'm0'), 'm0 被挤掉（他是最久没来的）')
  ck(!!(r46().past || []).find(s => s.openid === 'm0' && s.releasedAt), '挤掉的人是搬进 past，不是删掉')
  ck((r46().seats || []).find(s => s.openid === 'm8').slot === m0Slot, '新人坐的正是腾出来的那个位置', m0Slot)

  // 被挤的人回来：房间已满，顺延到下一间，homeNo 跟着改
  as('m0')
  const back = await call(roomFn, { action: 'join' })
  ck(back.ok && userDoc('m0').roomId === d46 + '#2', '被挤掉的人回来顺延到 2 号房', userDoc('m0').roomId)
  ck(userDoc('m0').homeNo === 2, 'homeNo 也改到 2（以后默认回这间）', userDoc('m0').homeNo)

  console.log('\n===== 47. 名次只排真人：一个人一间房也拿金，道友不占名次 =====')
  // 1 号房是「地狱房」（8 个道友 22 点都在 444~496 分）。旧实现里 100 分的真人
  // 在第 8 席、无徽章；而且 22 点之后道友继续涨分，名次还会自己往下掉。
  // 用一个干净的日期：12-10 已经被第 37 组坐满了一间 8 人房
  now = Date.UTC(2027, 2, 8, 0, 0, 0)          // 03-08 08:00 (+8)
  const d47 = '2027-03-08'
  as('q1')
  const j47 = await call(roomFn, { action: 'join' })
  ck(j47.ok && userDoc('q1').roomId === d47 + '#1', '一个人进 1 号房（其余 7 席是道友）', userDoc('q1').roomId)

  await call(incenseFn, { action: 'start', type: 'normal' })
  minutes(25)
  const f47 = await call(incenseFn, { action: 'finish' })
  ck(f47.ok && f47.gain === 100, '烧满一炷标准香 = 100 分', f47.gain)

  const s47 = (await call(roomFn, { action: 'state' })).snapshot
  const mine47 = s47.seats.find(s => s.isSelf)
  const npc47 = s47.seats.filter(s => s.isNpc)
  ck(s47.realCount === 1 && s47.rankTotal === 1, '真人 1 人 → rankTotal 也是 1', [s47.realCount, s47.rankTotal])
  ck(npc47.length === 7 && npc47.every(s => s.rank === 0 && s.medal === ''),
    '7 个道友都不排名、不挂徽', npc47.map(s => s.rank + ':' + s.medal))
  // 7 个道友的清气要各不相同：以前同一间房的 goalMinutes 只差 14 分钟，
  // 7 席的 qi 几乎是同一个数，光环一片齐平。（「比我高也不影响名次」这条
  // 由 lib-test 的 M 组用「道友最强的那间房」覆盖，这里不绑死房号。）
  ck(new Set(npc47.map(s => s.qi)).size >= 5, '7 个道友的清气各不相同（实力散开了）', npc47.map(s => s.qi))
  ck(Math.max(...npc47.map(s => s.qi)) - Math.min(...npc47.map(s => s.qi)) >= 60,
    '道友之间的清气有明显高下（光环才有层次）', npc47.map(s => s.qi))
  ck(mine47.rank === 1 && mine47.medal === 'gold', '100 分在这间房也是第 1 席金叶', [mine47.rank, mine47.medal])

  // 22 点截榜后真人不再得分，道友的 qi 还在涨 —— 名次和徽章都不许变
  minutes(14 * 60 + 30)                        // → 22:30
  const s47b = (await call(roomFn, { action: 'state' })).snapshot
  const mine47b = s47b.seats.find(s => s.isSelf)
  ck(mine47b.qi === 100, '截榜后真人不再得分', mine47b.qi)
  ck(mine47b.rank === 1 && mine47b.medal === 'gold', '名次与徽章都不动（道友涨分跟我无关）',
    [mine47b.rank, mine47b.medal])

  // 冻结：settle 用 23:59 算，结果必须和 22:30 看到的一致
  now = Date.UTC(2027, 2, 8, 16, 5, 0)         // 03-09 00:05 (+8)
  const st47 = await call(settleFn, { Type: 'Timer' })
  ck(st47.settledRooms >= 1, '结算跑过至少一间房', st47.settledRooms)
  as('q1')
  await call(roomFn, { action: 'join' })
  const u47 = userDoc('q1')
  ck(u47.report && u47.report.rank === 1, '小札名次 = 22:30 看到的第 1（不再被道友顶掉）', u47.report && u47.report.rank)
  ck(u47.report && u47.report.seats === 1, '小札人数写 1（真人），不是 8', u47.report && u47.report.seats)

  /* ---------- 48. 燃尽提醒：订阅 / 去重 / 前后台分流 ---------- */
  console.log('\n===== 48. 燃尽提醒 =====')
  now = Date.UTC(2027, 2, 9, 2, 0, 0)   // 03-09 10:00 (+8)
  as('r1')
  await call(roomFn, { action: 'join' })
  const r48a = await call(incenseFn, { action: 'start', type: 'short' })
  ck(!!(r48a.ok && Number(r48a.startAt) > 0), '点香回传 startAt（提醒的去重键）', r48a && r48a.startAt)

  // 没订阅的炷，燃尽也不发
  minutes(16)
  let nr = await ops(incenseFn, { TriggerName: 'notifyDue', Type: 'Timer' })
  ck(nr.sent === 0 && sentMessages.length === 0, '没订阅不发订阅消息', [nr.sent, sentMessages.length])
  ck(nr.why && nr.why.noRemind >= 1, '诊断输出细跳过原因：未订阅被计入 why.noRemind', nr.why)

  // 订阅 + 后台 → 发一条
  as('r1')
  await call(incenseFn, { action: 'finish' })
  const qiBeforePush = Number(userDoc('r1').dailyQi) || 0
  const minBeforePush = Number(userDoc('r1').minutes) || 0
  const r48b = await call(incenseFn, { action: 'start', type: 'short' })
  const mk48 = await call(incenseFn, { action: 'remind', startAt: r48b.startAt, miniprogramState: 'trial' })
  ck(mk48.ok, '订阅上报成功（记下 startAt）', mk48)
  ck(userDoc('r1').miniprogramState === 'trial', '上报时记住小程序版本发版渠道', userDoc('r1').miniprogramState)
  await call(incenseFn, { action: 'presence', foreground: false, miniprogramState: 'trial' })
  minutes(16)
  nr = await ops(incenseFn, { TriggerName: 'notifyDue', Type: 'Timer' })
  ck(nr.sent === 1 && sentMessages.length === 1, '后台燃尽发一条订阅消息', [nr.sent, sentMessages.length])
  const msg48 = sentMessages[0]
  ck(msg48.templateId === 'RpS7PJgECfw7lAIdL2xsnh415rmWVengzaFm8Va_Ch4', '用的是「签到提醒」模板', msg48.templateId)
  ck(msg48.data.thing1.value.length <= 20 && !!msg48.data.thing1.value,
    'thing1 文案合法（20 字内）', msg48.data.thing1.value)
  ck(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(msg48.data.time48.value),
    'time48 是结束时间，格式正确', msg48.data.time48.value)
  ck(msg48.page === 'pages/room/room', '消息卡片跳回房间页', msg48.page)
  ck(msg48.miniprogramState === 'trial', '按用户版本下发（体验版收得到，不再写死 formal）', msg48.miniprogramState)

  // 推送 = 判定人不在前台，不会再回来点收香 → 当场替他结算。
  // 这条锁住真实反馈过的 bug：「收到订阅消息，但清气还是 0」。
  ck(nr.settledByPush === 1, '后台推送后当场结算这炷香', nr.settledByPush)
  ck((Number(userDoc('r1').dailyQi) || 0) > qiBeforePush,
    '收到推送时清气已入账（不用等 15 分钟宽限 + 30 分钟兜底）',
    [qiBeforePush, userDoc('r1').dailyQi])
  ck((Number(userDoc('r1').minutes) || 0) > minBeforePush,
    '静坐分钟同步入账', [minBeforePush, userDoc('r1').minutes])
  ck(!!userDoc('r1').pendingGain, '留下 pendingGain，回来提示「刚才那炷已入账」',
    userDoc('r1').pendingGain)

  // 同一炷再扫一次不重发
  nr = await ops(incenseFn, { TriggerName: 'notifyDue', Type: 'Timer' })
  ck(nr.sent === 0 && sentMessages.length === 1, '重复扫描不重发（notifiedStartAt 去重）', [nr.sent, sentMessages.length])

  // 订阅 + 前台 → 只占位，不发消息（提示音由页面本地播）
  as('r1')
  await call(incenseFn, { action: 'finish' })
  const r48c = await call(incenseFn, { action: 'start', type: 'short' })
  await call(incenseFn, { action: 'remind', startAt: r48c.startAt, miniprogramState: 'trial' })
  await call(incenseFn, { action: 'presence', foreground: true, miniprogramState: 'trial' })
  minutes(16)
  // 页面在前台时每 30 秒续一次心跳；否则燃尽时那条记录早过期，会被误判成后台
  await call(incenseFn, { action: 'presence', foreground: true, miniprogramState: 'trial' })
  nr = await ops(incenseFn, { TriggerName: 'notifyDue', Type: 'Timer' })
  ck(nr.sent === 0 && sentMessages.length === 1, '前台燃尽不发消息（本地提示音负责）', [nr.sent, sentMessages.length])
  ck(userDoc('r1').notifiedStartAt === r48c.startAt, '前台也写去重标记', userDoc('r1').notifiedStartAt)
  ck(userDoc('r1').presence && userDoc('r1').presence.trial && userDoc('r1').presence.trial.foreground === true,
    '前台状态按版本分开存（users.presence.trial）', userDoc('r1').presence)

  // 双开回归：模拟器（developer）一直报前台，真机（trial）已切后台。
  // 旧代码共用 users.foreground，会判成前台吞掉推送；隔离后按 trial 取，照常下发。
  as('r1')
  await call(incenseFn, { action: 'finish' })
  const r48d = await call(incenseFn, { action: 'start', type: 'short' })
  await call(incenseFn, { action: 'remind', startAt: r48d.startAt, miniprogramState: 'trial' })
  await call(incenseFn, { action: 'presence', foreground: true, miniprogramState: 'developer' })
  await call(incenseFn, { action: 'presence', foreground: false, miniprogramState: 'trial' })
  minutes(16)
  // 模拟器续心跳，始终只污染 developer 那一份
  await call(incenseFn, { action: 'presence', foreground: true, miniprogramState: 'developer' })
  nr = await ops(incenseFn, { TriggerName: 'notifyDue', Type: 'Timer' })
  ck(nr.sent === 1 && sentMessages.length === 2,
    '模拟器报前台不吞真机推送（按授权版本隔离）', [nr.sent, sentMessages.length])
  ck(!nr.why || nr.why.foreground === 0, '没有把这条误判成前台', nr.why)
  const dbg48 = await ops(incenseFn, { action: 'debugRemind' })
  const dbgU48 = dbg48.users && dbg48.users.find(u => u.openid === 'r1')
  ck(dbgU48 && dbgU48.presence && dbgU48.presence.foreground === false && dbgU48.presenceAll.developer.foreground === true,
    '诊断入口分别显示两个版本的前台状态', dbgU48 && dbgU48.presenceAll)

  /* ---------- 49. 改花名 ---------- */
  console.log('\n===== 49. 改花名：服务端校验 + 座位只存 id、快照读时注入 =====')
  as('oRename')
  rn = await call(roomFn, { action: 'join' })
  ck(rn.ok, '新用户进房', rn.reason)
  const renameRoomId = userDoc('oRename').roomId
  ck(!!userDoc('oRename').name, '入场时有服务端生成的花名', userDoc('oRename').name)

  rn = await call(roomFn, { action: 'rename', name: '青苔扫雪人' })
  ck(rn.ok && rn.name === '青苔扫雪人', '合法花名改成功', rn)
  ck(userDoc('oRename').name === '青苔扫雪人', 'users.name 已更新', userDoc('oRename').name)
  const renamedSeat = roomDoc(renameRoomId).seats.find(s => s.openid === 'oRename')
  ck(renamedSeat && renamedSeat.name === undefined && renamedSeat.avatarId === undefined,
    '座位不再冗余花名/头像，只留 openid 与香状态', renamedSeat)
  rn = await call(roomFn, { action: 'state' })
  const injected = rn.snapshot.seats.find(s => s.isSelf)
  ck(injected && injected.name === '青苔扫雪人', '快照里的名字从 users 读时注入', injected && injected.name)
  ck(injected && injected.avatar === lib.AVATARS[userDoc('oRename').avatarId],
    '快照头像同样来自 users', injected && injected.avatar)

  rn = await call(roomFn, { action: 'rename', name: '禅意客' })
  ck(!rn.ok && rn.reason === 'banned', '宗教禁用字被服务端拒绝', rn.reason)
  rn = await call(roomFn, { action: 'rename', name: '一' })
  ck(!rn.ok && rn.reason === 'short', '太短被拒', rn.reason)
  rn = await call(roomFn, { action: 'rename', name: '松下@客' })
  ck(!rn.ok && rn.reason === 'char', '特殊字符被拒', rn.reason)
  ck(userDoc('oRename').name === '青苔扫雪人', '被拒的改名没有写库', userDoc('oRename').name)

  as('oB')
  rn = await call(roomFn, { action: 'rename', name: '寒江煮雪人' })
  ck(rn.ok, '另一个用户改了别的名字', rn)
  as('oRename')
  rn = await call(roomFn, { action: 'rename', name: '寒江煮雪人' })
  ck(!rn.ok && rn.reason === 'duplicate', '重名被拒', rn.reason)

  rn = await call(roomFn, { action: 'rename', name: '青苔扫雪人' })
  ck(rn.ok && rn.unchanged, '改成当前名字是幂等的', rn)

  userBatchQueries = 0
  rn = await call(roomFn, { action: 'state' })
  ck(userBatchQueries === 1, 'state 只发一次批量查用户（不按座位逐个读）', userBatchQueries)
  ck(rn.snapshot.self && rn.snapshot.self.name === '青苔扫雪人',
    'snapshot.self 带出新名字（个人页取数口）', rn.snapshot.self && rn.snapshot.self.name)

  // 收香返回的快照走 incense 自己的 usersOf，也必须注入新名字（否则收完香名字会闪回旧的）
  await call(incenseFn, { action: 'start', type: 'short' })
  minutes(15)
  const ir = await call(incenseFn, { action: 'finish' })
  const irMe = ir.snapshot && ir.snapshot.seats.find(s => s.isSelf)
  ck(irMe && irMe.name === '青苔扫雪人', '收香快照的名字同样从 users 读时注入', irMe && irMe.name)

  /* ---------- 分享进房（全新的一天，独立造房，不碰前面的断言） ---------- */
  console.log('\n===== 50. 分享链接定向进房 =====')
  // 挑一个前面任何测试都没碰过的日子：1/2 号房必须干净，
  // 否则别的测试留下的 probe/gone 会占掉位子，挤占断言就数不对了。
  const shDay = '2027-06-01'
  now = Date.UTC(2027, 4, 31, 16, 0, 0)   // +8 的 6 月 1 日 00:00
  const shRoom = n => roomDoc(shDay + '#' + n)

  // 1 号房塞满 8 个活人，2 号房放 1 个人 —— 后面所有场景都在这两间里做
  for (let i = 1; i <= 8; i++) {
    as('share_r1_' + i)
    await call(roomFn, { action: 'join' })
  }
  as('share_r2_1')
  await call(roomFn, { action: 'join' })
  ck(userDoc('share_r2_1').roomId === shDay + '#2', '前置：2 号房有人', userDoc('share_r2_1').roomId)

  // A. 目标房不存在：带 wantNo 也不凭空造房，走正常分配
  as('share_new')
  r = await call(roomFn, { action: 'join', wantNo: 99 })
  ck(r.ok, '目标房不存在也能进（不报错）', r.reason)
  ck(!!userDoc('share_new').roomId, '新人拿到了一间房', userDoc('share_new').roomId)
  ck(!shRoom(99), '没有被野房号造出一间空房', !!shRoom(99))

  // B. 满房顺延：目标 1 号房 8 个活人 → 新人不能挤活人，去别的间
  as('share_full')
  r = await call(roomFn, { action: 'join', wantNo: 1 })
  ck(r.ok && userDoc('share_full').roomId !== shDay + '#1', '目标满房 → 顺延到别的间', userDoc('share_full').roomId)
  ck(shRoom(1).seats.filter(s => s.openid.indexOf('share_r1_') === 0).length === 8,
    '目标房 8 个活人一个没被挤掉', shRoom(1).seats.length)

  // C. 挤掉暂离者：把 1 号房一个人变成「租约过期」（静坐 10 分钟 + 1 秒）
  // claimSeat 会挑租约最早到期的暂离者顶掉，而不是拒绝进场
  const victim = shRoom(1).seats.find(s => s.openid === 'share_r1_3')
  const victimSlot = victim.slot
  const staleSeat = shRoom(1)
  staleSeat.seats = staleSeat.seats.map(s =>
    s.openid === 'share_r1_3' ? Object.assign({}, s, { lastSeenAt: now - (11 * 60 * 1000) }) : s)
  coll('rooms').set(shDay + '#1', staleSeat)
  as('share_kick')
  r = await call(roomFn, { action: 'join', wantNo: 1 })
  ck(r.ok && userDoc('share_kick').roomId === shDay + '#1', '目标房有人暂离 → 挤进去', userDoc('share_kick').roomId)
  ck(userDoc('share_kick').slot === victimSlot, '坐的正是被挤掉那个人的位子', [userDoc('share_kick').slot, victimSlot])
  ck(shRoom(1).seats.filter(s => !s.isNpc).length === 8, '挤完仍是 8 真人席', shRoom(1).seats.length)
  ck(!shRoom(1).seats.some(s => s.openid === 'share_r1_3'), '被挤的暂离者搬出了 seats', shRoom(1).seats.map(s => s.openid))
  ck(shRoom(1).past.some(s => s.openid === 'share_r1_3'), '被挤者搬进 past（没删，香还能结算）',
    shRoom(1).past.length)

  // D. 换房搬旧座：一个 2 号房的活人点 1 号房的分享，旧房不能同时留着他
  // 先再放出一个暂离空位（C 段挤掉的那位已被 share_kick 补上，房间又满了）
  const dStale = shRoom(1)
  dStale.seats = dStale.seats.map(s =>
    s.openid === 'share_r1_7' ? Object.assign({}, s, { lastSeenAt: now - (11 * 60 * 1000) }) : s)
  coll('rooms').set(shDay + '#1', dStale)
  as('share_r2_1')
  r = await call(roomFn, { action: 'join', wantNo: 1 })
  ck(r.ok && userDoc('share_r2_1').roomId === shDay + '#1', '换房成功（1 号房刚空出一个位子）', userDoc('share_r2_1').roomId)
  ck(userDoc('share_r2_1').orphanRoom === shDay + '#2', '记下旧房，香结算找得到', userDoc('share_r2_1').orphanRoom)
  ck(!shRoom(2).seats.some(s => s.openid === 'share_r2_1'), '旧房的旧座已搬走（不两间房都显示我）',
    shRoom(2).seats.map(s => s.openid))
  ck(shRoom(2).past.some(s => s.openid === 'share_r2_1'), '旧座进了 past 而不是删掉', shRoom(2).past.length)

  // E. 焚香中不换房：点着香的人点分享，服务端守住原座
  as('share_burn')
  await call(roomFn, { action: 'join' })
  const burnRoom = userDoc('share_burn').roomId
  await call(incenseFn, { action: 'start', type: 'normal' })
  r = await call(roomFn, { action: 'join', wantNo: 1 })
  ck(r.ok && r.snapshot.shareKeptSeat === true, '焚香中点分享 → 标记守住原座', r.snapshot.shareKeptSeat)
  ck(userDoc('share_burn').roomId === burnRoom, '仍留在原来的房（香没丢）', [userDoc('share_burn').roomId, burnRoom])

  // F. 野值房号：非数字 / 0 / 超限，全部当没带，走普通逻辑
  for (const bad of ['abc', 0, -1, 10000]) {
    as('share_bad_' + bad)
    const br = await call(roomFn, { action: 'join', wantNo: bad })
    ck(br.ok, '野值 wantNo=' + bad + ' 不报错', br.reason)
  }

  /* ---------- 51. 进房补收：靠云端标记，不靠被清成 0 的 endAt ---------- */
  console.log('\n===== 51. 烧完未结算的香，进房快照必须带出 needSettle =====')
  const stDay = '2027-08-01'          // 全新的一天，不碰前面的房间
  now = Date.UTC(2027, 7, 1, 2, 0, 0) // +8 的 8 月 1 日 10:00

  as('settle_hint')
  await call(roomFn, { action: 'join' })
  const stStart = Number((await call(incenseFn, { action: 'start', type: 'short' })).startAt)
  ck(stStart > 0, '前置：点香拿到 startAt', stStart)
  minutes(16)                        // 香烧完，但没人点收香、也没推送
  let stSnap = await call(roomFn, { action: 'state' })
  ck(stSnap.snapshot.needSettle === stStart,
    '烧完未结算 → 进房快照带 needSettle（前端据此补收）', stSnap.snapshot.needSettle)
  const stSeat = me(stSnap.snapshot)[0]
  ck(stSeat && stSeat.endAt === 0,
    '为什么不能靠 endAt：这种席的 endAt 确实被清成了 0', stSeat && stSeat.endAt)

  const stFin = await call(incenseFn, { action: 'finish' })
  ck(stFin.ok && stFin.qiGain > 0, '收香正常入账', [stFin.gain, stFin.qiGain])
  ck(stFin.snapshot && stFin.snapshot.needSettle === 0,
    '结算后收香快照不再带标记（不会重复补收）', stFin.snapshot && stFin.snapshot.needSettle)
  ck(stFin.snapshot && stFin.snapshot.self &&
    stFin.snapshot.self.dailyQi === (Number(userDoc('settle_hint').dailyQi) || 0),
    '收香快照带权威 self.dailyQi（房间页顶栏据此刷新，换房也不为 0）',
    stFin.snapshot && stFin.snapshot.self && stFin.snapshot.self.dailyQi)
  stSnap = await call(roomFn, { action: 'state' })
  ck(stSnap.snapshot.needSettle === 0, '重新进房也不再带标记', stSnap.snapshot.needSettle)

  // 暂离被挤掉 / 租约过期后，那条记录会被搬进 past —— 标记仍要带得出来
  const stStart2 = Number((await call(incenseFn, { action: 'start', type: 'short' })).startAt)
  minutes(16)
  const stRoom = roomDoc(stDay + '#1')
  const stMoved = (stRoom.seats || []).find(s => s.openid === 'settle_hint')
  stRoom.seats = (stRoom.seats || []).filter(s => s.openid !== 'settle_hint')
  stRoom.past = (stRoom.past || []).concat([stMoved])
  coll('rooms').set(stDay + '#1', stRoom)
  stSnap = await call(roomFn, { action: 'state' })
  ck(stSnap.snapshot.needSettle === stStart2,
    '记录搬进 past 后仍能带出 needSettle', stSnap.snapshot.needSettle)

  console.log('\n===== 52. 小札的「同坐人数」按当天坐过的真人算 =====')
  // 线上的真实场景：8 个真人坐满一整天，中途有人走、座位被后来的人顶上，
  // 到午夜只剩 1~3 个人还占着座。以前 seats 取 materialize 的真人席位，
  // 小札就写成「1 人同坐」（名次却是第 1），和用户看到的「屋里 8 个人」对不上。
  now = Date.UTC(2026, 11, 23, 16, 5, 0)        // 12-24 00:05，结算 12-23
  const s52 = '2026-12-23'
  const room52 = s52 + '#1'
  const seat52 = (id, slot, qi) => ({
    slot, openid: id, name: id, avatarId: 0, qi, state: 'idle', type: 'normal',
    totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0, lastSeenAt: now
  })
  const live52 = [seat52('s52a', 0, 300), seat52('s52b', 1, 200), seat52('s52c', 2, 100)]
  const past52 = [3, 4, 5, 6, 7].map((slot, i) => seat52('s52p' + i, slot, 50))
  live52.concat(past52).forEach(s => {
    coll('users').set(s.openid, {
      name: s.openid, avatarId: 0, totalQi: s.qi, day: s52, dailyQi: s.qi,
      minutes: 25, sticks: 1, roomId: room52, slot: s.slot, homeNo: 1, lastActiveAt: 0
    })
  })
  coll('rooms').set(room52, {
    _id: room52, date: s52, no: 1,
    seats: clone(live52), past: clone(past52), settled: false, snapshot: null
  })
  const r52 = await ops(settleFn, { Type: 'Timer' })
  ck(r52.settledRooms >= 1, '结算跑了', r52.settledRooms)
  const reported52 = live52.concat(past52).map(s => (userDoc(s.openid).pendingReport || {}).seats)
  ck(reported52.every(n => n === 8),
    '8 个真人坐过 → 每人小札都写 8 人同坐（不只是午夜还在座的那 3 个）', reported52)
  const rankP = userDoc('s52p0').pendingReport.rank
  ck(rankP >= 1 && rankP <= 8, 'past 里那位的名次仍在 1~8 内', rankP)

  console.log('\n===== 53. 00:02 就翻篇的人：小札人数会被结算补正 =====')
  // 用户在 00:02 进过房 → rollover 先跑、定时器还没跑，兜底只能拿 lastRank 顶人数，
  // 于是写成「1 人同坐」。00:05 结算到了以前只补 rank，这个 1 就永远留在小札上。
  now = Date.UTC(2026, 11, 24, 16, 5, 0)        // 12-25 00:05，结算 12-24
  const s53 = '2026-12-24'
  const room53 = s53 + '#1'
  function seat53(id, slot, qi) {
    return {
      slot, openid: id, name: id, avatarId: 0, qi, state: 'idle', type: 'normal',
      totalSec: 0, startAt: 0, endAt: 0, lastSettledStartAt: 0, lastSeenAt: now
    }
  }
  const live53 = [0, 1, 2, 3, 4, 5, 6, 7].map(slot => seat53('s53_' + slot, slot, 400 - slot * 50))
  live53.forEach(s => {
    coll('users').set(s.openid, {
      name: s.openid, avatarId: 0, totalQi: s.qi, day: s53, dailyQi: s.qi,
      minutes: 50, sticks: 2, roomId: room53, slot: s.slot, homeNo: 1, lastActiveAt: 0
    })
  })
  // 这一位已经翻篇（day 是 12-25），并且被兜底写成了 1 人同坐
  coll('users').set('s53_0', {
    name: 's53_0', avatarId: 0, totalQi: 400, day: '2026-12-25', dailyQi: 0, minutes: 0,
    sticks: 0, roomId: null, slot: 0, homeNo: 1, lastActiveAt: 0,
    report: { date: s53, rank: 1, seats: 1, sticks: 2, minutes: 50, qi: 400 },
    lastRank: 1, lastSeats: 1
  })
  coll('rooms').set(room53, {
    _id: room53, date: s53, no: 1,
    seats: clone(live53), past: [], settled: false, snapshot: null
  })
  const r53 = await ops(settleFn, { Type: 'Timer' })
  ck(r53.settledRooms >= 1, '结算跑了', r53.settledRooms)
  const fixed = userDoc('s53_0')
  ck(fixed.report && fixed.report.seats === 8, '小札人数从 1 补正成 8', fixed.report && fixed.report.seats)
  ck(fixed.report && fixed.report.rank === 1, '名次照旧（他确实是第 1）', fixed.report && fixed.report.rank)
  ck(fixed.lastSeats === 8, 'lastSeats 也留下来了（定时器再挂时兜底有数可用）', fixed.lastSeats)
  ck(!('pendingReport' in fixed), '仍然不写 pendingReport（日期对不上）', Object.keys(fixed))

  Date.now = REAL_NOW
  console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
  process.exit(ok ? 0 : 1)
})().catch(e => {
  Date.now = REAL_NOW
  console.error('\n测试自身崩了：', e)
  process.exit(1)
})
