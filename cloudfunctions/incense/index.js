/**
 * 云函数 incense：点香 / 收香 / 补结算
 *
 *   action: 'start'   { type: 'short'|'normal'|'long' }
 *   action: 'finish'  （不带参数 —— 成没成功由服务端算，客户端说了不算）
 *   定时触发（30 分钟）  补结算：给「香烧完了、但人再也没回来收」的那炷入账
 *
 * 【这个函数是整个后端唯一能改 qi 的地方。】四条防篡改：
 *  1) 香型只认白名单三值，客户端传 'hack' 或 'long' 改不出多余清气
 *  2) endAt 由服务端 now 算，不信客户端上报的时间
 *  3) finish 时用 (now - startAt) 反推真实经过时长，不足 totalSec - 3 秒一律不给分
 *  4) 补结算不抢「还在座的人」：还活着的一律留给他自己点收香，
 *     否则前端的「+100 清气」提示会变成「+0」。只兜「已经确定回不来」的
 *     —— 座位过了租约（= 香尽 + 15 分钟宽限）或已经进了 past。
 *
 * 幂等键是 seat.startAt：同一炷香无论结算几次，只算一次。
 * 双端同时收香、断网重试、补结算与真人收香撞车，都不会重复加分。
 *
 * 【座位兜底】点香前先确认「我还坐着」。座位可能因为静坐超时被后来的人顶掉，
 * 也可能换房后 user.roomId 还指着旧房 —— 这两件事用户都没做错，不该回
 * 「云深不知处」。start 会先补结算、再让 room 重新入座一次，然后照常点香。
 *
 * 【子时规则】一炷香不能跨天，两头都堵：
 *  1) start 时 endAt 超过 23:59:59.999 直接拒（reason: crossday）。
 *     不拒的话，23:59 点的人会坐满 25 分钟、收到一句「已燃尽」、一分没有。
 *  2) 香在 23:58 燃尽、人 00:02 才回来点收 —— 归属日按 endAt 算，
 *     照样算昨天，账补进昨天的小札（report / pendingReport）+ 累计修为。
 *  3) 昨天燃尽、人再没回来：sweep 在子时后 6 小时内连昨天的房间一起扫。
 *     过窗口就不认了，并把残留标成「已结算但没分」，别留 burning 尸体。
 */

const cloud = require('wx-server-sdk')
const https = require('https')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const L = require('./lib')

// 本地调试降噪：devtools 的常驻进程里 SDK 会往同一个 socket 反复挂 error 监听，
// 攒到 11 个就刷 MaxListenersExceededWarning（详见 lib.quietLocalDebug）。云端不受影响。
L.quietLocalDebug(process.env)

const USERS = 'users'
const ROOMS = 'rooms'

// 与 utils/config.js 的 RULES 保持一致
const DAILY_MINUTES_CAP = 150
const NO_RANK_HOUR = 22
const TOLERANCE_MS = 3000        // 与 PRD 一致：容差 3 秒
const PAGE = 50                  // 补结算扫描每页房间数

const TEXT = {
  cap: '今日已经足够，去喝杯水吧',
  offline: '云深不知处，稍后再试',
  stale: '稍后再试',
  crossday: '子时将近，这一炷烧不完，明日再点'
}

// 「昨天燃尽、今晨才回来收」的补收窗口：只认子时后 6 小时内。
// 再晚就不认了 —— 否则「昨天点一炷放着不烧、今晚来领」也能过。
const CROSSDAY_MS = 6 * 3600 * 1000

// 燃尽提醒：一次性订阅模板（公众平台「签到提醒」512，thing1 + time48）。
// 一次授权换一条下发，正好对应一炷香 —— 不需要长期订阅那种类目资质。
const REMIND_TPL = 'RpS7PJgECfw7lAIdL2xsnh415rmWVengzaFm8Va_Ch4'
const REMIND_WORDS = '竹舍这一炷香燃尽了，起身活动一下'
const NOTIFY_WINDOW_MS = 10 * 60 * 1000   // 只补刚燃尽的，太旧的推送没意义
const FOREGROUND_FRESH_MS = 60000         // 前台心跳多久算新鲜

// 【HTTP 兜底通道】云调用 openapi 走的是微信云开发私有协议，token 由容器注入。
// 社区里 -501007 missing/invalid wxCloudApiToken 是已知顽疾：一旦某个容器里
// token 失效就持续报，测试面板/外部 SDK 触发尤其容易中招，没有官方彻底修复。
// 所以下发订阅消息保留一条 HTTP 通道：AppID+AppSecret 换 access_token 后
// 直接打微信服务端接口，完全不依赖 wxCloudApiToken。
// AppSecret 只配在云函数环境变量 WX_APPSECRET 里，绝不写进代码/仓库。
const WX_APPID = (process.env.WX_APPID || 'wx0df2faf6812e9352').trim()
const WX_APPSECRET = (process.env.WX_APPSECRET || '').trim()
let cachedAccessToken = null   // { value, expireAt }，云函数容器复用期间有效

function typeByKey(key) {
  return L.TYPES.find(t => t.key === key) || null
}

async function getUser(openid) {
  try {
    const res = await db.collection(USERS).doc(openid).get()
    return (res && res.data) || null
  } catch (e) {
    return null
  }
}

/**
 * 本屋真人 user 文档（openid → user），快照渲染时注入花名/头像。
 * 与 room 云函数同一口径：座位只存 openid，名字只在 users 里有一份，
 * 一次 where _id in 拿齐，不按人头发读。
 */
async function usersOf(room) {
  const ids = []
  ;((room && room.seats) || []).forEach(s => {
    if (s && s.openid && ids.indexOf(s.openid) < 0) ids.push(s.openid)
  })
  if (!ids.length) return {}
  try {
    const res = await db.collection(USERS)
      .where({ _id: db.command.in(ids) })
      .limit(100)
      .get()
    const map = {}
    ;((res && res.data) || []).forEach(u => { if (u && u._id) map[u._id] = u })
    return map
  } catch (e) {
    console.warn('[incense.usersOf] 批量读用户失败，快照按无注入渲染：', (e && e.message) || e)
    return {}
  }
}

async function getRoom(roomId) {
  if (!roomId) return null
  try {
    const res = await db.collection(ROOMS).doc(roomId).get()
    return (res && res.data) || null
  } catch (e) {
    return null
  }
}

async function snapshotOf(room, openid, now) {
  if (!room) return null
  const users = await usersOf(room)
  const snapshot = L.materialize(room, now, openid, users)
  // 和 room.respond 同一口径：烧完未结算时把 startAt 带出去，
  // 前端进房补收不能再只看 endAt（realSeat 会把它清成 0）。
  snapshot.needSettle = L.needSettleOf(room, openid, now)
  // 权威 self 也要带：room.respond 里有，这里漏了的话，补收成功后
  // applySnapshot(res.snapshot) 会让 this._self 留在旧值，顶栏读不到刚加的清气。
  // 换过房的人尤其明显——香在旧房结算，当前房的席位 qi 还是 0，
  // 但 users.dailyQi 已经涨了，顶栏必须认这个权威值。
  const u = users && users[openid]
  if (u) snapshot.self = L.selfSummary(u)
  return snapshot
}

/** 这一炷还没结算？（有 startAt 且幂等键没对上）
 *  规则放在 lib 里：past 裁剪（prunePast）要用同一条判据，两处写岔了就会
 *  把「还没入账的香」当旧流水裁掉。 */
const pendingOf = L.pendingOf

