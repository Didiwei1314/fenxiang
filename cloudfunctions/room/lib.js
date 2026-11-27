/**
 * room 云函数的纯逻辑层：不碰数据库、不碰 wx-server-sdk，可以直接在 node 里跑测试。
 *
 * 三条不变量（改之前先读）：
 *  1) 快照固定 8 席，顺序就是 slot 0..7，永不重排 —— 前端四层 diff 依赖 uid 序列稳定
 *  2) 同一时刻、任何人算出来的 NPC 完全一样（纯函数），所以 NPC 不入库
 *  3) 输出字段名与 utils/mock.js 的 toSnapshot() 完全一致，页面一行都不用改
 */

const SEAT_COUNT = 8
const COLS = 4

/**
 * 对外展示的房号：永远是 108，**不是**真实房号。
 *
 * 界面上那行「竹舍 · 第 108 间」在 pages/room/room.wxml 里直接渲染这个数。
 * 为什么不做成真实序号（2026-11-24#3 → 3）：一冷启动就变成「第 1 间」「第 2 间」，
 * 等于把「今天只有 2 个人」写在脸上。108 是个定数，人多人少都读得下去。
 *
 * 所以这里不需要「修成真实房号」—— 真实标识是内部 _id（日期#序号），只走服务端。
 */
const DISPLAY_ROOM_NO = 108

// 与 utils/config.js 的 INCENSE_TYPES 必须一致（tools/cloud-lib-test.js 会校验）
const TYPES = [
  { key: 'short', name: '短香', minutes: 15, qi: 60 },
  { key: 'normal', name: '标准香', minutes: 25, qi: 100 },
  { key: 'long', name: '长香', minutes: 45, qi: 180 }
]

// 花名词库：与 utils/naming.js 同一套（云端必须自己有一份，
// 名字由服务端生成后才公平 —— 客户端报上来的花名等于没有审核）
// 用户自定义花名也一样：前端校验只为即时提示，真正的准绳在下面 validateName。
const PLACES = [
  '终南', '寒江', '空山', '竹里', '溪畔', '松下', '云边', '石上',
  '篱下', '半山', '渡口', '青苔', '疏雨', '晚照', '秋声', '春涧',
  '南窗', '北窗', '檐下', '一苇', '苔痕', '野渡', '柳堤', '雨檐'
]
const TITLES = [
  '客', '书生', '茶客', '钓者', '隐者', '听风人', '观云人',
  '拾叶人', '煮茶人', '看竹人', '抄书人', '扫叶人', '独坐人', '晚归人'
]
const AVATARS = ['青年书生', '女书生', '隐士', '隐士1', '茶客', '茶童']

/* ---------------- 自定义花名校验（与 utils/naming.js 完全一致） ---------------- */
const BANNED = [
  '佛', '禅', '功德', '祈福', '开光', '善缘', '居士', '僧', '寺',
  '签', '运', '拜', '香火', '开运', '转运', '算命', '大师', '活佛'
]
const MIN_LEN = 2
const MAX_LEN = 12

/** 校验自定义花名，返回 { ok, name, reason, text } */
function validateName(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'type', text: '花名得是文字' }
  const name = raw.trim().replace(/\s+/g, '')
  const len = Array.from(name).length
  if (len < MIN_LEN) return { ok: false, reason: 'short', text: '花名至少两个字' }
  if (len > MAX_LEN) return { ok: false, reason: 'long', text: '花名最多十二个字' }
  if (!/^[\u4e00-\u9fa5A-Za-z0-9]+$/.test(name)) {
    return { ok: false, reason: 'char', text: '花名只用汉字、字母和数字' }
  }
  const hit = BANNED.find(w => name.indexOf(w) >= 0)
  if (hit) return { ok: false, reason: 'banned', text: '这几个字用不得，换一个吧' }
  return { ok: true, name, reason: '', text: '' }
}

