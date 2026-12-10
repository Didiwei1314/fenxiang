/**
 * 云函数 room：进房间 + 拉快照
 *
 *   action: 'join'   首次进入 / 跨天回来 / 换设备。幂等，不换座。
 *   action: 'state'  轮询（有真人在烧 12 秒 / 全屋静坐 20 秒）。平时只读，不写库；
 *                    静坐时顺带落心跳（5 分钟一次）；座位租约过了会就地转 join 重新入座。
 *   action: 'rename' 修改花名。服务端校验 + 查重，同步 users.name 与当前座位名。
 *
 * 两个刻意的设计：
 *  1) NPC 不入库。materialize 时按 (房间号, slot, 当日秒数) 现算，所以 'state'
 *     可以完全不写库 —— 8 个真人同屋、每人每 20 秒写一次 seats 的并发问题直接消失。
 *  2) 座位跨天保留。user.slot 记住位置，第二天回到同一槽位；NPC 由「房间序号」
 *     而不是日期决定人设，所以每天进来看见的还是那几位道友。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const L = require('./lib')

// 本地调试降噪：devtools 的常驻进程里 SDK 会往同一个 socket 反复挂 error 监听，
// 攒到 11 个就刷 MaxListenersExceededWarning（详见 lib.quietLocalDebug）。云端不受影响。
L.quietLocalDebug(process.env)

const USERS = 'users'
const ROOMS = 'rooms'

/* ---------------- 读 ---------------- */
async function getUser(openid) {
  try {
    const res = await db.collection(USERS).doc(openid).get()
    return (res && res.data) || null
  } catch (e) {
    return null           // doc 不存在时 get 会抛错，不是异常情况
  }
}

/**
 * 本屋真人的 user 文档，按 openid 索引 —— 快照渲染时注入花名/头像用。
 *
 * 座位只存 openid，不冗余 name/avatarId：改名只写 users 一处，past 里也不会
 * 留旧名。一次 where _id in 拿齐本屋真人（最多 8 个），不要一人一次 doc 读 ——
 * state 轮询十几秒一次，按人头发读会把数据库读次数翻八倍。
 * 读失败就当没注入：lib.realSeat 回退到座位上的老字段或空字符串，整屋不会白屏。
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
    console.warn('[room.usersOf] 批量读用户失败，快照按无注入渲染：', (e && e.message) || e)
    return {}
  }
}

async function getRoom(roomId) {
  try {
    const res = await db.collection(ROOMS).doc(roomId).get()
    return (res && res.data) || null
  } catch (e) {
    return null
  }
}

async function ensureRoom(today, no) {
  const roomId = `${today}#${no}`
  const cur = await getRoom(roomId)
  if (cur) return cur

  try {
    await db.collection(ROOMS).add({
      data: {
        _id: roomId,
        date: today,
        no,
        seats: [],
        settled: false,
        snapshot: null,
        createdAt: Date.now()
      }
    })
  } catch (e) {
    // 并发下另一个请求刚建好同一个 _id —— 正常，读回来即可
  }
  return await getRoom(roomId)
}

/* ---------------- 跨天 ---------------- */
/**
 * 保证 user 的当日字段属于今天。跨天时：
 *  - dailyQi / minutes / sticks 归零
 *  - 房间清空（每天重新建房间 doc），但 slot / homeNo 保留 → 回到原位
 *  - 昨日小札：定时器写过就用它的；没写过（定时器挂了、昨天没进过）就地补一份
 *  - 昨天那炷没烧完的香直接作废：跨天不跨炷，不能算到今天的账上
 */