/** 某天的成绩已经冻结成多少分钟（跨天补记时用来算 150 分钟上限） */
function frozenMinutes(u, day) {
  if (u.pendingReport && u.pendingReport.date === day) return Math.round(u.pendingReport.minutes || 0)
  if (u.report && u.report.date === day) return Math.round(u.report.minutes || 0)
  return 0
}

/**
 * 把「昨天燃尽、今晨才收」的成绩补进昨天的小札。
 *
 * 为什么是补写而不是重算：00:05 已经按当时的数字冻结了名次，重算要重扫全房，
 * 不划算；而且这类跨天的香必然 22 点后点（noRank），本来就不进榜。
 * 这里只把小札上「坐了几分钟 / 几炷 / 多少清气」补对，别让用户看到一炷白烧。
 */
function reportPatch(u, day, add) {
  const pr = u.pendingReport && u.pendingReport.date === day ? u.pendingReport : null
  const rp = u.report && u.report.date === day ? u.report : null
  const cur = pr || rp
  if (!cur) return null
  const next = Object.assign({}, cur, {
    qi: Math.round((Number(cur.qi) || 0) + add.qi),
    minutes: Math.round((Number(cur.minutes) || 0) + add.minutes),
    sticks: (Number(cur.sticks) || 0) + add.sticks
  })
  return pr ? { pendingReport: next } : { report: next }
}

/**
 * 把结算后的记录写回房间。
 *
 * release=true 时把它从 seats 搬进 past —— 这是「定时器给已过期的座位兜底结算」用的：
 * 结算完不能让它继续占着席位，否则它虽然已经判死，但 lastSeenAt 一刷新就复活 10 分钟，
 * 顶栏的「真人 n」会多算一个人，槽位也白占着。
 */
function roomWriteData(room, listKey, i, rec, now, release) {
  if (!release) {
    const list = ((listKey === 'past' ? room.past : room.seats) || []).slice()
    list[i] = rec
    return listKey === 'past' ? { past: list, updatedAt: now } : { seats: list, updatedAt: now }
  }
  const seats = (room.seats || []).slice()
  seats.splice(i, 1)
  return {
    seats,
    // past 裁剪：一间房一天能被顶掉几十次，只顾着追加的话这条数组会一直长，
    // 每次占座都要整份读出来再写回去（单文档 16MB 上限，长到那天整间房进不去）。
    // 规则见 lib.prunePast：未结算的一律留，同一个人只留最新一条。
    past: L.prunePast((room.past || []).concat([Object.assign({}, rec, { releasedAt: now })])),
    updatedAt: now
  }
}

/**
 * 结算一条座位记录（seats 或 past 都能用）。
 *
 * 为什么要能结算 past：座位过了租约会被搬进 past，但那炷香是真的烧了。
 * 不认 past，就会出现「我明明坐了 25 分钟，回来一分没有」。
 *
 * 归属日按 seat.endAt 算，不是按 now：香 23:58 燃尽、用户 00:02 才点收香，
 * 这一炷算昨天的。以前这里直接判 u.day !== today 就失效，于是「燃尽了、
 * 只差一分钟没点收」也白烧 —— 而且一句提示都没有。
 *
 * 两种写法：
 *   同一日（u.day === 归属日）→ 正常加 minutes / sticks / dailyQi / totalQi
 *   已跨天（u.day 已是今天）→ 昨天的当日字段早被 rollover 清零并冻结进小札，
 *     所以补写 report / pendingReport 里的 qi / minutes / sticks，再单独加 totalQi
 *     （累计不清零，跨天照加）。今天的 dailyQi / minutes 一个都不碰。
 *
 * opts.keepDead：人不在，但位置留着（不搬 past、也不刷 lastSeenAt）。
 * opts.notify：记一条 user.pendingGain，等用户回来时由 room.join 带出去。
 * opts.release：结算完把这条记录搬进 past（保留给「确实要腾槽位」的场景）。
 */
async function settleRecord(openid, roomId, listKey, now, opts) {
  const opt = opts || {}
  const tx = await db.startTransaction()
  try {
    const uDoc = await tx.collection(USERS).doc(openid).get()
    const u = (uDoc && uDoc.data) || null
    if (!u) {
      await tx.rollback()
      return { ok: false, reason: 'nouser', text: TEXT.offline }
    }

    const rDoc = await tx.collection(ROOMS).doc(roomId).get()
    const r = (rDoc && rDoc.data) || null
    if (!r) {
      await tx.rollback()
      return { ok: false, reason: 'noroom', text: TEXT.offline }
    }

    const list = ((listKey === 'past' ? r.past : r.seats) || []).slice()
    // 必须找「还没结算的那条」，不能只找第一条：同一天被释放过两次的人，
    // past 里会躺着两条自己的记录（早的那条已结算、晚的那条刚烧满）。
    // 以前用 findIndex(s => s.openid === openid) 会命中早的那条，直接返回 already，
    // 于是刚烧满的这炷只能等 sweep —— 用户点了收香却拿到 0。
    const i = list.findIndex(s => s.openid === openid && pendingOf(s))
    if (i < 0) {
      await tx.rollback()
      const any = list.some(s => s.openid === openid)
      if (!any) return { ok: false, reason: 'noroom', text: TEXT.offline }
      return { ok: true, gain: 0, already: true, snapshot: await snapshotOf(r, openid, now) }
    }

    const seat = list[i]
    const startAt = Number(seat.startAt) || 0
    // 事务里再确认一次幂等键：防止两个端同时进来，各加一次
    if (!startAt || Number(seat.lastSettledStartAt) === startAt) {
      await tx.rollback()
      return { ok: true, gain: 0, already: true, snapshot: await snapshotOf(r, openid, now) }
    }

    const endAt = Number(seat.endAt) || startAt
    const day = L.dayKey(endAt)              // 这一炷算哪天
    const today = L.dayKey(now)

    // 只认「今天」和「昨天」。再往前不翻旧账，跨天也只在 6 小时窗口内补收
    if (day !== today) {
      if (day !== L.prevDay(now) || now - endAt > CROSSDAY_MS) {
        await tx.rollback()
        return { ok: false, reason: 'stale', text: TEXT.stale }
      }
    }

    const type = typeByKey(seat.type) || L.TYPES[1]
    const totalMs = type.minutes * 60 * 1000
    const elapsed = now - startAt
    const success = elapsed >= totalMs - TOLERANCE_MS

    const base = Object.assign({}, seat, {
      state: 'idle', startAt: 0, endAt: 0, remainSec: 0,
      lastSettledStartAt: startAt
    })
    // 只有「真人自己点收香」才算一次续约。定时器补结算一条已经过期的记录时
    // 不能刷 lastSeenAt —— 那会让刚判死的座位复活 10 分钟（占着席位又算一个真人）。
    //
    // keepDead：座位上的人不在，但位置还要留着（现在租约到期不赶人，见 room.claimSeat）。
    // 这种情况下既要「不刷 lastSeenAt」，又要「不搬进 past」—— 两个开关分开。
    if (!opt.release && !opt.keepDead) base.lastSeenAt = now

    // 提前收香（客户端不该这么做）：这一炷作废，不加不减。
    // 注意不加「扣分」—— 惩罚离开正是上一轮刚修掉的问题。
    if (!success) {
      list[i] = base
      await tx.collection(ROOMS).doc(roomId).update({
        data: roomWriteData(r, listKey, i, base, now, opt.release)
      })
      await tx.commit()
      const room = await getRoom(roomId)
      return {
        ok: true, gain: 0, early: true,
        wantSec: Math.round(totalMs / 1000), gotSec: Math.round(elapsed / 1000),
        snapshot: day === today ? await snapshotOf(room, openid, now) : null
      }
    }

    // 每日 150 分钟上限：超出部分不再计入清气，但真实分钟数照记
    const sameDay = u.day === day
    const usedMin = sameDay ? (u.minutes || 0) : frozenMinutes(u, day)
    const left = Math.max(0, DAILY_MINUTES_CAP - usedMin)
    const countedMin = Math.min(type.minutes, left)
    const gain = Math.round(type.qi * (countedMin / type.minutes))
    const noRank = !!seat.noRank
    const qiGain = noRank ? 0 : gain

    list[i] = Object.assign(base, { qi: (Number(seat.qi) || 0) + qiGain })

    let uData
    if (sameDay) {
      // 【必须也合并一次小札】u.day 还是昨天，说明用户没调过 room.join（没 rollover）——
      // 昨晚 00:05 的定时器已经按当时的数字把 pendingReport 冻结了，
      // 这里只加 u.minutes 的话，明早 rollover 认领的是 pendingReport，
      // 这一炷的 25 分钟 / 1 炷就静默消失了（totalQi 涨了，小札没涨）。
      // 当天没冻结记录时 reportPatch 返回 null，白天的正常路径完全不受影响。
      uData = Object.assign({
        minutes: (u.minutes || 0) + type.minutes,
        sticks: (u.sticks || 0) + 1,
        dailyQi: (u.dailyQi || 0) + qiGain,
        totalQi: (u.totalQi || 0) + gain,     // 累计不清零，22 点后也加
        lastActiveAt: now
      }, reportPatch(u, day, { qi: qiGain, minutes: type.minutes, sticks: 1 }))
    } else {
      // 跨天补记：昨天的当日字段已经不在了，只能往小札里补
      uData = Object.assign(
        { totalQi: (u.totalQi || 0) + gain, lastActiveAt: now },
        reportPatch(u, day, { qi: qiGain, minutes: type.minutes, sticks: 1 })
      )
    }

    // 【用户不在场时的到账凭据】定时器补结算完，人可能几小时后才回来 ——
    // 那时候客户端只看到「我不在烧香」，会以为这一炷白烧了（一分没有）。
    // 这里记一笔 pendingGain，room.join 回来时随响应带一次（带完即清），
    // 前端弹「刚才那炷香已入账 +N 清气」。真人自己点收香不需要，
    // 他当场就能看到「一炷清欢 +N」。
    if (opt.notify) {
      uData.pendingGain = {
        qi: qiGain,
        gain,
        minutes: type.minutes,
        sticks: 1,
        endAt,
        date: day
      }
    }

    await tx.collection(USERS).doc(openid).update({ data: uData })
    await tx.collection(ROOMS).doc(roomId).update({
      data: roomWriteData(r, listKey, i, list[i], now, opt.release)
    })
    await tx.commit()

    const room = await getRoom(roomId)
    return {
      ok: true,
      gain,
      qiGain,
      capped: countedMin < type.minutes,
      minutes: type.minutes,
      noRank,
      crossDay: !sameDay,
      // 跨天补记时不能把昨天的房间推给前端 —— 他人在今天的房里，
      // 套上昨天的快照会把同席的人换成一堆旧面孔。交给 finish 重新取今天的。
      snapshot: day === today ? await snapshotOf(room, openid, now) : null
    }
  } catch (e) {
    try { await tx.rollback() } catch (_) {}
    console.error('[incense.settleRecord] 事务失败', e)
    return { ok: false, reason: 'conflict', text: TEXT.offline }
  }
}

