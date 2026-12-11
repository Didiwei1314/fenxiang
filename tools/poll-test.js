/**
 * 轮询节奏：静坐不该是「不刷新 / 一分钟才刷一次」
 *
 * 跑法：node tools/poll-test.js
 *
 * 1) 全屋静坐 → POLL_MS_IDLE（20s），不是不轮询
 * 2) 有真人在烧（自己或别人）→ POLL_MS（12s）
 * 3) 只有道友在烧 → 仍按静坐档（道友烧香不产生新信息）
 * 4) 首次进页面：不额外请求（joinRoom 正在拉），等一轮
 * 5) 从后台回来：立刻拉一次，不再等一个周期
 * 6) 连续 startPoll 不会留下两条链；stopPoll 之后彻底停
 */
const path = require('path')
const root = path.join(__dirname, '..')

let ok = true
const ck = (cond, msg, extra) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg + (extra !== undefined ? '：' + JSON.stringify(extra) : ''))
  if (!cond) ok = false
}

/* ---------- 假时钟 ---------- */
let clock = 0
let timers = []
let tid = 1
const REAL = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, setInterval: global.setInterval, clearInterval: global.clearInterval }
global.setTimeout = (fn, ms) => { const id = tid++; timers.push({ id, fn, at: clock + (ms || 0) }); return id }
global.clearTimeout = id => { timers = timers.filter(t => t.id !== id) }
global.setInterval = () => tid++          // 心跳不参与本测试
global.clearInterval = () => {}

async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve() }

async function advance(ms) {
  const target = clock + ms
  for (;;) {
    const due = timers.filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0]
    if (!due) break
    timers = timers.filter(t => t.id !== due.id)
    clock = due.at
    due.fn()
    await flush()
  }
  clock = target
}

/* ---------- 桩 ---------- */
let pollCount = 0
let pollResult = null
let startResult = null

const apiPath = path.join(root, 'utils/api.js')
require.cache[apiPath] = {
  id: apiPath, filename: apiPath, loaded: true,
  exports: {
    poll: () => { pollCount++; return Promise.resolve(pollResult) },
    joinRoom: () => Promise.resolve(null),
    localSnapshot: () => null,
    startIncense: () => Promise.resolve(startResult)
  }
}

const store = {}
let keepScreen = null
global.wx = {
  getStorageSync: k => (k in store ? JSON.parse(JSON.stringify(store[k])) : ''),
  setStorageSync: (k, v) => { store[k] = JSON.parse(JSON.stringify(v)) },
  removeStorageSync: k => { delete store[k] },
  // 常亮状态记下来：第 15 组要验「焚香中才开、回前台会重开」
  setKeepScreenOn: o => { keepScreen = !!o.keepScreenOn },
  getWindowInfo: () => ({ statusBarHeight: 44, screenHeight: 812, safeArea: { bottom: 778 } }),
  createSelectorQuery: () => ({ select: () => ({ boundingClientRect: () => ({ exec: () => {} }) }) })
}
global.getApp = () => ({ globalData: {} })
let def = null
global.Page = d => { def = d }

require(path.join(root, 'pages/room/room.js'))

function makePage() {
  const p = Object.assign({}, def)
  p.data = JSON.parse(JSON.stringify(def.data))
  p.setData = patch => Object.assign(p.data, patch)
  return p
}

const seat = (o) => Object.assign({ uid: 'u' + Math.random(), isNpc: false, away: false, state: 'idle', qi: 0, avatar: '茶童', name: '客' }, o)