async function rolloverIfNeeded(user, openid, today) {
  if (user && user.day === today) return user

  const p = L.makePersona(openid)
  const base = user || {}
  const hadDay = !!(user && user.day)

  // 定时器（settle，00:05）会把昨天的成绩写进 pendingReport，但它不能直接写
  // report —— 用户可能 00:02 就进来了，两边都想写「昨天」，谁后写谁覆盖。
  // 所以定时器只留 pendingReport，由这里认领。
  //
  // 【注意】下面用的是 set()，它会整份替换文档，pendingReport 不会自动带过来，
  // 必须在 next 里显式转成 report，否则定时器的活儿全白干（曾经就是这样）。
  const pending = base.pendingReport && base.pendingReport.date === base.day
    ? base.pendingReport
    : null

  // 【注意】下面用的是 set()，它会整份替换文档。所以这里必须：
  //   ① 以 base 打底（未知字段原样带过去）—— 曾经因为显式列举字段，
  //      pendingReport 被整份替换吞掉，定时器的活儿全白干；
  //   ② 把 _id / pendingReport 显式清掉（前者不能回写，后者已被认领）。
  const next = Object.assign({}, base, {
    name: base.name || p.name,
    avatarId: typeof base.avatarId === 'number' ? base.avatarId : p.avatarId,
    totalQi: base.totalQi || 0,
    day: today,
    dailyQi: 0,
    minutes: 0,
    sticks: 0,
    roomId: null,
    orphanRoom: null,          // 昨天的旧房间指针不带过天：incense.finish 靠 homeNo 反推「昨天#房号」
    slot: typeof base.slot === 'number' ? base.slot : null,
    homeNo: base.homeNo || null,
    // 有定时器留的 → 用它；没有（定时器挂了 / 昨天没进过）→ 就地按昨天最后一刻的数据补一份
    //
    // 名次只有真人之间才算（见 lib.materialize），所以这里的兜底不能再用
    // L.SEAT_COUNT：8 席里可能只有 1 个真人，「第 8 席」是编不出来的。
    //
    // 【人数不能拿 lastRank 顶】以前写的是 seats = max(1, lastRank)，于是
    // 「一个人独坐」和「与 7 人同坐、排第 1」会变成同一个 1：真人 8 个的房间
    // 也会写成「1 人同坐」。现在优先读 settle 留下的 lastSeats，lastRank 只作最后的兜底。
    report: pending || (hadDay ? {
      date: base.day,
      rank: base.lastRank || 1,
      seats: Math.max(1, Number(base.lastSeats) || Number(base.lastRank) || 1),
      sticks: base.sticks || 0,
      minutes: Math.round(base.minutes || 0),
      qi: Math.round(base.dailyQi || 0)
    } : null),
    lastRank: pending ? pending.rank : (base.lastRank || null),
    lastSeats: pending ? pending.seats : (base.lastSeats || null),
    lastActiveAt: Date.now()
  })
  delete next._id
  delete next.pendingReport

  try {
    await db.collection(USERS).doc(openid).set({ data: next })
  } catch (e) {
    console.error('[room] 写 users 失败：', e)
  }
  return next
}

/* ---------------- 占座 ---------------- */
/**
 * 用事务占一个槽位。
 * 必须事务：两个真人同时进同一间房，先读后写不加锁就会挤到同一个 slot 上
 * （表现是两个人重叠着坐，且其中一个人的席位数据被覆盖）。
 *
 * 这里同时承担「懒释放」：事务里顺手把已经过了租约的死席搬进 past，
 * 再找空槽 —— 释放和占座共用同一次 update，不额外花一次写。
 * 死席记录不能直接删：startAt / qi 还要给补结算和当日记录用。
 */