/* ================= 座位兜底 ================= */
/** 我在这间房里的座位（不在就是 null） */
async function mySeat(user, openid) {
  const room = await getRoom(user.roomId)
  const seat = room && (room.seats || []).find(s => s.openid === openid)
  return { room, seat }
}

/**
 * 座位没了 → 让 room 云函数重新入座一次。
 *
 * 座位会以两种方式消失，而这两种都不是用户做错了什么：
 *   ① 静坐超时被后来的人顶掉（整条记录搬进了 room.past）；
 *   ② 换过房，user.roomId 还指着一间已经没有我的房。
 * 这两种情况下「点香」是完全合法的动作，早先却直接回 noroom，用户看到的是
 * 「云深不知处」—— 明明没做错任何事。
 *
 * 为什么不在这里复制一份分房逻辑：扫房 / 事务占座 / 开新房是全项目最需要
 * 单一真相的一段，复制第二份，两份一定会漂（谁先改谁后改都会漏）。
 * room.join 本身是幂等的、自带全部分房规则，调它最省事。
 *
 * 关于 OPENID：云函数调用链上身份会透传，room 取到的就是同一个人。
 * 万一没透传，room 只会返回 no-openid（一个字节都不会写脏），
 * 这里照旧报 noroom —— 失败方向是安全的。
 */
async function reseat() {
  try {
    const res = await cloud.callFunction({ name: 'room', data: { action: 'join' } })
    const r = (res && res.result) || null
    if (r && r.ok) return r
    console.warn('[incense] 重新入座被拒：', r && r.reason)
    return null
  } catch (e) {
    console.warn('[incense] 重新入座失败：', (e && e.message) || e)
    return null
  }
}