/* ---------------- 时间：云函数是 UTC，全项目统一走 +8 ---------------- */
const TZ = 8 * 3600 * 1000
const pad = n => (n < 10 ? '0' + n : '' + n)

function cnDate(t = Date.now()) {
  return new Date(t + TZ)
}

/** YYYY-MM-DD（+8） */
function dayKey(t = Date.now()) {
  const d = cnDate(t)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

/** 当天已过的秒数（+8） */
function secOfDay(t = Date.now()) {
  const d = cnDate(t)
  return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()
}

/** 小时数（+8），22 点后不计榜用 */
function hourOf(t = Date.now()) {
  return cnDate(t).getUTCHours()
}

/**
 * 当天 23:59:59.999 的时间戳（+8）。
 *
 * 一炷香不能跨子时：香型只有 15/25/45 分钟，跨了天这炷香昨天今天两边都不算，
 * 用户白坐一场。所以 incense.start 用这个值卡住「烧不完就别点」。
 */
function dayEnd(t = Date.now()) {
  const d = cnDate(t)
  d.setUTCHours(0, 0, 0, 0)
  return d.getTime() - TZ + 86400000 - 1
}

/** 前一天 YYYY-MM-DD。跨天补结算要用（昨天燃尽的香，今晨还能收） */
function prevDay(t = Date.now()) {
  return dayKey(t - 86400000)
}

function formatClock(sec) {
  const s = Math.max(0, Math.ceil(sec))
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`
}

/* ---------------- 确定性伪随机 ---------------- */
// FNV-1a。同一个字符串永远同一个数，用于给 NPC 定人设、定相位。
function hash(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * murmur3 的 fmix32：把 32 位的任何一个 bit 变化扩散到全部 32 位。
 *
 * 为什么非加不可：FNV-1a 对「只差最后一个字符」的两个字符串，算出来的数
 * 只差一个常数倍（16777619 × 差）。'no:1#0' … 'no:1#7' 正是这种情况，
 * 于是 h 的高位几乎连号，用 (h >>> 23) % 111 取出来的「打算坐多久」
 * 就是 119/121/123/…/133 —— 同一间房 8 个道友实力只差 14 分钟，
 * 房号直接决定了难度（1 号房要 125 分钟才进前三、2 号房 60 分钟就够）。
 *
 * 加这一步之后，相邻 slot 的结果互不相关，8 个人才真的散得开。
 */
function mix32(h) {
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/* ---------------- NPC：纯函数，不入库 ---------------- */
// 一轮 40 分钟：前 60%（24 分钟）在烧香，后 40% 静坐。
// 每个 slot 的相位错开，所以不会 7 个人同时点香、同时灭。
const NPC_CYCLE = 40 * 60
const NPC_BURN_SEC = Math.round(NPC_CYCLE * 0.6)

function npcPersona(roomId, slot) {
  // 名字用**未雪崩**的 h：相邻 slot 的 h 相差 11（mod 24 的步长），
  // 恰好让 24 个地名轮流走一遍，同房间 8 席必不重名。这条「规律」
  // 在名字上是要的，在数值上是病 —— 所以下面拆成两套。
  const h = hash(roomId + '#' + slot)
  // 其余字段（头像/香型/相位/打算坐多久）用雪崩后的 m：
  // 高 9 位是均匀的，8 个 slot 各取各的，互不牵连。
  const m = mix32(h)
  return {
    name: PLACES[h % PLACES.length] + TITLES[(h >>> 5) % TITLES.length],
    avatar: AVATARS[m % AVATARS.length],
    type: TYPES[(m >>> 7) % TYPES.length],
    phase: (m >>> 9) % 600,          // 0~599 秒的相位偏移（雪崩后 8 个人不会同时点香）
    goalMinutes: 40 + ((m >>> 23) % 111)   // 这位道友「今天打算坐多久」：40~150 分钟（与真人上限同量级）
  }
}

/**
 * 某个 NPC 在 now 这一刻的样子。
 *
 * 【重要】视觉节奏与清气实力是两套账，不要合并：
 *   视觉 —— 40 分钟一轮，60% 时间在烧香。房间看起来一直有人。
 *   实力 —— 按「正常人一天坐 60~180 分钟」折算，随当天进度缓慢上涨。
 *
 * 早先按视觉节奏直接累加 qi（一天 36 炷 × 100）会算出 2000+，
 * 而真人受 150 分钟上限只可能拿到 600 —— 真人永远进不了前三，徽章就废了。
 */
function npcAt(roomId, slot, now) {
  const p = npcPersona(roomId, slot)
  const sod = secOfDay(now)

  // 视觉：在不在烧
  const pos = (sod + p.phase) % NPC_CYCLE
  const burning = pos < NPC_BURN_SEC
  const remainSec = burning ? NPC_BURN_SEC - pos : 0

  // 实力：60~180 分钟折算成清气（按标准香 100/25 分），
  // progress 用 0.8 次幂，白天涨得快、后半夜趋缓，看起来像「今天已经坐过了」
  const dailyQi = Math.round(p.goalMinutes / 25 * 100)
  const progress = Math.pow(Math.min(1, Math.max(0, sod / 86400)), 0.8)
  const qi = Math.round(dailyQi * progress)

  return {
    uid: 'npc_' + slot,
    name: p.name,
    avatar: p.avatar,
    isNpc: true,
    isSelf: false,
    qi,
    state: burning ? 'burning' : 'idle',
    type: p.type.key,
    totalSec: p.type.minutes * 60,
    remainSec: Math.round(remainSec),
    endAt: burning ? now + remainSec * 1000 : 0
  }
}

/** 花名生成（新用户入场用；之后用户可在「我的」页改名，见 room.rename） */
function makePersona(seed) {
  const h = hash('p:' + seed)
  return {
    name: PLACES[h % PLACES.length] + TITLES[(h >>> 5) % TITLES.length],
    avatarId: (h >>> 11) % AVATARS.length
  }
}

/* ---------------- 真人席位 ---------------- */
/**
 * 真人座位渲染。
 *
 * 【名字/头像不存座位】座位里只有 openid + 香状态 + qi，name/avatarId 是 users 的字段，
 * 读的时候由调用方把它们查出来当第三参传进来。理由：花名可改，座位冗余一份就得
 * 每次改名同步两处（还会在 past 里留下旧名）；跟着人走的东西只应该有一份。
 *
 * 第三参 user 可省：settle 冻结昨天名次只用 uid/qi，不需要名字；
 * 老房间座位里可能还残留 name/avatarId，没传 user 时继续用它兜底，平滑过渡。
 */
function realSeat(s, now, user) {
  const burning = s.state === 'burning' && Number(s.endAt) > now
  const remain = burning ? Math.max(0, (s.endAt - now) / 1000) : 0
  const avatarId = user && typeof user.avatarId === 'number' ? user.avatarId : s.avatarId
  return {
    uid: 'u_' + hash(s.openid).toString(36),
    name: (user && user.name) || s.name || '',
    avatar: AVATARS[avatarId] || AVATARS[0],
    isNpc: false,
    isSelf: false,
    qi: Number(s.qi) || 0,
    state: burning ? 'burning' : 'idle',
    type: s.type || 'normal',
    totalSec: Number(s.totalSec) || 0,
    remainSec: Math.round(remain),
    endAt: burning ? Number(s.endAt) : 0
  }
}

/* ---------------- 座位租约（离开判定） ---------------- */
/**
 * 判定「这个人还在不在座」，一句话：now > 租约到期 → 释放。
 *
 * 两套租约，因为两种状态的「合理沉默时长」差一个量级：
 *
 *  焚香中  租约 = endAt + 15 分钟，**与心跳完全无关**。
 *          主路径就是「点香 → 锁屏走开 25/45 分钟」，这期间必然零请求。
 *          若按心跳判，最听话的用户会被最先清走（上一版「离开扣分」就栽在这）。
 *          香尽后再给 15 分钟宽限，等他回来收香；超时才让位。
 *
 *  静坐    租约 = 最后一次请求 + 10 分钟。
 *          待机轮询 60 秒一次、切后台会停；10 分钟 = 容忍连丢 10 次，
 *          够「回一条微信再回来」，又能把「开着不动」的人收掉。
 *
 * 判定必须是纯函数：materialize 要用它把死席当场渲染成道友（0 次写库），
 * 云函数、定时器、测试三处算出来的结果得完全一致。
 */
const BURN_GRACE_SEC = 15 * 60     // 香尽后的宽限
const IDLE_TTL_SEC = 10 * 60       // 静坐租约

/**
 * 这条座位的租约到期时刻（毫秒）。
 *
 * 焚香中：endAt + 15 分钟宽限（香烧完了人还没回来收，再给一刻钟）
 * 静坐中：lastSeenAt + 10 分钟（心跳 5 分钟一次，丢一次写还能活）
 * 老数据没有时间戳：给一个极大的值，永不判死（宁可留着一个幽灵，
 * 也不要把一个真人无声地踢走）。
 */
function seatExpireAt(s) {
  if (!s || !s.openid) return 0
  if (s.state === 'burning') {
    return (Number(s.endAt) || 0) + BURN_GRACE_SEC * 1000
  }
  const seen = Number(s.lastSeenAt) || Number(s.joinedAt) || 0
  return seen ? seen + IDLE_TTL_SEC * 1000 : Number.MAX_SAFE_INTEGER
}

/**
 * 租约还有效吗（= 这个人「在场」，可以续、可以点香、别人不能抢他的位）。
 *
 * 注意：**不在场 ≠ 座位被收回**。过期只是「不再占着不给别人」，
 * 记录仍然留在 seats 里、仍然画在他那个位置上（标记成「暂离」）。
 * 真要收走，得等有个真人进来正好需要那个槽位 —— 见 room.claimSeat。
 */
function seatAlive(s, now) {
  if (!s || !s.openid) return false
  const t = Number(now) || Date.now()
  return t <= seatExpireAt(s)
}

/** 当前还有效的真人座位（死席不算，槽位可以被别人坐） */
function liveSeats(room, now) {
  return ((room && room.seats) || []).filter(s => seatAlive(s, now))
}

/**
 * 这条记录上还挂着一炷「真烧了、但还没入账」的香。
 *
 * 幂等键是 startAt：结算时把 lastSettledStartAt 写成 startAt，就等于打了个钩。
 * 搬进 past、作废之后都还靠它分辨「这条到底结过没有」。
 */
function pendingOf(seat) {
  if (!seat) return false
  const st = Number(seat.startAt) || 0
  return st > 0 && Number(seat.lastSettledStartAt) !== st
}

/**
 * 这人有没有「已经烧完、但还没入账」的香。返回 startAt（同时当幂等键），没有就 0。
 *
 * 为什么非得由云端算：realSeat() 把 state 不是 burning 的席渲染成 endAt: 0，
 * 前端从快照里只看 endAt 根本分不出「没点香」和「烧完了没结算」——
 * 于是进房补收的条件 cloudEndAt > 0 永远不成立，收到推送回来清气还是 0。
 *
 * seats 和 past 都要查：暂离被挤掉、或租约过期搬走后，那条记录会躺在 past 里。
 */
function needSettleOf(room, openid, now) {
  if (!room || !openid) return 0
  const t = Number(now) || Date.now()
  const all = ((room && room.seats) || []).concat((room && room.past) || [])
  for (const s of all) {
    if (!s || s.openid !== openid) continue
    if (!pendingOf(s)) continue
    const end = Number(s.endAt) || 0
    if (end > 0 && end <= t) return Number(s.startAt) || 0
  }
  return 0
}

/**
 * past 裁剪（P2-2）。
 *
 * past 是一条只增不减的流水：一间热闹房一天能被顶掉几十次，每次占座都要把
 * 整份 past 读出来再写回去 —— 数组越长，单次 join 的读写量越大（云数据库单文档
 * 上限 16MB，长到那一天就是写入失败，整间房进不去）。
 *
 * 裁剪规则（从新往旧扫）：
 *  1) 「还没结算」的一律留下 —— 那是别人真烧过、还没入账的香，丢了就是白烧；
 *  2) 同一个人只留最新那条 —— settle 冻结排名只需要「今天在这间房坐过」这一个事实，
 *     早先被顶掉那几次的记录对名次没有增量信息；顺带也保住「past 里的人也要有小札」；
 *  3) 其余按总数封顶在 max（默认 PAST_MAX）。
 */
const PAST_MAX = 40
function prunePast(list, max) {
  const cap = Number(max) > 0 ? Number(max) : PAST_MAX
  const out = []
  const seen = {}
  for (let i = (list || []).length - 1; i >= 0; i--) {
    const s = list[i]
    if (!s) continue
    if (!pendingOf(s)) {
      if (s.openid && seen[s.openid]) continue
      if (out.length >= cap) continue
    }
    if (s.openid) seen[s.openid] = 1
    out.push(s)
  }
  return out.reverse()
}

/**
 * NPC 人设种子。
 *
 * 【别用 room._id】它带日期（`2026-11-24#3`），换天就换一批道友 ——
 * 头注释里说的「每天进来看见的还是那几位道友」就没了。
 * 用房间序号：不管哪一天，3 号房永远是那 8 位道友。
 */
function roomSeed(room) {
  return 'no:' + (Number(room && room.no) || 0)
}

/**
 * 房间 → 快照。
 * 真人按 slot 落位，空槽用 NPC 补满 —— NPC 不存库，所以这里现算。
 *
 * 不再有 keepAll 开关：不管是页面上看房间，还是 settle 冻结昨天的排名，
 * 都算「当天在这间房坐过的所有人」—— 暂离的人只是画淡、标「暂离」，
 * 不会因为 23:40 之后没请求就从榜上消失。
 *
 * 名次与徽章**只算真人**（rankTotal = 真人总数），道友不参与 —— 理由写在
 * 下面排名那一段。NPC 仍然占席、仍然有 qi（只驱动光环亮度），只是不排名。
 */
/**
 * 房间 → 对外快照。users 是可选的 openid → user 文档映射，用来在渲染时
 * 注入真人的花名/头像；调用方按本屋真人一次性查好传进来（见 room/incense 的 usersOf）。
 */
function materialize(room, now, selfOpenid, users) {
  const bySlot = {}
  // 【不再按租约过滤】过期的人照样画在他那个位置上，只是标成「暂离」。
  // 以前的写法是 liveSeats(room, now)：租约一到，这个人立刻被一个 NPC 顶掉 ——
  // 用户切出去 11 分钟回来，发现自己「被换成了一个陌生人」，而他其实只是
  // 忘了回来点一下。现在座位留着，等真有真人需要这个槽位时才挤掉（room.claimSeat）。
  //
  // 排名也跟着按「全部真人座位」算（含暂离）：暂离的人今天挣的清气是他的，
  // 不该因为人走了就从榜上消失（settle 冻结排名读的也是同一份）。
  const seatsSrc = (room && room.seats) || []
  seatsSrc.forEach(s => { bySlot[s.slot] = s })

  const seats = []
  for (let slot = 0; slot < SEAT_COUNT; slot++) {
    const real = bySlot[slot]
    const seat = real ? realSeat(real, now, users && users[real.openid]) : npcAt(roomSeed(room), slot, now)
    if (real && selfOpenid && real.openid === selfOpenid) seat.isSelf = true
    // away = 人不在（租约过了），但位置还给他留着
    if (real && !seatAlive(real, now)) seat.away = true
    seats.push(seat)
  }

  // 排名：**只排真人**，道友(pad)不参与。
  //
  // 为什么不让道友上榜：它们是背景，不是对手。让它们参与排名会有三个后果，
  // 每一个都会让用户觉得「这游戏在耍我」：
  //   1) 房间永远「满 8 席」，所以不管屋里来了几个人，你都在和 7 个假人争前三 ——
  //      「人不满也赢不过」的观感就是这么来的；
  //   2) 同一间房 8 个道友的 goalMinutes 来自哈希的**高位**，而 FNV-1a 对
  //      相邻字符串几乎不散（房 1 是 119~133 分钟 / 房 2 是 50~64），于是
  //      **房间号直接决定难度**：2 号房 300 分拿金，1 号房 600 分才第 1，
  //      而分房是「从 1 号往后填」—— 早来的人全进了最难的那间。
  //      （散度已由 npcPersona 里的 mix32 修掉；这条列在这里是因为它和
  //       「道友该不该上榜」是同一个决策的一部分，不是遗留 bug。）
  //   3) 22:00 截榜后真人停止得分、道友的 qi 还在往 600 涨，名次会自己往下掉；
  //      settle 又恰好用 23:59 冻结，于是小札写的名次比当场看到的更差。
  //
  // 只排真人之后这三条同时消失：名次只在真人之间成立，人少就是人少，
  // 22:00 之后也不会再变。自然人少时名额少 —— 有几个真人就发几个徽章
  // （1 人房给金），这是分房的运气，当福利。
  //
  // 座位不动，只换徽章：重排会让 uid 序列变化，前端整组重建、头像闪一下。
  const realSorted = seats.filter(s => !s.isNpc).sort((a, b) => b.qi - a.qi)
  const rankOfUid = {}
  realSorted.forEach((s, i) => { rankOfUid[s.uid] = i + 1 })

  // 光环：真人按「真人最高分」归一，道友按「道友最高分」归一 —— 两套账。
  //
  // 为什么不共用一个分母：道友不参与排名之后，真人榜的意义变成「你在真人里多强」，
  // 分母混进道友的话，1 人房里那位真人会被 496 分的道友衬成 0.27 亮度
  // —— 满屋子假人最亮、唯一真的人最暗，正好和「不跟道友比」相反。
  // 反过来，如果只按真人归一，7 个道友全是 min(1, 496/400)=1 → 齐刷刷 0.70，
  // 一片死白，「光环=清气」这个视觉信号就没了。
  // 各归各的，两边都保住了：真人之间可比，道友之间还有明暗层次。
  const realMaxQi = Math.max(0, ...realSorted.map(s => s.qi))
  const npcMaxQi = Math.max(0, ...seats.filter(s => s.isNpc).map(s => s.qi))
  const medals = ['gold', 'silver', 'bronze']

  const out = seats.map((s, i) => {
    // 道友的 rank 是 0，不是 8 —— 前端/结算都按「0 = 不参与排名」判，
    // 给个名次数字反而会被当成「排最后一名」。
    const rank = s.isNpc ? 0 : rankOfUid[s.uid]
    const base = Math.max(60, s.isNpc ? npcMaxQi : realMaxQi)
    return {
      uid: s.uid,
      name: s.name,
      avatar: s.avatar,
      isNpc: s.isNpc,
      isSelf: s.isSelf,
      away: !!s.away,
      qi: s.qi,
      rank,
      row: Math.floor(i / COLS),
      col: i % COLS,
      // 0 分不挂徽：刚进房还没点香的人也「第 1」，那是名次不是成绩。
    // 第一名是他，但徽章要等第一炷入账之后才亮 —— 烧完看见金叶浮起来，是这条的正反馈。
    medal: rank >= 1 && rank <= 3 && s.qi > 0 ? medals[rank - 1] : '',
      halo: (0.16 + 0.54 * Math.min(1, s.qi / base)).toFixed(2),
      state: s.away ? 'away' : s.state,
      tag: s.away ? '暂离' : (s.state === 'burning' ? `焚香中 ${formatClock(s.remainSec)}` : '静坐'),
      remainSec: s.remainSec,
      endAt: s.endAt,
      totalSec: s.totalSec
    }
  })

  return {
    // 对外的房号是个定数，不是真实序号 —— 理由见文件头的 DISPLAY_ROOM_NO。
    // 真实房间标识是内部 _id（日期#序号），不外露。
    roomId: DISPLAY_ROOM_NO,
    realCount: out.filter(s => !s.isNpc).length,
    liveCount: out.filter(s => !s.isNpc && !s.away).length,   // 真在场的人数（不含暂离）
    npcCount: out.filter(s => s.isNpc).length,
    // 真人榜的「共几人」：名次的分母。只有 1 个真人时 rankTotal 就是 1，
    // 他排第 1 也确实是「这一桌的第 1」，不是掺了道友算出来的。
    rankTotal: realSorted.length,
    seats: out,
    date: room.date
  }
}

/** 用户可见的 self 摘要（页面用它判断 150 分钟上限、顶栏清气） */
function selfSummary(user) {
  return {
    name: user.name || '',
    dailyQi: Math.round(user.dailyQi || 0),
    totalQi: Math.round(user.totalQi || 0),
    minutes: Math.round(user.minutes || 0),
    sticks: user.sticks || 0
  }
}

/* ================= 本地调试降噪 ================= */
/**
 * 微信开发者工具的「本地调试」把云函数跑在 devtools 自己的常驻 Node 进程里，
 * 数据库请求走 SDK 内部那个基于 keep-alive 的 HTTP 客户端：每发一个请求就往
 * 同一个 socket 上挂一个 'error' 监听，请求结束也不摘。攒到第 11 个，Node 就打印
 *
 *   MaxListenersExceededWarning: Possible EventEmitter memory leak detected.
 *   11 error listeners added to [Socket].
 *
 * 这条是 SDK 的连接复用方式造成的，不是业务代码在泄漏，那些监听也摘不掉
 * （我们拿不到 socket 对象），只能把阈值抬掉。
 *
 * 【只在非云端进程里做】云函数实例活几秒、一次调用最多十来个请求，
 * 到不了 11 个的上限，线上永远看不见这条警告 —— 所以线上一个字节都不改。
 * 判据用 SCF 注入的环境变量：云上是 SCF_FUNCTIONNAME / TENCENTCLOUD_RUNENV，
 * 本地调试两者都没有。
 */
function isCloudRuntime(env) {
  const e = env || {}
  return !!(e.SCF_FUNCTIONNAME || e.TENCENTCLOUD_RUNENV)
}

function quietLocalDebug(env) {
  if (isCloudRuntime(env)) return false
  try {
    // 0 = 不设上限。真正要查泄漏时把这一行注释掉，警告就回来了
    require('events').EventEmitter.defaultMaxListeners = 0
  } catch (e) {
    // 抬不动就算了，一条警告不影响功能
  }
  return true
}

module.exports = {
  SEAT_COUNT,
  TYPES,
  AVATARS,
  PLACES,
  TITLES,
  dayKey,
  prevDay,
  dayEnd,
  secOfDay,
  hourOf,
  formatClock,
  hash,
  npcPersona,
  npcAt,
  makePersona,
  validateName,
  BANNED,
  realSeat,
  seatAlive,
  seatExpireAt,
  liveSeats,
  pendingOf,
  needSettleOf,
  prunePast,
  PAST_MAX,
  roomSeed,
  materialize,
  selfSummary,
  isCloudRuntime,
  quietLocalDebug,
  NPC_CYCLE,
  NPC_BURN_SEC,
  BURN_GRACE_SEC,
  IDLE_TTL_SEC
}
