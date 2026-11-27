/**
 * 本地模拟后端（占位）
 * ------------------------------------------------------------
 * 这一层刻意做成和未来云函数一一对应的异步接口，等接了微信云开发，
 * 只需要把每个方法内部换成 wx.cloud.callFunction({ name, data }) 即可，
 * 页面层一行都不用改。
 *
 * 接口对照：
 *   joinRoom()            -> 云函数 joinRoom   首次进入分配房间 + 补系统道友
 *   poll()                -> 云函数 roomState  拉取房间快照
 *   startIncense(type)    -> 云函数 incense { action: 'start' }
 *   finishIncense(succ)   -> 云函数 incense { action: 'finish' }
 *   getReport()           -> 云函数 settleDaily 生成的昨日快照
 *
 * 【重要】房间状态在模块内只有一份（getState 缓存），
 * localSnapshot / joinRoom / poll 都读这一份。
 * 以前 localSnapshot 和 joinRoom 各自 createState()，
 * 于是页面先画 A 房间、180ms 后又被 B 房间整批替换：
 * 名字对不上、头像全换一遍（图片重新加载 = 闪），
 * 这就是「一进来是这些人，转头变成另外一批」的根因。
 */

const { INCENSE_TYPES, RULES } = require('./config')
const { randomNames, AVATARS, pick, validateName } = require('./naming')

const STORAGE_KEY = 'zhshe_mock_v1'
const DEV_SEED_HISTORY = true   // 首次运行伪造一份「昨日」数据，方便看小札效果

// 自己入场时的初始清气。0 = 新用户（顶栏显示「清气 0」）。
// 截图、给人看版式、演示时设成 240 之类的数，顶栏和小札才不是一片 0。
// 三个字段必须同源：席位 qi、今日 dailyQi、累计 totalQi —— 上一节刚说过账要平。
// 改这个值不会作用于已有存档，要在开发者工具里清一次缓存（或长按房间号 → 清空重来）。
const DEV_SEED_SELF_QI = 0

/* ---------------- 基础工具 ---------------- */
const pad = n => (n < 10 ? '0' + n : '' + n)

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function typeByKey(key) {
  return INCENSE_TYPES.find(t => t.key === key) || INCENSE_TYPES[1]
}

/* ---------------- 状态读写 ---------------- */
// 存档版本。结构一变就 +1，旧存档自动作废重建，避免半新半旧的数据把页面搞乱。
const STATE_VERSION = 2

/**
 * 读存档。
 * 必须做结构校验：旧版本存档 / 残缺存档（比如改过坐席结构、缺 self 席位）
 * 会让 state.seats.find(s => s.isSelf) 返回 undefined，后面一路崩。
 * 发现不对就当没有，直接重建房间。
 */
function load() {
  try {
    const s = wx.getStorageSync(STORAGE_KEY) || null
    if (!s || typeof s !== 'object') return null
    if (s.version !== STATE_VERSION) return null
    if (!Array.isArray(s.seats) || s.seats.length < RULES.SEAT_COUNT - 1) return null
    if (!s.seats.some(x => x && x.isSelf)) return null
    if (!s.seats.every(x => x && x.name && x.avatar)) return null
    if (!s.self || typeof s.self !== 'object') return null
    if (typeof s.self.minutes !== 'number') return null
    return s
  } catch (e) {
    return null
  }
}

function save(state) {
  try {
    wx.setStorageSync(STORAGE_KEY, state)
  } catch (e) {
    // 存储异常不影响主流程
  }
}

/* ---------------- 房间生成 ---------------- */
function makeNpcSeats(count) {
  const names = randomNames(count)
  const now = Date.now()
  return names.map((name, i) => {
    const burning = Math.random() < 0.45
    const type = pick(INCENSE_TYPES)
    const totalSec = type.minutes * 60
    // 初始给一个「已经烧了一会儿」的进度，看起来像早就坐在这里了。
    // 用绝对时间点 endAt 记，remainSec 每次由它换算，不会越跑越偏。
    const remainSec = burning ? rand(Math.floor(totalSec * 0.2), Math.floor(totalSec * 0.85)) : 0
    return {
      uid: 'npc_' + i,
      name,
      avatar: AVATARS[i % AVATARS.length],
      isNpc: true,
      isSelf: false,
      qi: rand(0, 260),
      state: burning ? 'burning' : 'idle',
      type: type.key,
      totalSec,
      endAt: burning ? now + remainSec * 1000 : 0,
      remainSec,
      idleUntil: burning ? 0 : now + rand(3, 40) * 1000
    }
  })
}