async function claimSeat(roomId, user, openid, preferSlot, now) {
  const tx = await db.startTransaction()
  try {
    const cur = await tx.collection(ROOMS).doc(roomId).get()
    const room = cur && cur.data
    if (!room) {
      await tx.rollback()
      return { ok: false, reason: 'noroom' }
    }

    const seats = room.seats || []
    const mine = seats.find(s => s.openid === openid)
    if (mine && L.seatAlive(mine, now)) {
      await tx.rollback()
      return { ok: true, slot: mine.slot, already: true }
    }

    // 分成两堆：在场的（租约内）和「暂离」的（租约过了，但位置还留着）。
    //
    // 【为什么暂离不直接搬走】以前租约一到就搬进 past，materialize 立刻用一个 NPC
    // 顶上 —— 用户切出去十几分钟回来，发现自己被换成了陌生人，而他什么都没做错。
    // 现在暂离的人照样坐在那儿（前端标「暂离」），只有**真有真人需要这个槽位**时
    // 才挤掉，而且优先挤最久没来的那个。房间因此不会因为没人回来而「变空」。
    const alive = []
    const stale = []
    const junk = []      // 残座（没有合法 slot）：不是任何人，进不了席位
    seats.forEach(s => {
      // 残座兜底：正常座位一定带合法 slot。早先心跳按快照下标写，可能在数组
      // 尾巴上写出一条只有 lastSeenAt 的元素 —— 它不是任何人，却会被当成
      // 「活着的座位」一直留在 alive 里（materialize 的 bySlot 也会被它弄乱）。
      // 有 openid 的搬去 past（那上面可能还挂着一炷没结算的香），其余直接丢。
      if (!s || typeof s.slot !== 'number' || s.slot < 0 || s.slot >= L.SEAT_COUNT) {
        if (s && s.openid) junk.push(s)
        return
      }
      if (L.seatAlive(s, now)) alive.push(s)
      else stale.push(s)
    })

    const usedAlive = {}
    alive.forEach(s => { usedAlive[s.slot] = true })

    // 选槽位，三条优先级：
    //   1) 自己的老位置（preferSlot）空着 → 回原位
    //   2) 完全空着的槽（既没活人也没暂离）→ 坐过去，不打扰任何人
    //   3) 8 个槽都占着 → 挤掉最久没来的暂离者，把位置让给在场的人
    let slot = -1
    if (typeof preferSlot === 'number' && !usedAlive[preferSlot]) slot = preferSlot

    const staleBySlot = {}
    stale.forEach(s => { staleBySlot[s.slot] = s })

    if (slot < 0) {
      for (let i = 0; i < L.SEAT_COUNT; i++) {
        if (!usedAlive[i] && !staleBySlot[i]) { slot = i; break }
      }
    }
    if (slot < 0) {
      // 只剩暂离的槽了：按租约到期时刻排，最早到期的先走
      const oldest = stale.slice().sort((a, b) => L.seatExpireAt(a) - L.seatExpireAt(b))[0]
      if (!oldest) {
        await tx.rollback()
        return { ok: false, reason: 'full' }
      }
      slot = oldest.slot
    }

    // 落到这个槽上的暂离记录被挤走；同一个人的重复记录也一并搬走
    // （搬 past 而不是删：那上面可能还挂着一炷没结算的香，删了就白烧）
    const past = (room.past || []).slice()
    junk.forEach(s => past.push(Object.assign({}, s, { releasedAt: now })))
    const keep = []
    stale.forEach(s => {
      if (s.slot === slot || s.openid === openid) {
        past.push(Object.assign({}, s, { releasedAt: now }))
      } else {
        keep.push(s)
      }
    })

    const seat = {
      slot,
      openid,
      // name / avatarId 不冗余进座位：它们是 users 的字段，渲染快照时按 openid 现取。
      // 这样改名只写一处，被顶掉搬进 past 的旧记录也不会残留过期花名。
      // 不能写 0：当天被释放后回来重坐，席位清气必须从当日累计恢复，
      // 否则 user.dailyQi 是 600、席位上却显示 0，榜单和座位两张皮。
      qi: Math.round(Number(user.dailyQi) || 0),
      state: 'idle',
      type: 'normal',
      totalSec: 0,
      startAt: 0,
      endAt: 0,
      lastSettledStartAt: 0,
      joinedAt: now,
      lastSeenAt: now
    }
    const nextSeats = alive.concat(keep, [seat])

    await tx.collection(ROOMS).doc(roomId).update({
      data: { seats: nextSeats, past: L.prunePast(past), updatedAt: now }
    })
    await tx.commit()
    return { ok: true, slot }
  } catch (e) {
    try { await tx.rollback() } catch (_) {}
    return { ok: false, reason: 'conflict' }
  }
}

/**
 * 占座（带重试）。
 *
 * claimSeat 返回 'conflict' 说明别人刚好在同一刻写这间房 —— 这**不是**
 * 「这间房不能进」，只是这次没抢到写锁。早先的实现直接把它当失败跳过，
 * 结果是：整点涌入时两个人各自开了一间新房，每间只坐 1 个人。
 * 现在先在同一间房重试（最多 3 次），实在不行才让调用方换房。
 */
async function claimSeatWithRetry(roomId, user, openid, preferSlot, now) {
  for (let i = 0; i < 3; i++) {
    const r = await claimSeat(roomId, user, openid, preferSlot, now)
    if (r.ok || r.reason === 'full' || r.reason === 'noroom') return r
    // conflict：重读重试
  }
  return { ok: false, reason: 'conflict' }
}

/* ---------------- 心跳 ---------------- */
// 【为什么是 5 而不是 3】静坐租约 10 分钟，5 分钟落一次 = 租约只用掉一半，
// 中间丢一次写都还能活（下一次轮询会立刻重试），安全性一点没降；
// 而写量直接少 40%：100 人挂 10 小时从 2 万写降到 1.2 万写。
const HEARTBEAT_MS = 5 * 60 * 1000