/* ================= start ================= */
async function start(openid, typeKey) {
  const now = Date.now()
  const today = L.dayKey(now)

  const type = typeByKey(typeKey)
  if (!type) return { ok: false, reason: 'bad-type', text: TEXT.offline }

  let user = await getUser(openid)
  if (!user || user.day !== today) return { ok: false, reason: 'stale', text: TEXT.stale }

  let { seat } = await mySeat(user, openid)

  // 座位不在，或被顶掉/已过租约 → 先补结算、再重新入座，然后继续点香。
  //
  // 顺序不能反：finish 会把这间房里还挂着的那炷结掉、把席位 qi 补到当日累计，
  // 之后 room.join 新建的座位才会带着正确的 qi（claimSeat 是拿 user.dailyQi
  // 初始化的）。反过来先入座再结算，新座位会停在 0，榜和席位又两张皮。
  //
  // 判断用 seatAlive 而不只是「有没有 seat」：一条过了租约的记录还躺在 seats 里时，
  // 别人随时可以把那个槽位拿走；直接在它上面点火，等于点着一条随时会被搬走的记录。
  if (!seat || !L.seatAlive(seat, now)) {
    // 幂等：没东西可结就返回 already
    await finish(openid)
    user = await getUser(openid)
    if (!user || user.day !== today) return { ok: false, reason: 'stale', text: TEXT.stale }

    seat = (await mySeat(user, openid)).seat
    // 座位还在（刚被 finish 续约了）→ 原座继续，不用折腾换房
    if (!seat || !L.seatAlive(seat, now)) {
      const joined = await reseat()
      if (!joined) return { ok: false, reason: 'noroom', text: TEXT.offline }
      user = await getUser(openid)
      if (!user || user.day !== today) return { ok: false, reason: 'stale', text: TEXT.stale }
      seat = (await mySeat(user, openid)).seat
      if (!seat) return { ok: false, reason: 'noroom', text: TEXT.offline }
    }
  }

  // 已经在烧：幂等返回原 endAt。客户端连点 / 重试都不该报错，
  // 更不该把 endAt 往后推（那等于白送时长）。
  //
  // 多设备场景：在 A 设备点了香，打开 B 设备时轮询还没回来、界面还显示「待点燃」，
  // 这时在 B 上又点一次就会走到这里。必须把**原炷**的权威字段整包回传：
  // 前端要靠它们恢复真实进度（时钟/香杆/类型/是否入榜），一台设备一次点击
  // 不该把另一台点着的香重置成满格，更不该给这一炷重新判定入榜。
  if (seat.state === 'burning' && Number(seat.endAt) > now) {
    return {
      ok: true,
      type: seat.type || type.key,
      startAt: Number(seat.startAt) || now,
      totalSec: Number(seat.totalSec) || 0,
      endAt: Number(seat.endAt),
      noRank: !!seat.noRank,
      serverNow: now,
      resumed: true
    }
  }

  // 上一炷烧完了、但客户端没来收（关掉 App、断网、锁屏后没回前台）。
  // 这时如果直接开新的一炷，startAt 会被覆盖，用户那 25 分钟就白烧了。
  // 所以先替它结算 —— settleRecord 自己带幂等键，重复调用是安全的。
  if (pendingOf(seat) && now >= Number(seat.endAt || 0)) {
    const pending = await finish(openid)
    // stale = 这炷已经过了子时宽限，finish 顺手把它标作废了 —— 它不挡新的一炷。
    // 其余失败（事务冲突之类）先别开新香：宁可让用户点两次，也不要把没入账的时长覆盖掉
    if (!pending || (!pending.ok && pending.reason !== 'stale')) {
      return { ok: false, reason: 'conflict', text: TEXT.offline }
    }
    user = await getUser(openid)
    if (!user || user.day !== today) return { ok: false, reason: 'stale', text: TEXT.stale }
    seat = (await mySeat(user, openid)).seat
    if (!seat) return { ok: false, reason: 'noroom', text: TEXT.offline }
  }

  // 上限放在补结算之后判：不然刚补的那一炷把分钟数顶满了，这里还会放行
  if ((user.minutes || 0) >= DAILY_MINUTES_CAP) {
    return { ok: false, reason: 'cap', text: TEXT.cap }
  }

  const endAt = now + type.minutes * 60 * 1000

  // 一炷香不能跨子时。
  //
  // 跨天的那一炷，昨天和今天两边都不算（昨天的名额已冻结，今天又不该认），
  // 用户会白坐 15/25/45 分钟，然后收到一句「已燃尽」、一分没有。
  // 与其事后作废，不如现在就别让他点 —— 这才是「不惩罚听话用户」。
  // 阈值：短香 23:45、标准香 23:35、长香 23:15。
  if (endAt > L.dayEnd(now)) {
    return { ok: false, reason: 'crossday', text: TEXT.crossday, maxEndAt: L.dayEnd(now) }
  }

  // 22 点后开始的一炷不计榜。在 start 时就定下来，
  // 否则 21:59 点的香会在 22:24 结算时被误判成「不计榜」。
  const noRank = L.hourOf(now) >= NO_RANK_HOUR

  const tx = await db.startTransaction()
  try {
    const cur = await tx.collection(ROOMS).doc(user.roomId).get()
    const seats = (cur && cur.data && cur.data.seats) || []
    const i = seats.findIndex(s => s.openid === openid)
    if (i < 0) {
      await tx.rollback()
      return { ok: false, reason: 'noroom', text: TEXT.offline }
    }

    const next = seats.slice()
    next[i] = Object.assign({}, seats[i], {
      state: 'burning',
      type: type.key,
      totalSec: type.minutes * 60,
      startAt: now,
      endAt,
      noRank,
      lastSettledStartAt: 0,
      lastSeenAt: now          // 点香本身就是一次请求，顺手续约
    })

    await tx.collection(ROOMS).doc(user.roomId).update({
      data: { seats: next, updatedAt: now }
    })
    await tx.commit()
  } catch (e) {
    try { await tx.rollback() } catch (_) {}
    console.error('[incense.start] 事务失败', e)
    return { ok: false, reason: 'conflict', text: TEXT.offline }
  }

  // startAt 是订阅提醒的去重键，前端拿到后要回传 markRemind，必须一并给出
  return { ok: true, type, startAt: now, endAt, noRank, serverNow: now }
}

/* ================= finish ================= */
/** 今天的房间快照（跨天补记后不能用昨天那间的快照，会把同席的人换掉） */
async function todaySnapshot(openid, user, now) {
  const today = L.dayKey(now)
  const ids = []
  if (user.roomId && String(user.roomId).indexOf(today + '#') === 0) ids.push(user.roomId)
  if (user.homeNo) ids.push(`${today}#${user.homeNo}`)
  for (const id of ids) {
    const r = await getRoom(id)
    if (r && r.date === today) return await snapshotOf(r, openid, now)
  }
  return null
}

async function finish(openid) {
  const now = Date.now()
  const today = L.dayKey(now)

  const user = await getUser(openid)
  if (!user) return { ok: false, reason: 'nouser', text: TEXT.offline }
  if (user.day !== today && user.day !== L.prevDay(now)) {
    return { ok: false, reason: 'stale', text: TEXT.stale }
  }

  // 候选房间按「最可能还烧着的那间」排：
  //   今天的房 → 昨天 homeNo 那间（跨天后 roomId 被清空，只能靠房号反推）
  //   → orphanRoom（换过房的人，旧房间的 past 里可能还躺着一条）
  //
  // 以前只认 user.roomId 一间，于是「香 23:58 燃尽、00:02 才回来点收」
  // 找不到任何记录，静默返回 gain 0。
  const ids = []
  const push = id => { if (id && ids.indexOf(id) < 0) ids.push(id) }
  push(user.roomId)
  if (user.homeNo) push(`${today}#${user.homeNo}`)
  if (user.homeNo) push(`${L.prevDay(now)}#${user.homeNo}`)
  push(user.orphanRoom)

  let gain = 0
  let qiGain = 0
  let mins = 0
  let settledAny = false
  let early = false
  let capped = false
  let stale = false

  for (const roomId of ids) {
    const room = await getRoom(roomId)
    if (!room) continue

    const seat = (room.seats || []).find(s => s.openid === openid)
    let key = ''
    if (pendingOf(seat)) key = 'seats'
    else if ((room.past || []).some(s => s.openid === openid && pendingOf(s))) key = 'past'
    if (!key) continue

    const r = await settleRecord(openid, roomId, key, now)
    if (r && r.ok) {
      settledAny = true
      gain += Number(r.gain) || 0
      qiGain += Number(r.qiGain) || 0
      mins += Number(r.minutes) || 0
      if (r.early) early = true
      if (r.capped) capped = true
    } else if (r && r.reason === 'stale') {
      // 过了 6 小时补收窗口：不认这一炷，但也别让它以 burning 的样子
      // 一直躺在昨天的房间里（sweep 过了窗口就不再扫了）
      stale = true
      await voidRecord(roomId, key, openid, now)
    }
  }

  const snapshot = await todaySnapshot(openid, user, now)

  if (!settledAny) {
    if (stale) return { ok: false, reason: 'stale', text: TEXT.stale, snapshot }
    // 没在烧，或这一炷已经结算过 → 幂等返回
    return { ok: true, gain: 0, already: true, snapshot }
  }

  return {
    ok: true,
    gain,
    qiGain,
    minutes: mins,
    capped,
    early: early || undefined,
    snapshot
  }
}

/* ================= sweep：补结算 ================= */
/**
 * 把一条已经没救的记录标成「已结算但不给分」，别再让它以 burning 的样子躺一年。
 * 幂等键照写（lastSettledStartAt = startAt），所以不会被反复扫到。
 */