function createState() {
  const today = dayKey()
  const npcCount = RULES.SEAT_COUNT - 1
  const seats = makeNpcSeats(npcCount)

  const self = {
    uid: 'self',
    // 名字后面不再挂「（你）」：识别的活交给头顶那枚朱红印（.self-mark）。
    // 加后缀有两个坏处 —— 名字行只有 250rpx，「名字（你） · 12:30」会把状态挤成省略号；
    // 而云端那边名字是花名，本地和线上会长得不一样。
    name: randomNames(1)[0],
    avatar: pick(AVATARS),
    isNpc: false,
    isSelf: true,
    qi: DEV_SEED_SELF_QI,
    state: 'idle',
    type: INCENSE_TYPES[RULES.DEFAULT_TYPE_INDEX].key,
    totalSec: 0,
    endAt: 0,
    remainSec: 0
  }

  const state = {
    version: STATE_VERSION,
    date: today,
    roomId: 108,
    seats: seats.concat([self]),
    self: {
      dailyQi: DEV_SEED_SELF_QI,
      totalQi: DEV_SEED_SELF_QI,
      minutes: 0,
      sticks: 0,
      dontFallUsed: false,
      fallCount: 0
    },
    history: null,
    lastTick: Date.now()
  }

  if (DEV_SEED_HISTORY) {
    const y = new Date(Date.now() - 86400000)
    state.history = {
      date: dayKey(y),
      rank: rand(2, 5),
      seats: RULES.SEAT_COUNT,
      sticks: rand(1, 3),
      minutes: rand(35, 110),
      qi: rand(80, 320)
    }
  }

  return state
}

/** 跨天重开：把昨天结算成 history，再开新房间 */
function ensureToday(state) {
  const today = dayKey()
  if (state.date === today) return state

  state.history = {
    date: state.date,
    rank: rankOf(state, 'self') || RULES.SEAT_COUNT,
    seats: state.seats.length,
    sticks: state.self.sticks,
    minutes: Math.round(state.self.minutes),
    qi: Math.round(state.self.dailyQi)
  }
  const fresh = createState()
  fresh.history = state.history
  // totalQi 在 finishIncense 里已经跟着每炷香累加过了，这里不能再加一次 dailyQi，
  // 否则每过一天就把「今日所得」重复计一遍，累计值会指数级飘。
  fresh.self.totalQi = state.self.totalQi
  return fresh
}

/**
 * 名次：只算真人。本地假房间里只有一个真人（self），所以他永远是第 1 席 ——
 * 和云端同一条规则（道友不参与排名），别在这里另开一套口径。
 */
function rankOf(state, uid) {
  const sorted = state.seats.filter(s => !s.isNpc).sort((a, b) => b.qi - a.qi)
  const idx = sorted.findIndex(s => s.uid === uid)
  return idx >= 0 ? idx + 1 : 0
}

/* ---------------- 模块内唯一房间状态 ---------------- */
// 只读这一份：页面所有接口都从它出发，保证「先画的和后拉的」是同一个房间。
let _state = null

function getState() {
  if (!_state) {
    _state = load()
    if (!_state) _state = createState()
  }
  _state = ensureToday(_state)   // 跨天时重建
  return _state
}

/* ---------------- NPC 行为推进 ---------------- */
function advanceNpc(seat, now) {
  if (seat.state === 'burning') {
    if (!seat.endAt) seat.endAt = now + (Number(seat.remainSec) || 0) * 1000
    const left = (seat.endAt - now) / 1000
    seat.remainSec = Math.max(0, left)
    if (left <= 0) {
      const t = typeByKey(seat.type)
      seat.qi += t.qi
      seat.state = 'idle'
      seat.endAt = 0
      seat.remainSec = 0
      seat.idleUntil = now + rand(4, 60) * 1000
    }
    return
  }

  // 静坐中：到点了有概率开始新的一炷
  if (now >= (seat.idleUntil || 0) && Math.random() < 0.18) {
    const t = pick(INCENSE_TYPES)
    seat.type = t.key
    seat.totalSec = t.minutes * 60
    seat.endAt = now + seat.totalSec * 1000
    seat.remainSec = seat.totalSec
    seat.state = 'burning'
  } else if (now >= (seat.idleUntil || 0)) {
    seat.idleUntil = now + rand(5, 40) * 1000
  }
}