/**
 * 静坐心跳（节流写）。
 *
 * 焚香中一次都不写：那段的租约挂在 endAt 上，心跳对判定毫无作用，写了纯烧额度。
 * 静坐的租约是「最后一次请求 + 10 分钟」，所以每隔 5 分钟落一次时间戳就够
 * （待机轮询 60 秒一次，5 次里写 1 次）。
 *
 * 【必须用点路径】整份 seats 回写会把别人刚写进去的 startAt 覆盖掉 ——
 * 表现是「点了香又变回静坐」。点路径只碰自己那一个字段。
 *
 * 【下标必须在事务里现取，不能用外面传进来的那份】
 * `room` 是几毫秒前的快照，而 claimSeat 的懒释放会把死席从数组里摘掉
 * （`alive.concat([seat])`）—— 数组一压缩，后面所有人的下标都往前挪。
 * 按快照里的下标写 `seats.2.lastSeenAt`，落到库上就是**别人**那个槽位：
 * 别人的租约被凭空续了 10 分钟（明明没在线，却一直占着位子），
 * 自己没续上反而被踢出去；下标越界时还会在数组尾巴上写出一条
 * 只有 lastSeenAt、没有 slot 的残座，永远留在 alive 里。
 * 事务里重读会锁住这条记录，别人再改就冲突 —— 下标和写入保证是同一份数据。
 */
async function touch(room, seat, openid, now) {
  if (!seat || seat.state === 'burning') return
  if (now - (Number(seat.lastSeenAt) || 0) < HEARTBEAT_MS) return

  let tx = null
  try {
    tx = await db.startTransaction()
    const res = await tx.collection(ROOMS).doc(room._id).get()
    const cur = (res && res.data) || null
    const i = ((cur && cur.seats) || []).findIndex(s => s.openid === openid)
    // 已经不在这间房了（被顶掉 / 换房）：不写，让调用方照常返回即可
    if (i < 0) { await tx.rollback(); return }

    const data = {}
    data['seats.' + i + '.lastSeenAt'] = now
    await tx.collection(ROOMS).doc(room._id).update({ data })
    await tx.commit()
    seat.lastSeenAt = now
  } catch (e) {
    if (tx) { try { await tx.rollback() } catch (_) {} }
    // 心跳写失败不是错误：下一次轮询会再试，租约还没到
    console.warn('[room] 心跳写失败：', (e && e.message) || e)
  }
}

/** 占到位之后：写回 users，再取最新房间给前端 */
async function seatDone(roomId, no, r, user, openid, now) {
  // 换房时记下旧房间：那间房里可能还躺着一条「烧完了但没结算」的 past 记录，
  // incense.finish 靠这个指针才找得到（否则那炷香要等定时器扫到才算）。
  const prevRoom = user.roomId && String(user.roomId) !== roomId ? user.roomId : null
  const data = { roomId, slot: r.slot, homeNo: no, lastActiveAt: now }
  if (prevRoom) data.orphanRoom = prevRoom

  try {
    await db.collection(USERS).doc(openid).update({ data })
  } catch (e) {
    console.error('[room] 更新座位失败：', e)
  }
  user.roomId = roomId
  user.slot = r.slot
  user.homeNo = no
  if (prevRoom) user.orphanRoom = prevRoom

  const room = await getRoom(roomId)
  if (!room) throw new Error('noroom-after-claim')
  return await respondWithNotice(room, user, openid, now)
}

const PAGE = 50

/**
 * 从 1 号房往后扫，找第一间还有空位的。
 *
 * 返回 { room, maxNo }：
 *   room   —— 找到的房（没有就是 null，说明今天所有房都满了）
 *   maxNo  —— 已经扫到的最大房号；只有扫完全部时才是真正的「当日最大房号」，
 *             用来给新房编号（room 存在时不需要它）
 *
 * 为什么按页扫、不一次全读：早期房间一定有位置，绝大多数情况第一页就命中，
 * 只有真满了才会继续翻页 —— 房间再多也不会变成每次 O(房间数) 次读。
 * 分页用 skip/limit 而不用 orderBy：where(date) + orderBy(no) 在云数据库里
 * 需要额外建复合索引，没建会直接报错；页内用 JS 排序更稳。
 */