async function voidRecord(roomId, listKey, openid, now) {
  const tx = await db.startTransaction()
  try {
    const doc = await tx.collection(ROOMS).doc(roomId).get()
    const r = (doc && doc.data) || null
    if (!r) { await tx.rollback(); return false }

    const list = ((listKey === 'past' ? r.past : r.seats) || []).slice()
    const i = list.findIndex(s => s.openid === openid)
    if (i < 0) { await tx.rollback(); return false }

    const st = Number(list[i].startAt) || 0
    list[i] = Object.assign({}, list[i], {
      state: 'idle', startAt: 0, endAt: 0, remainSec: 0, lastSettledStartAt: st
    })
    await tx.collection(ROOMS).doc(roomId).update({
      data: listKey === 'past' ? { past: list, updatedAt: now } : { seats: list, updatedAt: now }
    })
    await tx.commit()
    return true
  } catch (e) {
    try { await tx.rollback() } catch (_) {}
    console.error('[incense.voidRecord] 事务失败', e)
    return false
  }
}

/**
 * 扫房间，给「香已经烧完、人也没回来收」的那炷入账。
 *
 * 今天：
 *   ① seats 里只碰「已经过了租约」的记录（= 香尽后又熬过 15 分钟宽限）。
 *      还活着的人一律不碰 —— 抢先结算会让他回来看到「+0 清气」，比不给更糟。
 *      早先这里只看 past，而 past 只有「有人来占这个空位」时才会有东西进去，
 *      于是「白天手机没电、当天再没人进这间房」的那炷永远不结算（一分不给）。
 *   ② past 里的照常结算（已经确定回不来的人）。
 *   ③ 结算完**留在原位**（keepDead）：租约到期不等于把人赶出房间，
 *      只有真有真人需要这个槽位时才会被挤掉。结算完顺手记一条 pendingGain，
 *      用户下次进门时告诉他「刚才那炷已入账」。
 *
 * 昨天（子时后 6 小时内）：
 *   过了零点，任何人都已经不在昨天的房里坐着了，那些 seats 只可能是
 *   「香燃尽、人没回来」。不补，它们就永远停在 burning，而且谁也再不会读到这间房。
 *   昨天不 notify：跨天的香不进榜，说「已入账」会和今天的小札对不上。
 *
 * 跨天燃烧的残留（现在 start 已经拦住，只可能是历史数据）直接标作废：
 *  它昨天今天都不该算，留着只会让「真人 n」虚高。
 */
/* ================= 燃尽提醒 =================
 * 前端点香时同步弹一次性订阅授权，授权成功调 action:'remind' 记下 startAt。
 * 这里每分钟扫一次刚燃尽的炷，按用户是否在前台分流：
 *   前台 —— 只记一笔，提示音由页面自己的定时器播（后台播不了声音）
 *   后台 —— 发一条订阅消息
 * 去重键是 user.notifiedStartAt：同一炷只提醒一次，避免「收到推送 + 回前台又响一声」。
 *
 * 订阅记录写在 users 而不是座位上：心跳会整包覆盖 room.seats，
 * 写在座位上的 remind 标记随时会被抹掉。
 */

/** 前端拿到订阅授权后上报：认当前正烧着的那炷，并记下小程序版本。
 *  miniprogramState 必须按用户实际用的版本下发，写死 formal 的话
 *  开发版/体验版永远收不到消息 —— 它们在微信眼里是三个不同的小程序。 */
const STATES = ['developer', 'trial', 'formal']
function stateOf(s) { return STATES.indexOf(s) >= 0 ? s : 'formal' }

/** 取某个版本的前台状态。按 u.miniprogramState（点香时授权的版本）取，
 *  不回退旧的单字段 —— 旧字段被多端共写正是漏推根源，宁可当「没上报」
 *  判成后台多推一条，也别把真机的推送吞掉。 */
function presenceOf(u, state) {
  const p = u && u.presence && u.presence[stateOf(state)]
  return p && typeof p === 'object' ? p : null
}

async function markRemind(openid, startAt, miniprogramState) {
  const user = await getUser(openid)
  if (!user || !user.roomId) return { ok: false, reason: 'stale' }
  const room = await getRoom(user.roomId)
  const seats = (room && room.seats) || []
  const s = seats.find(x => x && x.openid === openid && x.state === 'burning' && Number(x.endAt) > Date.now())
  const cur = s ? Number(s.startAt) : 0
  if (!cur || (Number(startAt) && Number(startAt) !== cur)) {
    return { ok: false, reason: 'not-burning' }
  }
  // notifiedStartAt 归零：这是新的一炷，允许再提醒一次
  await db.collection(USERS).doc(openid).update({
    data: {
      remindStartAt: cur,
      notifiedStartAt: 0,
      miniprogramState: stateOf(miniprogramState)
    }
  })
  return { ok: true, startAt: cur }
}

/** 页面 onShow/onHide 上报。只记时间戳——后端不信任「客户端说自己在前台」，
 *  所以超过 FOREGROUND_FRESH_MS 没续报就当后台，宁可多推一条也别漏。
 *
 *  按版本隔离：模拟器和真机常登同一个微信号（同一 openid），共用一个
 *  foreground 字段时，模拟器每 30 秒续的前台会把已关掉微信的真机盖成前台，
 *  notifyDue 就跳过推送去等本地提示音 —— 结果两头都没有。分开存互不影响。 */
async function presence(openid, foreground, miniprogramState) {
  if (!openid) return { ok: false, reason: 'no-openid' }
  const state = stateOf(miniprogramState)
  await db.collection(USERS).doc(openid).update({
    data: { ['presence.' + state]: { foreground: !!foreground, at: Date.now() } }
  })
  return { ok: true, state }
}

function formatNotifyTime(ms) {
  // 云函数跑在 UTC，竹舍按北京时间显示，别让消息里的完成时间差 8 小时
  const d = new Date(Number(ms) + 8 * 3600 * 1000)
  const p = n => String(n).padStart(2, '0')
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

// 最近一次下发结果，给 testPush 带回测试面板，排查时不用翻日志。
// cloudErr / httpErr 分开存：云调用挂了自动切 HTTP 时两边信息都留着。
let lastNotifyErr = null
let lastNotifyVia = ''

function httpRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => {
        let json = null
        try { json = raw ? JSON.parse(raw) : null } catch (e) { /* 非 JSON 当失败处理 */ }
        resolve({ status: res.statusCode, json, raw })
      })
    })
    req.on('error', reject)
    req.setTimeout(8000, () => req.destroy(new Error('HTTP 请求超时')))
    if (body) req.write(body)
    req.end()
  })
}

async function getAccessToken() {
  const now = Date.now()
  if (cachedAccessToken && cachedAccessToken.expireAt > now + 5 * 60 * 1000) {
    return cachedAccessToken.value
  }
  if (!WX_APPID || !WX_APPSECRET) {
    throw new Error('未配置云函数环境变量 WX_APPSECRET（微信公众平台 → 开发管理 → 开发设置 → AppSecret）')
  }
  const path = '/cgi-bin/token?grant_type=client_credential&appid=' +
    encodeURIComponent(WX_APPID) + '&secret=' + encodeURIComponent(WX_APPSECRET)
  const { json, raw } = await httpRequest({ hostname: 'api.weixin.qq.com', path, method: 'GET' })
  if (!json || !json.access_token) {
    throw new Error('获取 access_token 失败: ' + String(raw || '').slice(0, 300))
  }
  cachedAccessToken = {
    value: json.access_token,
    expireAt: now + Number(json.expires_in || 7200) * 1000
  }
  return cachedAccessToken.value
}

/** HTTP 通道下发订阅消息。注意 HTTP API 字段名是下划线版：
 *  template_id / miniprogram_state；云调用版是驼峰 templateId / miniprogramState。 */