;(async () => {
  console.log('\n===== 1. 间隔分档 =====')
  const env = require(path.join(root, 'utils/env.js'))
  ck(env.POLL_MS < env.POLL_MS_IDLE, '活跃档比静坐档快', [env.POLL_MS, env.POLL_MS_IDLE])
  ck(env.POLL_MS_IDLE <= 20000, '静坐档 ≤ 20 秒（旧值 60 秒，真机体感是「不动」）', env.POLL_MS_IDLE)

  const p1 = makePage()
  p1._room = { seats: [seat(), seat({ isNpc: true, state: 'burning' })] }
  ck(p1._pollMs() === env.POLL_MS_IDLE, '全屋静坐 + 道友在烧 → 静坐档', p1._pollMs())

  const p2 = makePage()
  p2._room = { seats: [seat({ state: 'burning' })] }
  ck(p2._pollMs() === env.POLL_MS, '自己这一席在烧 → 活跃档', p2._pollMs())

  const p3 = makePage()
  p3._room = { seats: [seat(), seat({ state: 'burning' })] }
  ck(p3._pollMs() === env.POLL_MS, '别人在烧 → 活跃档（旧实现这里还是 60 秒）', p3._pollMs())

  const p4 = makePage()
  p4._room = { seats: [seat(), seat({ state: 'burning', away: true })] }
  ck(p4._pollMs() === env.POLL_MS_IDLE, '暂离的人残座上写着 burning → 不算活跃', p4._pollMs())

  console.log('\n===== 2. 首次进页面：交给 joinRoom，不重复请求 =====')
  timers = []; clock = 0; tid = 1; pollCount = 0
  const p5 = makePage()
  p5.startPoll()
  await flush()
  ck(pollCount === 0, '首次 startPoll 不立刻 poll', pollCount)
  ck(timers.length === 1, '排了一个 timer 等下一轮', timers.length)
  await advance(env.POLL_MS_IDLE - 1)
  ck(pollCount === 0, '差 1ms 时还没请求', pollCount)
  await advance(1)
  ck(pollCount === 1, '满一个静坐间隔后请求一次', pollCount)
  p5.stopPoll()

  console.log('\n===== 3. 回前台：立刻拉一次 =====')
  timers = []; clock = 0; tid = 1; pollCount = 0
  const p6 = makePage()
  p6._room = { seats: [seat()] }
  p6.startPoll()
  await flush()
  ck(pollCount === 1, '有房间数据时 startPoll 立刻 poll（不等 20 秒）', pollCount)
  await advance(env.POLL_MS_IDLE)
  ck(pollCount === 2, '之后按静坐档续上', pollCount)
  p6.stopPoll()

  console.log('\n===== 4. 不会留下两条链 =====')
  timers = []; clock = 0; tid = 1; pollCount = 0
  const p7 = makePage()
  p7._room = { seats: [seat()] }
  p7.startPoll()
  p7.startPoll()          // onShow 被连续触发
  p7.startPoll()
  await flush()
  ck(pollCount === 1, '连续三次 startPoll 只发一次请求', pollCount)
  await advance(env.POLL_MS_IDLE * 3)
  ck(pollCount === 4, '推进三个周期 = 再来三次（不是六次）', pollCount)
  ck(timers.length <= 1, '同一时刻只有一条 timer 存活', timers.length)
  p7.stopPoll()

  console.log('\n===== 5. stopPoll 之后彻底停 =====')
  const before = pollCount
  await advance(env.POLL_MS_IDLE * 10)
  ck(pollCount === before, 'stopPoll 后推 10 个周期，一次请求都没有', pollCount - before)
  ck(timers.length === 0, '没有残留 timer', timers.length)

  console.log('\n===== 6. 别人一进来，画面真的会变 =====')
  // 这条测的是「拿到新快照会重渲染」，不是间隔本身 —— 间隔再快，
  // 如果 applySnapshot 不把新人写进 data，用户照样看不到。
  timers = []; clock = 0; tid = 1; pollCount = 0
  const newcomer = { roomId: 108, seats: [
    { uid: 'self', name: '我', avatar: '茶童', isNpc: false, isSelf: true, qi: 120, state: 'idle', rank: 2, medal: 'silver', halo: '0.40' },
    { uid: 'newbie', name: '新来的', avatar: '隐士', isNpc: false, isSelf: false, qi: 0, state: 'idle', rank: 1, medal: 'gold', halo: '0.16' }
  ] }
  pollResult = newcomer
  const p8 = makePage()
  p8._room = { seats: [seat({ uid: 'self', name: '我', isSelf: true })] }
  p8.startPoll()
  await flush()
  const names = (p8.data.labels || []).map(l => l.name)
  ck(names.indexOf('新来的') >= 0, '轮询拿到的新人立刻出现在 labels 层', names)
  ck((p8.data.crowd || []).some(c => c.isNpc === false && c.uidx.indexOf('newbie') === 0), 'crowd 层也有他（头像会画出来）')
  ck(p8.data.realCount === 2, 'realCount 跟着变', p8.data.realCount)
  p8.stopPoll()

  console.log('\n===== 7. 真人坐近排（第一排），道友顶到远排 =====')
  const { fillSeats: fill, orderSeats: order } = require(path.join(root, 'utils/seats.js'))
  // 排次按观看者视角：i=0..2 远排(第三排) / 3..5 中排 / 6..7 近排(第一排)
  const rowOf = i => (i < 3 ? 2 : i < 6 ? 1 : 0)   // 2=第一排(近), 0=第三排(远)
  // 后端 slot 0 是远排：自己原本落在那里，其余 7 席是补出来的道友
  const loneRaw = [{
    uid: 'me', name: '我', avatar: '茶童', isNpc: false, isSelf: true, qi: 0, state: 'idle'
  }]
  const lone = order(fill(loneRaw, {}))
  ck(lone.length === 8, '重排后仍是 8 席', lone.length)
  const meIdx = lone.findIndex(s => s.uid === 'me')
  ck(rowOf(meIdx) === 0, '唯一真人坐到近排（第一排），不是远排第三排', { meIdx, row: rowOf(meIdx) })
  ck(lone.slice(0, meIdx).every(s => s.isNpc), '他前面的位置全是道友', lone.slice(0, meIdx).map(s => s.name))

  // 多个真人：按快照原顺序（≈ 入座先后）从近排第一排往后填，道友整体顶到远排
  const manyRaw = [
    { uid: 'a', name: '甲', isNpc: false }, null,
    { uid: 'b', name: '乙', isNpc: false }, null,
    { uid: 'c', name: '丙', isNpc: false }, null, null,
    { uid: 'me', name: '我', isNpc: false, isSelf: true }
  ]
  const cache1 = {}, cache2 = {}
  const manySeats1 = order(fill(manyRaw, cache1))
  const manySeats2 = order(fill(manyRaw, cache2))
  const many1 = manySeats1.map(s => s.uid)
  const many2 = manySeats2.map(s => s.uid)
  ck(many1.slice(4).join(',') === 'a,b,c,me', '四个真人按原顺序占近排+中排（末尾四席）', many1.slice(4))
  ck(manySeats1.slice(0, 4).every(s => s.isNpc), '靠桌子的远排四席全是道友')
  ck(many1.join(',') === many2.join(','), '同样输入两轮结果一致（uid 序列稳定，头像不会闪）')

  console.log('\n===== 8. 轮询同步「我」自己的焚香状态 =====')
  const now8 = Date.now()
  const future8 = now8 + 8 * 60 * 1000
  const snapBurning = { roomId: 108, seats: [{
    uid: 'me8', name: '我', avatar: '茶童', isNpc: false, isSelf: true,
    state: 'burning', endAt: future8, totalSec: 600, qi: 120
  }] }

  // 场景 A：首屏本地快照已建好 _room（非 firstSnapshot），后端在烧 → 必须同步
  const pa = makePage()
  pa._room = { seats: [seat({ uid: 'me8', isSelf: true })] }
  pa.data.status = 'idle'
  pa.applySnapshot(snapBurning)
  ck(pa._endAt === future8, '非首次快照也认后端 burning（旧版丢掉→显示静坐）', pa._endAt === future8)
  ck(pa.data.status === 'burning', 'status 同步成焚香中', pa.data.status)
  const meA = pa._room.seats.find(s => s.isSelf)
  ck(meA.state === 'burning' && meA.endAt === future8, '渲染层自己这一席是 burning', [meA.state, meA.endAt])
  ck(pa.tagOf(meA, now8).indexOf(':') > 0, '头顶显示倒计时而不是「静坐」', pa.tagOf(meA, now8))
  ck(typeof pa.data.clock === 'string' && pa.data.clock.indexOf(':') > 0, '顶部大时钟也同步成倒计时', pa.data.clock)
  ck(pa.data.myQi === 120, '我的清气跟着后端快照更新', pa.data.myQi)
  pa.stopTicker()

  // 场景 B：本地刚点香（_endAt 已设），后端旧 idle 快照不能把它灭掉
  const pb = makePage()
  pb._room = { seats: [seat({ uid: 'me8', isSelf: true })] }
  pb._endAt = future8
  pb.data.status = 'burning'
  pb.applySnapshot({ roomId: 108, seats: [{
    uid: 'me8', name: '我', isNpc: false, isSelf: true, state: 'idle', endAt: 0, qi: 0
  }] })
  ck(pb._endAt === future8, '后端旧 idle 不灭掉本地刚点的香', pb._endAt === future8)
  ck(pb._room.seats.find(s => s.isSelf).state === 'burning', '渲染层仍是 burning')
  pb.stopTicker()

  // 场景 C：本地刚收香（status=done），后端旧 burning 不能把它复活
  const pc = makePage()
  pc._room = { seats: [seat({ uid: 'me8', isSelf: true })] }
  pc._endAt = 0
  pc.data.status = 'done'
  pc.applySnapshot(snapBurning)
  ck(pc._endAt === 0, '刚收香时旧 burning 不复活', pc._endAt)
  ck(pc.data.status === 'done', 'status 保持「已燃尽」', pc.data.status)
  pc.stopTicker()

  console.log('\n===== 9. 别处已点燃时再点：提示 + 按权威值同步 =====')
  // 场景：A 设备点了长香（此时已烧 7 分钟），B 设备轮询还没回来，
  // 界面还显示「待点燃」，用户在 B 上又点了一次（本机选的是别的香型）。
  const now9 = Date.now()
  const end9 = now9 + 8 * 60 * 1000
  const pd = makePage()
  pd._room = { seats: [seat({ uid: 'me9', isSelf: true })] }
  pd.data.status = 'idle'
  let toasted9 = ''
  pd.toast = m => { toasted9 = m }
  startResult = {
    ok: true, resumed: true,
    type: 'long', startAt: now9 - 7 * 60 * 1000,
    totalSec: 15 * 60, endAt: end9, noRank: true, serverNow: now9
  }
  pd.beginIncense()
  await flush()
  ck(pd.data.status === 'burning', '同步成焚香中，而不是新点一炷', pd.data.status)
  ck(pd._endAt === end9, '结束时间用后端原炷的权威值，不往后推', pd._endAt === end9)
  ck(pd._total === 15 * 60, '时长用原炷的 900 秒，不是本机这次选的', pd._total)
  ck(pd._noRank === true, '入榜标记沿用原炷，不按本机时间重判', pd._noRank)
  const stickFull = require(path.join(root, 'utils/config.js')).RULES.STICK_FULL_HEIGHT
  ck(pd.data.stickH < stickFull, '香杆按真实剩余进度，不重置成满格', pd.data.stickH)
  ck(toasted9.indexOf('别处') >= 0, '明确提示香已在别处点着', toasted9)
  ck(pd._room.seats.find(s => s.isSelf).state === 'burning', '渲染层自己这一席同步成 burning')
  ck(typeof pd.data.clock === 'string' && pd.data.clock.indexOf(':') > 0, '顶部大时钟按剩余时间同步', pd.data.clock)
  ck(pd._starting === false, '请求结束清掉防连点标记', pd._starting)
  pd.stopTicker()
  startResult = null

  console.log('\n===== 10. 燃尽提示音：收香口播一次，同炷不重复 =====')
  const soundMod = require(path.join(root, 'utils/sounds.js'))
  const realPlayChime = soundMod.playChime
  let chimeCount = 0
  soundMod.playChime = () => { chimeCount++; return true }
  const pch = makePage()
  pch._room = { seats: [seat({ uid: 'me10', isSelf: true })] }
  pch.data.status = 'burning'
  pch.data.chimeOn = true
  const end10 = Date.now() + 1000
  pch._endAt = end10
  pch._chimePlayedEndAt = 0
  pch.finishIncense()
  ck(chimeCount === 1, '燃尽收香播一次提示音', chimeCount)
  ck(pch._chimePlayedEndAt === end10, '记下这炷的 endAt（去重键）', pch._chimePlayedEndAt)
  pch._endAt = end10
  pch.finishIncense()
  ck(chimeCount === 1, '同一炷再收一次不重播（轮询/回前台撞一起）', chimeCount)
  // 关掉开关后，新的一炷不响
  pch.data.chimeOn = false
  pch._endAt = end10 + 5000
  pch.finishIncense()
  ck(chimeCount === 1, '提醒音关掉后不响', chimeCount)
  soundMod.playChime = realPlayChime

  console.log('\n===== 11. 点香手势重试下载真提示音 =====')
  const realWarmChime = soundMod.warmChime
  let warmCount = 0
  soundMod.warmChime = () => { warmCount++; return true }
  const pw = makePage()
  pw._room = { seats: [seat({ uid: 'mew', isSelf: true })] }
  startResult = { ok: true, type: 'short', startAt: Date.now(), endAt: Date.now() + 60000, noRank: false, serverNow: Date.now() }
  pw.beginIncense()
  await flush()
  ck(warmCount >= 1, '点香时再触发一次提示音下载（进页面失败有重试机会）', warmCount)
  soundMod.warmChime = realWarmChime
  startResult = null

  console.log('\n===== 12. 声音 popup：onLoad 后 tracks 必须填满 =====')
  const apiStub = require(apiPath)
  const realJoin = apiStub.joinRoom
  apiStub.joinRoom = () => Promise.resolve({ seats: [], notice: null })  // 别让 joinRoom 的 null 打噪音日志
  const pt = makePage()
  pt.onLoad()
  await flush()
  apiStub.joinRoom = realJoin
  const soundTable = require(path.join(root, 'utils/sounds.js')).TRACKS
  ck(pt.data.tracks.length === soundTable.length && soundTable.length === 10,
    'onLoad 把十条音轨填进 tracks（popup 的 wx:for 靠它渲染）', pt.data.tracks.length)
  ck(pt.data.tracks.every((t, i) => t.key === soundTable[i].key && t.name === soundTable[i].name),
    'tracks 的 key / name 与音轨表一致', pt.data.tracks.map(t => t.name))
  ck(pt.data.tracks.every(t => typeof t.key === 'string' && typeof t.name === 'string'),
    'popup 每一项都有可渲染的 key 和 name')

  console.log('\n===== 13. 进房补收：靠云端 needSettle，不靠被清成 0 的 endAt =====')
  const apiStub13 = require(apiPath)
  let finishCalls13 = 0
  apiStub13.finishIncense = () => {
    finishCalls13++
    return Promise.resolve({ ok: true, gain: 0 })
  }

  const snap13 = (needSettle, withSelf) => {
    const seats = withSelf
      ? [seat({ uid: 'me13', isSelf: true, state: 'idle', endAt: 0 })]
      : [seat({ uid: 'other13' })]
    return Object.assign({ roomId: 108, seats }, needSettle ? { needSettle } : {})
  }

  // A. 老 bug：烧完未结算的席 endAt 被 realSeat 清成 0 → 旧条件永远不触发
  finishCalls13 = 0
  const p13a = makePage()
  p13a.data.status = 'idle'
  p13a.applySnapshot(snap13(0, true))
  await flush()
  ck(finishCalls13 === 0, 'endAt=0 且没有 needSettle → 不误触发补收', finishCalls13)

  // B. 云端带出 needSettle → 进房立刻补收一次
  finishCalls13 = 0
  const p13b = makePage()
  p13b.data.status = 'idle'
  p13b.applySnapshot(snap13(1817085600000, true))
  await flush()
  ck(finishCalls13 === 1, 'needSettle 有值 → 自动补收一次', finishCalls13)
  p13b.applySnapshot(snap13(1817085600000, true))
  await flush()
  ck(finishCalls13 === 1, '同一 startAt 再出现在轮询里不重复补收', finishCalls13)

  // C. 自己的席被挤掉、快照里没有 isSelf → 仍按顶层标记补收
  finishCalls13 = 0
  const p13c = makePage()
  p13c.data.status = 'idle'
  p13c.applySnapshot(snap13(1817085600001, false))
  await flush()
  ck(finishCalls13 === 1, '快照里没有自己的席也能补收（记录在 past）', finishCalls13)

  console.log('\n===== 14. 顶栏清气认权威 self.dailyQi，不认当前房席位 qi =====')
  const pq = makePage()
  pq.applySnapshot({
    roomId: 108,
    seats: [seat({ uid: 'me14', isSelf: true, state: 'idle', qi: 0 })],
    self: { dailyQi: 180, totalQi: 240, minutes: 25, sticks: 1 }
  })
  ck(pq.data.myQi === 180, '座位 qi 还是 0 时，顶栏用 self.dailyQi（补收/换房场景）', pq.data.myQi)

  // 老快照没带 self（mock / 旧云端）→ 回退席位 qi，不能变成 0 之外还报错
  const pq2 = makePage()
  pq2.applySnapshot({
    roomId: 108,
    seats: [seat({ uid: 'me142', isSelf: true, state: 'idle', qi: 60 })]
  })
  ck(pq2.data.myQi === 60, '没有 self 时回退读席位 qi', pq2.data.myQi)

  console.log('\n===== 15. 屏幕常亮：只跟着「正在烧」走，回前台要重开 =====')
  // 常亮是全产品唯一一处系统副作用，开错了就是替用户白耗电；
  // 开漏了则「点了香、切出去看一眼消息再回来」屏幕又按系统时间息屏。
  const keep15 = makePage()
  keep15.data.status = 'idle'
  keep15._endAt = 0
  keep15.armKeepScreenOn()
  ck(keepScreen === false, '静坐时不开常亮', keepScreen)

  keep15.data.status = 'burning'
  keep15._endAt = Date.now() + 10 * 60 * 1000
  keep15.armKeepScreenOn()
  ck(keepScreen === true, '焚香中开常亮', keepScreen)

  // 过点但还没收香（render 下一拍就会收）：这一瞬间不该再占着常亮
  keep15._endAt = Date.now() - 1000
  keep15.armKeepScreenOn()
  ck(keepScreen === false, '已到点（还没收香）就不开', keepScreen)

  // 老实现的 bug：只在点香那一下开，回前台不重开 → 系统释放后一直息屏
  const keep15b = makePage()
  keep15b.data.status = 'burning'
  keep15b._endAt = Date.now() + 8 * 60 * 1000
  keep15b._room = { seats: [seat({ isSelf: true, state: 'burning', endAt: keep15b._endAt })] }
  keep15b.armKeepScreenOn()
  ck(keepScreen === true, '进页面恢复焚香时开着', keepScreen)
  keep15b.onHide()
  ck(keepScreen === false, '切后台主动释放（不占着系统标记）', keepScreen)
  keep15b.onShow()
  ck(keepScreen === true, '回前台香还烧着 → 重新开（这就是「常亮时灵时不灵」的根）', keepScreen)
  keep15b.stopPoll()
  keep15b.stopTicker()

  Object.assign(global, REAL)
  console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
  process.exit(ok ? 0 : 1)
})()