/* ---------------- 快照（页面直接渲染的形状） ---------------- */
function formatClock(sec) {
  const s = Math.max(0, Math.ceil(sec))
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`
}

function toSnapshot(state) {
  const now = Date.now()
  // 座位顺序固定 = state.seats 的原始顺序（创建时定下来，不再变）。
  // 不按 qi 重排：重排会让 uid 序列变化 → 前端整组 seats 重建 → 图片重载 + 淡入重播。
  // 排名只体现在 medal（徽章）上，座位不换人。
  const fixed = state.seats
  // 名次与光环的分母都只算真人 —— 与 cloudfunctions/room/lib.js 的
  // materialize 完全同口径：道友占席、有 qi（只为画光环），但不排名、不挂徽。
  // 光环两套分母：真人之间归一，道友之间归一（理由见 lib.js 里那段注释）。
  const realSeats = fixed.filter(s => !s.isNpc)
  const realMaxQi = Math.max(0, ...realSeats.map(s => s.qi))
  const npcMaxQi = Math.max(0, ...fixed.filter(s => s.isNpc).map(s => s.qi))

  const ranking = realSeats.slice().sort((a, b) => b.qi - a.qi)
  const rankOfUid = {}
  ranking.forEach((s, i) => { rankOfUid[s.uid] = i + 1 })

  const seats = fixed.map((s, i) => {
    let remainSec = 0
    let endAt = 0

    if (s.state === 'burning') {
      if (s.endAt) {
        endAt = s.endAt
        remainSec = Math.max(0, (endAt - now) / 1000)
      } else {
        // 兜底：只有 remainSec 的老数据，就地换算成绝对时间点
        remainSec = Math.max(0, Number(s.remainSec) || 0)
        endAt = remainSec > 0 ? now + remainSec * 1000 : 0
      }
    }

    let tag = '静坐'
    if (s.state === 'burning') tag = `焚香中 ${formatClock(remainSec)}`
    if (s.state === 'fell') tag = '走神中'

    const rank = s.isNpc ? 0 : (rankOfUid[s.uid] || 0)
    const base = Math.max(60, s.isNpc ? npcMaxQi : realMaxQi)
    return {
      uid: s.uid,
      name: s.name,
      avatar: s.avatar,
      isNpc: s.isNpc,
      isSelf: s.isSelf,
      qi: s.qi,
      rank,
      row: Math.floor(i / 4),
      col: i % 4,
      // 0 分不挂徽（同 lib.js）：刚进房还没点香的人有「名次」但没有「成绩」
      medal: rank >= 1 && rank <= 3 && s.qi > 0 ? ['gold', 'silver', 'bronze'][rank - 1] : '',
      halo: (0.16 + 0.54 * Math.min(1, s.qi / base)).toFixed(2),
      state: s.state,
      tag,
      remainSec: Math.round(remainSec),
      endAt,
      totalSec: s.totalSec || 0
    }
  })

  return {
    roomId: state.roomId,
    // 云端快照里这个字段是内部房号，给分享链接用。mock 只有一间房，给 1 即可。
    joinNo: 1,
    realCount: seats.filter(s => !s.isNpc).length,
    npcCount: seats.filter(s => s.isNpc).length,
    rankTotal: realSeats.length,
    seats,
    self: state.self,
    date: state.date
  }
}

/* ---------------- 对外接口 ---------------- */
const api = {
  /**
   * 同步兜底快照：不等待，有存档就立刻给出 8 席。
   *
   * 首次安装（没有存档）故意返回 null：
   * 这时房间还没定下来，先画一批随机道友、180ms 后再被 joinRoom 换成另一批，
   * 就是「一进来是这些人，转头变成另外一批」的来源。
   * 宁可空 180ms（页面会显示「道友们还在路上」），也不画一版假的再推翻。
   */
  localSnapshot() {
    try {
      if (!_state && !load()) return null
      return toSnapshot(getState())
    } catch (e) {
      return null
    }
  },

  /** 首次进入：分配房间（当天固定） */
  joinRoom() {
    const state = getState()
    state.lastTick = Date.now()
    save(state)
    return delay(180).then(() => toSnapshot(state))
  },

  /** 轮询房间：推进 NPC 行为并返回快照 */
  poll() {
    const state = getState()
    const now = Date.now()
    state.seats.forEach(s => { if (s.isNpc) advanceNpc(s, now) })
    state.lastTick = now
    save(state)
    return Promise.resolve(toSnapshot(state))
  },

  /** 改花名：本地模式也走同一套校验，并写回存档（自己那一席和 self 各一份） */
  rename(rawName) {
    const v = validateName(rawName)
    if (!v.ok) return Promise.resolve({ ok: false, reason: v.reason, text: v.text })

    const state = getState()
    if (state.seats.some(s => s && !s.isSelf && s.name === v.name)) {
      return Promise.resolve({ ok: false, reason: 'duplicate', text: '这个花名已经有人用了' })
    }
    if (v.name === state.self.name) {
      return Promise.resolve({ ok: true, name: v.name, unchanged: true })
    }

    state.self.name = v.name
    const seat = state.seats.find(s => s && s.isSelf)
    if (seat) seat.name = v.name
    save(state)
    return Promise.resolve({ ok: true, name: v.name })
  },

  /** 开始一炷香：返回 { ok, type, endAt }，endAt 是权威结束时间点 */
  startIncense(typeKey) {
    const state = getState()
    const t = typeByKey(typeKey)
    const self = state.self

    if (self.minutes >= RULES.DAILY_MINUTES_CAP) {
      return Promise.resolve({ ok: false, reason: 'cap', text: '今日已经足够，去喝杯水吧' })
    }

    const seat = state.seats.find(s => s.isSelf)
    if (!seat) return Promise.resolve({ ok: false, reason: 'noroom' })

    seat.type = t.key
    seat.totalSec = t.minutes * 60
    seat.state = 'burning'
    seat.endAt = Date.now() + seat.totalSec * 1000
    seat.remainSec = seat.totalSec
    state.lastTick = Date.now()
    save(state)

    return Promise.resolve({ ok: true, type: t, endAt: seat.endAt })
  },

  /**
   * 结束一炷香
   * @param {boolean} success 是否完整燃尽
   * @param {boolean} noRank  22:00 之后不计榜
   */
  finishIncense(success, noRank) {
    const state = getState()
    const seat = state.seats.find(s => s.isSelf)
    if (!seat) return Promise.resolve({ ok: false })

    const t = typeByKey(seat.type)
    seat.state = 'idle'
    seat.remainSec = 0
    seat.endAt = 0

    if (!success) {
      save(state)
      return Promise.resolve({ ok: true, gain: 0, snapshot: toSnapshot(state) })
    }

    // 每日分钟上限：超出部分不再计入清气
    const left = Math.max(0, RULES.DAILY_MINUTES_CAP - state.self.minutes)
    const countedMin = Math.min(t.minutes, left)
    const gain = Math.round(t.qi * (countedMin / t.minutes))

    state.self.minutes += t.minutes
    state.self.sticks += 1
    state.self.dailyQi += noRank ? 0 : gain
    state.self.totalQi += gain
    if (!noRank) seat.qi += gain
    state.lastTick = Date.now()

    save(state)
    return Promise.resolve({
      ok: true,
      gain,                              // 真实所得（累计清气照加）
      qiGain: noRank ? 0 : gain,         // 计入榜上的部分（22 点后为 0）
      capped: countedMin < t.minutes,
      minutes: t.minutes,
      noRank: !!noRank,
      snapshot: toSnapshot(state)
    })
  },

  /**
   * 记录一次「半路离开」。
   * 保留接口，但当前前端不再调用：走神清零已换成 noteAbsence() 的温和提示，
   * 因为「灭香」惩罚的正是产品鼓励的行为（锁屏走开）。
   */
  markFall() {
    const state = getState()
    const first = !state.self.dontFallUsed
    if (first) state.self.dontFallUsed = true
    state.self.fallCount = (state.self.fallCount || 0) + 1
    save(state)
    return { first }
  },

  /** 昨日小札 */
  getReport() {
    const state = getState()
    if (!state.history) return Promise.resolve(null)
    const h = state.history
    return Promise.resolve({
      rank: h.rank,
      seats: h.seats,
      sticks: h.sticks,
      minutes: h.minutes,
      qi: h.qi || 0,
      todayQi: Math.round(state.self.dailyQi),
      totalQi: Math.round(state.self.totalQi),
      // 自我对比用的两个原始分钟数。只给数据，不算「多/少」——
      // 「少坐了多少」这种话不该出现，落文案的时候只挑能夸的那一半。
      todayMinutes: Math.round(state.self.minutes),
      yesterdayMinutes: h.minutes
    })
  },

  /** 调试：重置所有本地数据 */
  reset() {
    try {
      wx.removeStorageSync(STORAGE_KEY)
    } catch (e) {}
    _state = null
  }
}

module.exports = api