async function sendRemindHttp(openid, endAt, miniprogramState) {
  const token = await getAccessToken()
  const state = stateOf(miniprogramState)
  const body = JSON.stringify({
    touser: openid,
    template_id: REMIND_TPL,
    page: 'pages/room/room',
    miniprogram_state: state,
    data: {
      thing1: { value: REMIND_WORDS },
      time48: { value: formatNotifyTime(endAt) }
    }
  })
  const path = '/cgi-bin/message/subscribe/send?access_token=' + encodeURIComponent(token)
  const { json, raw } = await httpRequest({
    hostname: 'api.weixin.qq.com',
    path,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
  }, body)
  if (json && Number(json.errcode) === 0) return true
  const e = new Error('HTTP 下发失败: ' + String(raw || '').slice(0, 300))
  e.errCode = json && json.errcode
  e.errMsg = json && json.errmsg
  throw e
}

function isCloudTokenError(e) {
  const code = Number(e && e.errCode)
  const msg = String((e && e.errMsg) || (e && e.message) || '')
  return code === -501007 || code === -501001 ||
    /wxCloudApiToken|missing token|invalid parameters/i.test(msg)
}

function errBrief(e) {
  return {
    errCode: e && (e.errCode !== undefined ? e.errCode : e.errcode),
    errMsg: e && (e.errMsg || e.errmsg || e.message),
    message: e && e.message,
    name: e && e.name
  }
}

/** 下发一条燃尽提醒。云调用优先；token 类错误自动切 HTTP 兜底。
 *  返回 boolean，调用方（notifyDue / testPush）不用改。 */
async function sendRemind(openid, endAt, miniprogramState) {
  lastNotifyErr = null
  lastNotifyVia = ''
  try {
    await cloud.openapi.subscribeMessage.send({
      touser: openid,
      page: 'pages/room/room',
      templateId: REMIND_TPL,
      miniprogramState: stateOf(miniprogramState),
      data: {
        thing1: { value: REMIND_WORDS },
        time48: { value: formatNotifyTime(endAt) }
      }
    })
    lastNotifyVia = 'cloud'
    return true
  } catch (e) {
    const cloudErr = errBrief(e)
    lastNotifyErr = cloudErr
    console.error('[incense.notify] 云调用下发失败', cloudErr)

    // 只有 token 类错误才值得兜底：用户拒收/额度用尽切通道也救不回来。
    if (!isCloudTokenError(e)) return false

    try {
      if (await sendRemindHttp(openid, endAt, miniprogramState)) {
        lastNotifyVia = 'http'
        lastNotifyErr = null   // 云调用失败已被 HTTP 兜底，不算失败
        console.log('[incense.notify] HTTP 兜底下发成功')
        return true
      }
    } catch (e2) {
      const httpErr = errBrief(e2)
      // HTTP 真因放主位（测试面板 first-class 可见），云调用错误留作旁证。
      lastNotifyErr = Object.assign({ via: 'http' }, httpErr, { cloudErr })
      console.error('[incense.notify] HTTP 兜底下发失败', lastNotifyErr)
    }
    return false
  }
}

/**
 * 运维调试：直接下发一条测试订阅消息，绕过「香是否刚燃尽未结算」的业务条件。
 *
 * 为什么需要它：notifyDue 的 why 只能告诉你业务条件满不满足（有没有可推的香），
 * 但「微信订阅下发链路」本身通不通（模板 / miniprogramState / openid / 订阅额度）
 * 得单独测。以前只能真机点香、授权、切后台、等 15 分钟才知道 —— 排查太慢。
 *
 * 从 users 里挑「授权过但还没真正下发」的人：remindStartAt>0 且
 * notifiedStartAt !== remindStartAt —— 一次性订阅的额度大概率还在，最可能成功。
 * 【不写库】notifiedStartAt 是业务去重键，测试不能污染它；额度是微信那边扣的，
 * 我们写不写库都不影响。反复点这个入口会消耗额度，用完就换成真香再测。
 *
 * openid 来自 getWXContext：小程序端调用时只测调用者自己，不能拿这条入口骚扰别人；
 * 控制台/测试面板没有 OPENID 时才扫全部授权用户（运维身份）。
 */
async function testPush(openid, opts) {
  // forceHttp:true 直接走 HTTP 通道，跳过云调用 —— 用来单独验证兜底链路通不通。
  const forceHttp = !!(opts && opts.forceHttp)
  let rows = []
  try {
    if (openid) {
      const u = await getUser(openid)
      rows = u && Number(u.remindStartAt) > 0 ? [u] : []
    } else {
      const res = await db.collection(USERS).limit(100).get()
      rows = ((res && res.data) || []).filter(u => Number(u && u.remindStartAt) > 0)
    }
  } catch (e) {
    console.error('[incense.testPush] 读用户失败', e)
    return { ok: false, reason: 'read-failed', error: String((e && e.message) || e) }
  }

  const tried = []
  for (const u of rows) {
    if (Number(u.notifiedStartAt) === Number(u.remindStartAt)) continue   // 这炷的额度已用
    let ok
    if (forceHttp) {
      lastNotifyVia = ''
      lastNotifyErr = null
      try {
        ok = await sendRemindHttp(u._id, Date.now(), u.miniprogramState)
        lastNotifyVia = 'http'
      } catch (e) {
        lastNotifyErr = Object.assign({ via: 'http' }, errBrief(e))
        console.error('[incense.testPush] HTTP 直连失败', lastNotifyErr)
        ok = false
      }
    } else {
      ok = await sendRemind(u._id, Date.now(), u.miniprogramState)
    }
    tried.push({ state: u.miniprogramState || 'formal', ok, via: lastNotifyVia })
    if (ok) break
  }

  const ok = tried.some(x => x.ok)
  return {
    ok,
    candidates: rows.length,
    tried,
    // 下发失败时把真因直接带回来（-501001 只是包装码，要看 errMsg）
    lastErr: ok ? null : lastNotifyErr,
    httpReady: !!(WX_APPID && WX_APPSECRET),
    hint: ok
      ? '去微信「服务通知」看有没有到；成功通道见 tried[].via'
      : !tried.length
        ? '没有「已授权未下发」的用户 —— 先真机点一炷香并允许订阅授权'
        : (!WX_APPSECRET
          ? '云调用 token 失效且未配 WX_APPSECRET：在云函数环境变量添加后重传，再用 forceHttp 测'
          : '失败时看 lastErr.errMsg；可用 {"action":"testPush","forceHttp":true} 单独测 HTTP 通道')
  }
}

/**
 * 只读诊断：把「待提醒链」的每一环都摊开，真机没收到推送时跑一次就能定位。
 * 不写任何库、不下发消息，可以放心反复跑。
 *
 * 输出两层：
 *   seats —— 今天所有房间里的香（seats + past），逐条给出 startAt / endAt /
 *             lastSettledStartAt 和「为什么 notifyDue 不推它」（settled / 未到点 / 过窗）。
 *   users —— 授权过提醒的用户，给出 remindStartAt / notifiedStartAt / 前后台 /
 *             版本，用来和 seats 里的 startAt 对账。
 */