async function scanRooms(today, wantFree, now) {
  let skip = 0
  let maxNo = 0
  for (;;) {
    let rows = []
    try {
      const res = await db.collection(ROOMS).where({ date: today }).skip(skip).limit(PAGE).get()
      rows = ((res && res.data) || []).slice()
    } catch (e) {
      console.error('[room] 读房间失败：', e)
      break
    }
    rows.sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0))
    for (const r of rows) {
      const no = Number(r.no) || 0
      if (no > maxNo) maxNo = no
      // 空位按「活座位」算：静坐着不动的人过了租约就不占位了
      if (wantFree && L.liveSeats(r, now).length < L.SEAT_COUNT) return { room: r, maxNo }
    }
    if (rows.length < PAGE) break
    skip += rows.length
  }
  return { room: null, maxNo }
}

/* ---------------- 响应 ---------------- */
async function respond(room, user, openid, now) {
  // 花名/头像按 openid 现取后注入快照；座位本身只存 id 和香状态。
  const users = await usersOf(room)
  const snapshot = L.materialize(room, now, openid, users)
  // 分享链接要带「能定位到这间房」的令牌。对外的 roomId 恒为 108（见
  // DISPLAY_ROOM_NO），不能拿它当令牌 —— 否则每条分享都指向同一个号。
  // 这里带的是内部序号 no，前端只用它拼 path，界面上仍显示 108。
  snapshot.joinNo = Number(room.no) || 0
  // 「烧完了但还没入账」的香：realSeat 会把这种席的 endAt 清成 0，
  // 前端只靠 endAt 补收会永远落空。这里显式带出 startAt 让前端补收。
  snapshot.needSettle = L.needSettleOf(room, openid, now)
  const self = L.selfSummary(user)
  // self 必须同时挂进 snapshot：前端 applySnapshot() 读的是 snap.self
  // （判断「今日已满 150 分钟」要用它），而 utils/api.js 只把 snapshot 往上返。
  // 两处都放一份，页面和调试各取所需，形状也和 mock 的 toSnapshot() 对齐了。
  snapshot.self = self
  return {
    ok: true,
    snapshot,
    self,
    report: user.report || null,
    serverNow: now
  }
}

/**
 * 响应 + 「离开期间那炷香已经替你结算了」的提示。
 *
 * 场景：点完香把小程序划掉 / 手机没电，25 分钟后定时器兜底结算 ——
 * 用户几小时后重进来，座位已经是 idle，页面上什么都不会发生，
 * 他会以为那炷白烧了（其实分早就加了）。incense.sweep 会留下 pendingGain，
 * 这里带出去**一次**，带完即清（多端同时进来只会有一个人看到，不重复弹）。
 */
async function respondWithNotice(room, user, openid, now) {
  const res = await respond(room, user, openid, now)
  if (!user.pendingGain) return res

  res.notice = user.pendingGain
  user.pendingGain = null
  try {
    // 用 null 而不是 remove：多一次写只在真有凭据时发生，读侧只判真假
    await db.collection(USERS).doc(openid).update({ data: { pendingGain: null } })
  } catch (e) {
    console.warn('[room] 清 pendingGain 失败：', (e && e.message) || e)
  }
  return res
}

/* ---------------- join ---------------- */
/**
 * wantNo = 分享链接带来的目标房号（内部序号）。URL 是用户可改的，先掐掉野值：
 * 只要正整数、封顶 9999。不去创建房间 —— 只认今天已经存在的那间，
 * 否则乱改链接就能 Instantly 造出一堆空房（room 文档虽小，也架不住刷）。
 */
function normalizeWantNo(raw) {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 && n <= 9999 ? n : 0
}

/**
 * 换房前把当前房里的旧座搬进 past。
 *
 * 普通分房只在旧座已经「过了租约」时才走，那时它本来就不再占位；分享换房
 * 不一样 —— 人可能正活生生坐在 A 房，点开链接进了 B 房。不搬的话同一个
 * openid 在两间房各有一张活座：A 房还显示他「静坐」，B 房又多一个人。
 * 搬去 past 而不是删：旧座上可能挂着一炷没结算的香，删了就白烧。
 * 失败只记日志：这是清理，不能因为清不掉就阻止用户进新房。
 */