async function debugRemind() {
  const now = Date.now()
  const today = L.dayKey(now)
  const seats = []
  let skip = 0
  for (;;) {
    let rows = []
    try {
      const res = await db.collection(ROOMS).where({ date: today }).skip(skip).limit(PAGE).get()
      rows = (res && res.data) || []
    } catch (e) {
      return { ok: false, reason: 'read-rooms-failed', error: String((e && e.message) || e) }
    }
    for (const room of rows) {
      for (const [key, list] of [['seats', room.seats || []], ['past', room.past || []]]) {
        for (const s of list) {
          if (!s || !s.openid) continue
          const startAt = Number(s.startAt) || 0
          const endAt = Number(s.endAt) || 0
          const settled = Number(s.lastSettledStartAt) === startAt
          let state = 'pending'
          if (!startAt) state = 'no-startAt'
          else if (settled) state = 'settled'
          else if (now < endAt + TOLERANCE_MS) state = 'not-due'
          else if (now > endAt + NOTIFY_WINDOW_MS) state = 'out-window'
          else state = 'in-window'
          seats.push({
            room: room._id, in: key, openid: s.openid, state,
            startAt, endAt, lastSettledStartAt: Number(s.lastSettledStartAt) || 0,
            minAfterEnd: startAt ? Math.round((now - endAt) / 1000) : null,
            // lastSettledStartAt === startAt 就是已结算；不等就是还欠着一笔
            needSettle: startAt > 0 && Number(s.lastSettledStartAt) !== startAt,
            type: s.type || '',
            seatQi: Math.round(s.qi || 0),
            noRank: !!s.noRank
          })
        }
      }
    }
    if (rows.length < PAGE) break
    skip += rows.length
  }

  let users = []
  try {
    // 分页读，别用 limit(100)：用户过百时授权用户可能排在后面，诊断会误报「没授权」
    let skipU = 0
    for (;;) {
      const res = await db.collection(USERS).skip(skipU).limit(PAGE).get()
      const rows = (res && res.data) || []
      rows.forEach(u => {
        if (!u || !(Number(u.remindStartAt) > 0 || Number(u.notifiedStartAt) > 0)) return
        users.push({
          openid: u._id,
          remindStartAt: Number(u.remindStartAt) || 0,
          notifiedStartAt: Number(u.notifiedStartAt) || 0,
          miniprogramState: stateOf(u.miniprogramState),
          // 判定用的是「授权版本」那一份；presenceAll 方便看出哪个版本在前台
          presence: presenceOf(u, u.miniprogramState),
          presenceAll: u.presence || {},
          // ===== 结算链对账（「收到推送但清气是 0」时看这几项）=====
          // dailyQi/minutes/sticks 是 settleRecord 真正写入的字段。
          // 全 0 → 结算没跑；有值 → 前端读的问题，不是云端的问题。
          dailyQi: Math.round(u.dailyQi || 0),
          totalQi: Math.round(u.totalQi || 0),
          minutes: Math.round(u.minutes || 0),
          sticks: Math.round(u.sticks || 0),
          // finish() 按这几个 id 去找待结算座位，指错房号就会静默返回 already
          roomId: u.roomId || '',
          homeNo: Number(u.homeNo) || 0,
          orphanRoom: u.orphanRoom || '',
          // 定时器补结算后会留一笔到账凭据，回来时随 join 带出去
          pendingGain: u.pendingGain || null
        })
      })
      if (rows.length < PAGE) break
      skipU += rows.length
    }
  } catch (e) {
    return { ok: false, reason: 'read-users-failed', error: String((e && e.message) || e), seats }
  }

  // 首屏就能看出的三个判断：有没有窗口内的香、有没有授权对得上的用户、谁被去重挡了
  const inWindow = seats.filter(s => s.state === 'in-window')
  const matched = inWindow.filter(s => users.some(u => u.openid === s.openid && u.remindStartAt === s.startAt))
  return {
    ok: true, now, date: today,
    windowSec: { from: TOLERANCE_MS / 1000, to: NOTIFY_WINDOW_MS / 1000 },
    counts: { seats: seats.length, inWindow: inWindow.length, matched: matched.length, users: users.length },
    hint: !inWindow.length
      ? '没有处在燃尽窗口内的香：要么还没烧完，要么烧完超过 10 分钟，要么已被结算'
      : !matched.length
        ? '有窗口内的香，但授权 startAt 对不上：点香时的订阅授权没落到 users.remindStartAt'
        : '有匹配的可推对象；再看授权版本的 presence / notifiedStartAt 是否把它挡了',
    seats, users
  }
}

async function notifyDue() {
  const now = Date.now()
  const today = L.dayKey(now)
  let scanned = 0, sent = 0, skipped = 0, failed = 0, settledByPush = 0

  // skip 细分：真机上「没推送」时，光看 skipped 不知道卡在哪。
  // 触发一次读返回值就能定位，不用翻数据库猜。
  const why = { settled: 0, outWindow: 0, noUser: 0, noRemind: 0, dup: 0, foreground: 0 }

  let skip = 0
  for (;;) {
    let rows = []
    try {
      const res = await db.collection(ROOMS).where({ date: today }).skip(skip).limit(PAGE).get()
      rows = (res && res.data) || []
    } catch (e) {
      console.error('[incense.notify] 读房间失败', e)
      break
    }

    for (const room of rows) {
      // 带上 key：推送成功后要按列表名结算同一条座位（seats / past 不能混）
      for (const [key, list] of [['seats', room.seats || []], ['past', room.past || []]])
      for (const s of list) {
        if (!s || !s.openid) continue
        // 已结算的香（sweep/收香把 lastSettledStartAt 写成 startAt）不会被提醒
        if (!pendingOf(s)) { why.settled++; continue }
        const endAt = Number(s.endAt) || 0
        const startAt = Number(s.startAt) || 0
        if (!startAt || now < endAt + TOLERANCE_MS || now > endAt + NOTIFY_WINDOW_MS) {
          why.outWindow++
          continue
        }
        scanned++
        try {
          const u = await getUser(s.openid)
          if (!u) { why.noUser++; continue }
          // 没授权 / 授权的不是这一炷：markRemind 没记上，或 startAt 对不上
          if (Number(u.remindStartAt) !== startAt) {
            why.noRemind++
            skipped++
            console.log('[incense.notify] 跳过：未订阅这一炷', s.openid, startAt, u.remindStartAt)
            continue
          }
          if (Number(u.notifiedStartAt) === startAt) {
            why.dup++
            skipped++
            continue
          }
          // 只看这炷香授权时那个版本的前台状态：模拟器（developer）一直开着，
          // 不能把已切后台的真机（trial）判成前台而吞掉推送。
          const p = presenceOf(u, u.miniprogramState)
          const fresh = p && Number(p.at) > 0 && now - Number(p.at) < FOREGROUND_FRESH_MS
          if (p && p.foreground && fresh) {
            // 人就在页面上：页面自己的定时器会播提示音，这里只占位去重
            await db.collection(USERS).doc(s.openid).update({ data: { notifiedStartAt: startAt } })
            why.foreground++
            skipped++
            console.log('[incense.notify] 跳过：人在前台', s.openid, startAt)
            continue
          }
          const ok = await sendRemind(s.openid, endAt, u.miniprogramState)
          await db.collection(USERS).doc(s.openid).update({ data: { notifiedStartAt: startAt } })
          if (ok) {
            sent++
            // 会走到这里，前提是判定了「人不在前台」。既然人不在页面上，
            // 就不会有人替他点收香 —— 留那 15 分钟宽限毫无意义，
            // 结果就是用户收到推送、点开一看清气还是 0（真实反馈）。
            // 所以推送成功当场替他结算：keepDead 保留座位、notify 记 pendingGain，
            // 回来时随 join 带一句「刚才那炷已入账 +N」。
            // 顺序仍然安全：notifiedStartAt 已写、lastSettledStartAt 现在才写，
            // 下次 tick 会因 !pendingOf 直接跳过，不会重复推、也不会重复加分。
            try {
              const settled = await settleRecord(s.openid, room._id, key, now, {
                keepDead: true, notify: true
              })
              if (settled && settled.ok && !settled.already) settledByPush++
            } catch (se) {
              // 结算失败不能吞掉：文案照发，但日志留痕，诊断时看这里
              console.error('[incense.notify] 推送后结算失败', se)
            }
          }
          else failed++
        } catch (e) {
          console.error('[incense.notify] 单条处理失败', e)
          failed++
        }
      }
    }

    if (rows.length < PAGE) break
    skip += rows.length
  }

  return { date: today, scanned, sent, skipped, failed, settledByPush, why }
}

async function sweep() {
  const now = Date.now()
  const today = L.dayKey(now)
  const yest = L.prevDay(now)

  const dates = [today]
  if (now - L.dayEnd(now - 86400000) <= CROSSDAY_MS) dates.push(yest)

  let rooms = 0
  let settled = 0
  let voided = 0

  for (const date of dates) {
    let skip = 0
    for (;;) {
      let rows = []
      try {
        const res = await db.collection(ROOMS).where({ date }).skip(skip).limit(PAGE).get()
        rows = (res && res.data) || []
      } catch (e) {
        console.error('[incense.sweep] 读房间失败', e)
        break
      }

      for (const room of rows) {
        rooms++
        // 每个条目：
        //   key      哪个数组
        //   onlyDead 只碰「已经过了租约」的
        //   keepDead 结算完留在原地（人不在，但位置还留着，前端标「暂离」）
        //   notify   记一笔 user.pendingGain，等他回来时告诉他「那炷已入账」
        //
        // 今天：
        //   seats —— 只碰「已经过了租约」的那几条（香尽后又过了 15 分钟宽限还没回来收）。
        //     还活着的人一律不碰，否则他回来点收香会看到「+0 清气」。
        //     结算完**留在原位**（keepDead）：租约到期不再把人赶出房间，
        //     只有真有真人需要这个槽位时才会被挤掉（room.claimSeat）。
        //   past —— 已经确定回不来的人，直接结算（不在 seats 里，无所谓留不留）。
        //
        // 昨天（子时后 6 小时内）：
        //   过了零点，任何人都不在昨天的房里坐着了，seats 里只剩「燃尽没回来」的。
        //   这里也不 release —— settle 冻结排名要读 room.seats。
        const lists = date === today
          ? [{ key: 'seats', list: room.seats || [], onlyDead: true, keepDead: true, notify: true },
             { key: 'past', list: room.past || [], onlyDead: false, keepDead: true, notify: true }]
          : [{ key: 'seats', list: room.seats || [], onlyDead: false, keepDead: true, notify: false },
             { key: 'past', list: room.past || [], onlyDead: false, keepDead: true, notify: false }]

        for (const ent of lists) {
          const key = ent.key
          for (const s of ent.list) {
            if (!s.openid || !pendingOf(s)) continue
            const endAt = Number(s.endAt) || 0
            if (now < endAt + TOLERANCE_MS) continue          // 香还没烧完

            // 今天在座的活人：留给他自己点收香（他要看到那个「+100 清气」）
            if (ent.onlyDead && L.seatAlive(s, now)) continue

            if (L.dayKey(endAt) !== date) {                   // 跨天燃烧的残留
              if (await voidRecord(room._id, key, s.openid, now)) voided++
              continue
            }

            const r = await settleRecord(s.openid, room._id, key, now, {
              keepDead: ent.keepDead, notify: ent.notify
            })
            if (r && r.ok) {
              if (!r.already) settled++      // already = 别人刚好抢先结算了，不算这一趟的活
            } else if (r && r.reason === 'stale') {
              // 已经过了 6 小时窗口（只在窗口边界上够得着）→ 作废，别留尸体
              if (await voidRecord(room._id, key, s.openid, now)) voided++
            }
          }
        }
      }

      if (rows.length < PAGE) break
      skip += rows.length
    }
  }

  return { date: today, dates, rooms, settled, voided }
}

/* ================= 入口 ================= */
exports.main = async event => {
  // 定时触发器传的是 { Type: 'Timer', TriggerName: 'incenseTick', Time: ... }。
  // 【重要】微信云开发一个云函数只能配一个定时触发器（config.json 的 triggers 数组
  // 只认一项），所以不能像早期那样分 sweepStale + notifyDue 两个。这里合并成
  // 一个每分钟的 incenseTick：每分钟都做燃尽提醒，逢 0/30 分钟顺带补结算一次。
  // 顺序必须是「先提醒、后结算」—— 结算会把 seat.lastSettledStartAt 写成 startAt，
  // 一旦抢在提醒前面，pendingOf 就判定这炷已结算，订阅消息会被永久跳过。
  const isTimer = !!(event && (event.Type === 'Timer' || event.TriggerName || event.triggerName))
  if (isTimer) {
    const trigger = (event && (event.TriggerName || event.triggerName)) || ''
    const notify = await notifyDue()
    console.log('[incense] 燃尽提醒完成', notify)
    // 只有一个触发器 incenseTick：每 30 分钟顺带补一次结算。
    // 名字为 notifyDue 的（测试 / 手动单独触发）只做提醒，不混结算，保持断言稳定。
    const isTick = trigger === 'incenseTick'
    const min = new Date(Date.now()).getUTCMinutes()
    const forceSweep = !!(event && event.Message === 'sweep')
    if (forceSweep || (isTick && (min === 0 || min === 30))) {
      const r = await sweep()
      console.log('[incense] 补结算完成', r)
      return Object.assign({}, notify, { sweep: r })
    }
    return notify
  }

  const { OPENID } = cloud.getWXContext()

  // notifyDue 只扫描+推送，有 notifiedStartAt 去重，幂等且不能指定 touser。
  // 必须放在 OPENID 判断之前：开发者工具「测试普通云函数」发起的调用带 OPENID，
  // 放在里面的话测试面板传 { action:'notifyDue' } 会被误落到 finish 分支，
  // 返回 already:true 看起来像成功，实际根本没跑扫描 —— 排查时极其误导。
  if (event && event.action === 'notifyDue') return await notifyDue()
  // 只读诊断：摊开待提醒链的每一环，真机没推送时先跑它定位，不用猜。
  if (event && event.action === 'debugRemind') return await debugRemind()
  // 直接打一条测试订阅消息，验证微信下发链路（不走「香是否燃尽」的业务条件）。
  // 和 notifyDue 一样要在 OPENID 判断之前 —— 测试面板的调用可能带 OPENID。
  if (event && event.action === 'testPush') return await testPush((cloud.getWXContext() || {}).OPENID, event)

  // 手动补跑（控制台 -> 云函数测试）：{ action:'sweep' }
  //
  // 【必须放在 OPENID 判断里面】小程序端 wx.cloud.callFunction 能直接打到这里，
  // 早先把它写在鉴权之前，等于任何一个用户都能触发全场补结算 —— 而补结算会把
  // 已经过期的座位搬进 past、把分数提前记账（不可逆）。控制台和定时器没有 OPENID，
  // 所以「没有 OPENID」正好就是运维身份的判据。
  if (!OPENID) {
    if (event && event.action === 'sweep') return await sweep()
    return { ok: false, reason: 'no-openid' }
  }

  // 带了 OPENID 还调 sweep → 明确拒绝，别落到 finish 上去（那会顺手结算他自己的香，
  // 看起来像「sweep 成功了」，排查时非常误导）
  if (event && event.action === 'sweep') return { ok: false, reason: 'forbidden' }

  const action = (event && event.action) || 'finish'
  try {
    if (action === 'start') return await start(OPENID, event && event.type)
    if (action === 'remind') return await markRemind(OPENID, event && event.startAt, event && event.miniprogramState)
    if (action === 'presence') return await presence(OPENID, event && event.foreground, event && event.miniprogramState)
    return await finish(OPENID)
  } catch (e) {
    console.error('[incense] action=' + action, e)
    return { ok: false, reason: 'error', text: TEXT.offline }
  }
}