async function releaseSeat(roomId, openid, now) {
  if (!roomId) return
  let tx
  try {
    tx = await db.startTransaction()
    const res = await tx.collection(ROOMS).doc(roomId).get()
    const room = (res && res.data) || null
    if (!room) { await tx.rollback(); return }
    const mine = (room.seats || []).filter(s => s && s.openid === openid)
    if (!mine.length) { await tx.rollback(); return }
    const seats = (room.seats || []).filter(s => !(s && s.openid === openid))
    const past = mine.reduce((acc, s) => acc.concat(Object.assign({}, s, { releasedAt: now })), (room.past || []).slice())
    await tx.collection(ROOMS).doc(roomId).update({
      data: { seats, past: L.prunePast(past), updatedAt: now }
    })
    await tx.commit()
  } catch (e) {
    if (tx) { try { await tx.rollback() } catch (_) {} }
    console.warn('[room] 换房释放旧座失败：', (e && e.message) || e)
  }
}

/**
 * 分房规则（按优先级）：
 *  0) 带分享房号 wantNo 且指向另一间 → 优先定向进那间（挤掉暂离者 / 满了顺延），
 *     这条覆盖下面的「幂等留原房」和 homeNo —— 否则用户点了「来陪我坐」却
 *     被幂等送回自己上次那间，分享等于没用。焚香中例外，见下。
 *  1) 已经坐在今天的房里 → 原样返回，不换座
 *  2) 自己的老位置（homeNo）还有空位 → 回原位（同屋的人每天都一样）
 *  3) 否则从 1 号房往后找第一间有空位的；全都满 8 人才开新房
 *     —— 保证「每 8 个人一间、按顺序填满」，房间数不设上限
 *
 * 焚香保护：定向进房时若这炷香还活着（seatAlive 含燃尽后 15 分钟宽限），
 * 忽略分享意图、留在原房。换房会让那炷香从眼前消失（orphanRoom 虽能兜住结算，
 * 但体验上是「我明明点着香，点个链接香没了」）。只在快照上回一个标记，
 * 由前端决定要不要提示一句。
 *
 * 早先的实现是「从 homeNo 起最多试 12 间」，硬上限 96 人/天：第 97 个人起
 * 一律 no-room-available，第二天老用户也会被自己的 homeNo 锁在 1~12 号里进不来。
 * 现在的上限只取决于数据库，没有写死的次数。
 */
async function join(openid, wantNo) {
  const now = Date.now()
  const today = L.dayKey(now)

  let user = await getUser(openid)
  user = await rolloverIfNeeded(user, openid, today)

  const no = normalizeWantNo(wantNo)
  const curRoomId = user.roomId && String(user.roomId).indexOf(today + '#') === 0
    ? user.roomId : null
  const curRoom = curRoomId ? await getRoom(curRoomId) : null
  const curSeat = curRoom && (curRoom.seats || []).find(s => s.openid === openid)
  const seatLive = !!(curSeat && L.seatAlive(curSeat, now))

  // 焚香中：分享链接不换房，守住这炷香。只回一个标记给前端提示。
  if (no > 0 && seatLive && curSeat.state === 'burning') {
    const res = await respondWithNotice(curRoom, user, openid, now)
    res.snapshot.shareKeptSeat = true
    return res
  }

  // 0) 分享定向进房。复用 claimSeat：它已经会「优先空槽 → 挤掉租约到期的
  //    暂离者 → 真满 8 个活人才返回 full」，正是分享想要的语义，不必另造一套。
  if (no > 0) {
    const targetId = `${today}#${no}`
    const target = targetId !== curRoomId ? await getRoom(targetId) : null
    if (target) {
      const r = await claimSeatWithRetry(targetId, user, openid, user.slot, now)
      if (r.ok) {
        // 旧房若还有自己的座（换房时人是活着的），先搬走，别两间房都显示我
        if (curRoomId && seatLive) await releaseSeat(curRoomId, openid, now)
        return await seatDone(targetId, no, r, user, openid, now)
      }
      // full / conflict → 落到下面正常分配：新人顺延到别的间
    }
  }

  // 1) 今天已经在这间房坐着 → 直接返回，不换座（幂等）
  if (seatLive) {
    await touch(curRoom, curSeat, openid, now)
    return await respondWithNotice(curRoom, user, openid, now)
  }

  // 2) 回自己的老位置：一次读就能命中，是最常见的路径
  const homeNo = Number(user.homeNo) || 0
  if (homeNo > 0) {
    const roomId = `${today}#${homeNo}`
    const room = await getRoom(roomId)
    if (room && L.liveSeats(room, now).length < L.SEAT_COUNT) {
      const r = await claimSeatWithRetry(roomId, user, openid, user.slot, now)
      if (r.ok) return await seatDone(roomId, homeNo, r, user, openid, now)
    }
  }

  // 3) 从 1 号房往后找第一间有空位的；抢输（刚好被别人坐满）就重扫一次
  for (let round = 0; round < 2; round++) {
    const found = await scanRooms(today, true, now)

    if (found.room) {
      const roomId = found.room._id || `${today}#${found.room.no}`
      const no = Number(found.room.no) || 0
      const r = await claimSeatWithRetry(roomId, user, openid, user.slot, now)
      if (r.ok) return await seatDone(roomId, no, r, user, openid, now)
      continue            // 空位没了（full）或写锁一直抢不到 → 重扫，别直接开新房
    }

    // 4) 所有房间都满 8 人（或今天还没有房间）→ 开新房
    //    _id = 日期#房号，靠 _id 唯一性做并发锁：8 个人同时算出同一个房号，
    //    只有一个 add 成功，其余读回同一间房，于是正好坐满 8 席，不会各自开一间。
    //    扫完才能拿到真正的当日最大房号（found.maxNo），所以编号从 maxNo+1 起。
    let no = (found.maxNo || 0) + 1
    for (let i = 0; i < 5; i++) {
      const roomId = `${today}#${no}`
      const room = await ensureRoom(today, no)
      if (!room) { no += 1; continue }
      const r = await claimSeatWithRetry(roomId, user, openid, user.slot, now)
      if (r.ok) return await seatDone(roomId, Number(room.no) || no, r, user, openid, now)
      no = Math.max(no + 1, (Number(room.no) || no) + 1)   // 这间刚被别人坐满
    }
    break
  }

  throw new Error('no-room-available')
}

/* ---------------- state（轮询，不写库） ---------------- */
async function state(openid) {
  const now = Date.now()
  const today = L.dayKey(now)

  const user = await getUser(openid)
  if (!user || user.day !== today || !user.roomId) return join(openid)

  const room = await getRoom(user.roomId)
  if (!room) return join(openid)

  // 自己的座位已经过了租约（静坐 10 分钟没请求 / 香尽 15 分钟没回来）→
  // 重新入座，而不是返回一个「8 席里没有我」的快照。
  // 空位优先，所以大概率回到同一间房的同一个位置。
  const mine = (room.seats || []).find(s => s.openid === openid)
  if (!mine || !L.seatAlive(mine, now)) return join(openid)

  await touch(room, mine, openid, now)
  return await respondWithNotice(room, user, openid, now)
}

/* ---------------- 归档（运维，没有 OPENID 才能调） ---------------- */
/**
 * 删掉「before 之前」已经结算完的房间（P2-6）。
 *
 * 为什么要它：每天新建的房间（`日期#序号`）只被当天读到，过了子时谁也不会再读
 * 第二次 —— settle 按 date 取、sweep 按 date 取、join 只碰今天。于是它们只是
 * 一直堆在库里，直到撞上存储配额。这不是功能问题，是「总有一天会炸」的账。
 *
 * 三条安全线：
 *  1) **默认只预览**（dryRun 不传就是 true），要真删必须显式 dryRun:false；
 *  2) 只删 `settled === true` 的房 —— 没结算的说明定时器漏了，删了那些人的小札
 *     就永远出不来，留给 settle 补跑（返回里 unsettled 会告诉你还剩几间）；
 *  3) 一次最多删 limit 间（默认 50）—— 批量删几百个文档会把 60 秒超时吃满，
 *     剩下的下次再跑，反正是幂等的。
 *
 * 删除是真的删除，没有回收站。想留档就先 settle 完、跑一次 dryRun 看数量。
 */
async function purge(event) {
  const before = String((event && event.before) || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) return { ok: false, reason: 'bad-date' }

  const dryRun = event.dryRun !== false
  const limit = Math.min(Math.max(Number(event.limit) || 50, 1), 200)

  // 走 `date` 范围查询（能用上 date + no 复合索引的前缀），不拉全表：
  // 老库里有几万条房间时，全表扫会把 20 秒超时吃满。
  const _ = db.command
  const old = []
  let scanned = 0
  let unsettled = 0
  let more = false
  let skip = 0
  for (;;) {
    let rows = []
    try {
      const res = await db.collection(ROOMS).where({ date: _.lt(before) }).skip(skip).limit(PAGE).get()
      rows = (res && res.data) || []
    } catch (e) {
      console.error('[room.purge] 读房间失败', e)
      return { ok: false, reason: 'error' }
    }
    scanned += rows.length
    rows.forEach(r => {
      if (!r.settled) { unsettled++; return }
      old.push(r._id)
    })
    if (rows.length < PAGE) break
    skip += rows.length
    // 够一批就停：剩下的下一趟再来（反正幂等），别为了统计把超时跑穿
    if (old.length >= limit) { more = true; break }
  }

  const targets = old.slice(0, limit)
  let deleted = 0
  if (!dryRun) {
    for (const id of targets) {
      try {
        await db.collection(ROOMS).doc(id).remove()
        deleted++
      } catch (e) {
        console.error('[room.purge] 删除失败', id, e)
      }
    }
  }

  return {
    ok: true,
    before,
    dryRun,
    scanned,                    // 这次读了多少条
    matched: old.length,        // 其中可删的（已结算 + 早于 before）
    unsettled,                  // 没结算、这次不动
    willDelete: targets.length,
    deleted,
    limited: more || old.length > targets.length
  }
}

/* ---------------- 改名 ---------------- */
/**
 * 修改自己的花名。
 *
 * 花名存了两份：users.name 是权威值，rooms.seats[].name 是渲染用的冗余
 * （占座时从 users 拷过去）。只改一边会导致「我的」页换了名字、房间里还挂着旧名，
 * 所以两边都要更新。
 *
 * 校验必须在服务端重做一遍：前端那套只是即时提示，绕过页面直接调云函数照样能进来。
 * 重名也在这里挡掉 —— 同一间屋子出现两个一样的花名，谁是谁就说不清了。
 */
async function rename(openid, rawName) {
  const user = await getUser(openid)
  if (!user) return { ok: false, reason: 'no-user', text: '还没进过竹舍' }

  const v = L.validateName(rawName)
  if (!v.ok) return { ok: false, reason: v.reason, text: v.text }

  if (v.name === user.name) return { ok: true, name: v.name, unchanged: true }

  // 查重只需知道「有没有别人占用」，limit(2) 足够。
  // 查重失败时宁可拒绝，也不要冒着重名的风险写下去。
  try {
    const res = await db.collection(USERS).where({ name: v.name }).limit(2).get()
    const others = ((res && res.data) || []).filter(u => u && u._id !== openid)
    if (others.length) {
      return { ok: false, reason: 'duplicate', text: '这个花名已经有人用了' }
    }
  } catch (e) {
    console.error('[room.rename] 查重失败', e)
    return { ok: false, reason: 'error', text: '云深不知处，稍后再试' }
  }

  try {
    await db.collection(USERS).doc(openid).update({ data: { name: v.name } })
  } catch (e) {
    console.error('[room.rename] 写 users 失败', e)
    return { ok: false, reason: 'error', text: '云深不知处，稍后再试' }
  }

  // 只写 users 一处即可：座位不存花名，下一次 state / join 的快照会用
  // usersOf() 读到新名字；个人页从 selfSummary(user) 拿，也已经是最新的。
  return { ok: true, name: v.name }
}

/* ---------------- 入口 ---------------- */
exports.main = async event => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || 'join'

  // 运维入口：只有「没有 OPENID」（控制台 / 定时器）才放行。
  // purge 是不可逆的删除，绝不能挂在带 OPENID 的分支上 —— 小程序端
  // wx.cloud.callFunction 能直接打到 room，任何用户都能把历史房间清空。
  if (action === 'purge') {
    if (OPENID) return { ok: false, reason: 'forbidden' }
    try {
      return await purge(event || {})
    } catch (e) {
      console.error('[room] purge', e)
      return { ok: false, reason: 'error' }
    }
  }

  if (!OPENID) return { ok: false, reason: 'no-openid' }

  try {
    if (action === 'state') return await state(OPENID)
    if (action === 'rename') return await rename(OPENID, event && event.name)
    return await join(OPENID, event && event.wantNo)
  } catch (e) {
    console.error('[room] action=' + action, e)
    return { ok: false, reason: 'error', text: '云深不知处，稍后再试' }
  }
}
