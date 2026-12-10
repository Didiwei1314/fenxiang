/**
 * 云函数 settle：昨日小札 + 每日冻结
 *
 *   action: 'report'        客户端拉小札（只认「昨日」，旧的不弹）
 *   定时触发（00:05，01:05 补漏）  冻结昨天每间房的排名，写进 user.pendingReport
 *
 * 为什么要 pendingReport 这个中间字段，而不是直接写 user.report：
 *   定时器 00:05 跑，用户可能 00:02 就进来了（此时 room.join 里的
 *   rolloverIfNeeded 已经把当日字段清零）。两条路径都想写「昨天的成绩」，
 *   谁先谁后都可能，直接写 report 会互相覆盖。
 *   所以定时器只写 pendingReport（不碰任何当日字段），
 *   由 rolloverIfNeeded 认领 —— 它手里的 base 数据才是清零点之前的。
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

/** YYYY-MM-DD 的 +8 区 23:59 → 时间戳。冻结排名必须用「昨天结束那一刻」，
 *  不能用 now，否则 NPC 的清气会按今天凌晨算，全员接近 0，排名全错。 */
function dayEndTs(dateStr) {
  const p = String(dateStr).split('-').map(Number)
  if (p.length !== 3 || !p[0]) return Date.now()
  return Date.UTC(p[0], p[1] - 1, p[2], 15, 59, 0)   // 23:59 (+8) = 15:59 UTC
}

async function getUser(openid) {
  try {
    const res = await db.collection(USERS).doc(openid).get()
    return (res && res.data) || null
  } catch (e) {
    return null
  }
}

/* ================= 小札 ================= */
async function report(openid) {
  const user = await getUser(openid)
  if (!user) return { ok: false, reason: 'nouser' }
  const r = user.report
  if (!r) return { ok: true, report: null }

  // 只认「昨日」。隔几天回来时 report 还停在几天前（跨天 rollover 才会搬新的，
  // 而人没来就不会 rollover），直接弹出来等于告诉他「你昨天坐了 45 分钟」——
  // 那天他其实一分钟都没坐。空着比撒谎好：前端拿到 null 就不弹。
  // 老数据没有 date 字段，判不了，照旧给（宁可多弹一次，也别让老用户丢小札）。
  if (r.date && r.date !== L.prevDay()) return { ok: true, report: null }

  // 与 utils/mock.js 的 getReport() 字段完全一致：
  // 静态部分来自冻结的快照，动态部分（今日/累计）现取，
  // 否则「今日已得」会永远停在结算那一刻。
  return {
    ok: true,
    report: {
      rank: r.rank,
      seats: r.seats,
      sticks: r.sticks,
      minutes: r.minutes,
      qi: r.qi,
      todayQi: Math.round(user.dailyQi || 0),
      totalQi: Math.round(user.totalQi || 0),
      todayMinutes: Math.round(user.minutes || 0),
      yesterdayMinutes: r.minutes
    }
  }
}

/* ================= 每日冻结 ================= */
async function settleDay(dateStr) {
  const yTs = dayEndTs(dateStr)
  let settledRooms = 0
  let settledUsers = 0

  // 分页读当天所有房间（一页 100，MVP 够用）
  let skip = 0
  for (;;) {
    const res = await db.collection(ROOMS)
      .where({ date: dateStr })
      .orderBy('no', 'asc')
      .skip(skip)
      .limit(100)
      .get()
    const rooms = res.data || []
    if (!rooms.length) break

    for (const room of rooms) {
      if (room.settled) continue

      // 用「昨天 23:59」算排名，不是用 now。
      // 冻结的是「当天在这间房坐过的真人」，不能因为某人 23:40 之后没再发请求
      // （租约过期、被渲染成暂离）就把他从榜上抹掉。
      //
      // 名次只算真人（lib.materialize 里道友的 rank 恒为 0），所以冻结出来的
      // 「第 X 席」和用户 22:00 截榜时看到的完全一致 —— 以前道友参与排名，
      // 23:59 的道友清气已经涨满，500 分的人在房 1 会从第 1 掉到第 5。
      const snap = L.materialize(room, yTs, null)
      const realSeats = snap.seats.filter(s => !s.isNpc)
      const rankByUid = {}
      realSeats.forEach(s => { rankByUid[s.uid] = s.rank })
      // 这间房昨天的最高清气（真人）。不能取 seats[0]：那是 0 号槽位的人，不是榜首
      // （座位按 slot 排，第一名可能在任意槽位上）。留着当日榜的存档，
      // 将来「昨日榜首」这类展示直接读它，别再去反推。
      const topQi = realSeats.reduce((m, s) => Math.max(m, Number(s.qi) || 0), 0)

      // 【必须同时扫 seats 和 past】被顶掉座位的人整条记录搬进了 past，
      // 只扫 seats 的话他根本不会有 pendingReport，第二天小札里的名次
      // 会退回「昨天以前的 lastRank」—— 一个 22 点被挤走的人，名次是前天的。
      const seen = {}
      const people = []
      ;(room.seats || []).forEach(s => {
        if (s.openid && !seen[s.openid]) { seen[s.openid] = 1; people.push(s) }
      })
      ;(room.past || []).forEach(s => {
        if (s.openid && !seen[s.openid]) { seen[s.openid] = 1; people.push(s) }
      })

      /**
       * 「昨日 N 人同坐」的口径：**当天在这间房里坐过的真人**（seats ∪ past 去重）。
       *
       * 不能再用 materialize 出来的 realSeats —— 那是「23:59 还占着座的人」。
       * 白天满 8 人、有人先走、座位又被后来的人顶上，到半夜可能只剩 1 个人在座，
       * 小札就写成「1 人同坐」，而用户明明跟 7 个人一起坐了一整天。
       * past 里的人本来就已经参与排名（见下面循环），人数却不算他们，两处口径不一致。
       */
      const sitters = Math.max(1, people.length)

      // 一间房最多 8 个人，并行写比串行快 8 倍 —— 定时器只有 60 秒
      const tasks = people.map(seat => (async () => {
        const uid = 'u_' + L.hash(seat.openid).toString(36)
        // past 里的人不在 8 席里（位子已经被别人坐了），名次只能拿他的清气
        // 和在座的真人比一比。分母是「真人总数 + 1（他自己）」——
        // 道友不参与，所以最差也就是最后一名，不会是「第 9 席」。
        const myQi = Number(seat.qi) || 0
        const rank = rankByUid[uid] ||
          Math.min(realSeats.length + 1, realSeats.filter(x => x.qi > myQi).length + 1)
        try {
          const u = await getUser(seat.openid)
          if (!u) return

          // 00:02 就进过房的人已经 rollover 过了（day 已是今天），当日字段
          // 清零、小札也生成了。这时候再写 pendingReport：
          //   ① 日期对不上，永远不会被认领；
          //   ② 数值全是 0 / 今天的，反而把 lastRank 写坏。
          // 所以这类人只补正小札，不写 pendingReport。
          //
          // 【必须同时补 seats】rollover 那一刻定时器还没跑，兜底只能拿 lastRank
          // 顶同坐人数，于是写成「1 人同坐、第 1 席」；等 00:05 结算到了，
          // 以前只改 rank 不改 seats，这个 1 就永远留在了小札上。
          if (u.day !== dateStr) {
            const cur = u.report
            const patch = { lastRank: rank, lastSeats: sitters }
            if (cur && cur.date === dateStr) {
              patch.report = Object.assign({}, cur, { rank, seats: sitters })
            }
            await db.collection(USERS).doc(seat.openid).update({ data: patch })
            return
          }

          // 只写 pendingReport，不碰 day / dailyQi / minutes 等当日字段
          await db.collection(USERS).doc(seat.openid).update({
            data: {
              pendingReport: {
                date: dateStr,
                rank,
                // 同坐人数按真人算：名次已经是「真人里第几」，
                // 人数还写 8 就会出现「与 7 位道友同窗，你坐在第 1 席」。
                // 口径是「当天在这间房坐过的人」，不只是此刻还在座的 —— 见 sitters。
                seats: sitters,
                sticks: u.sticks || 0,
                minutes: Math.round(u.minutes || 0),
                qi: Math.round(u.dailyQi || 0)
              },
              lastRank: rank,
              // 定时器万一没跑到、走 rollover 兜底时，人数不至于又退回 1
              lastSeats: sitters
            }
          })
          settledUsers++
        } catch (e) {
          console.error('[settle] 写 user 失败', seat.openid, e)
        }
      })())
      await Promise.all(tasks)

      await db.collection(ROOMS).doc(room._id).update({
        data: {
          settled: true,
          settledAt: Date.now(),
          snapshot: { date: dateStr, realCount: snap.realCount, topQi }
        }
      })
      settledRooms++
    }

    if (rooms.length < 100) break
    skip += rooms.length
  }

  return { date: dateStr, settledRooms, settledUsers }
}

/* ================= 入口 ================= */
exports.main = async event => {
  // 定时触发器传的是 { Type: 'Timer', TriggerName: 'dailySettle', Time: ... }
  // 三种写法都认一下：控制台手动「测试」时也能模拟（只传 Type）
  const isTimer = !!(event && (event.Type === 'Timer' || event.TriggerName || event.triggerName))

  if (isTimer) {
    // 显式算「昨天」，不依赖触发器的时间：即使 cron 配错时区，日期也不会错
    const y = L.dayKey(Date.now() - 24 * 3600 * 1000)
    // 两个定时器都走这里：00:05 正牌、01:05 补漏。补漏之所以安全，全靠
    // room.settled —— 已经冻结过的房间整间跳过，所以第二趟只会捡第一趟
    // 因超时/异常漏掉的那几间，不会把用户的小札重算成另一个数。
    // 一次挂掉就让所有人丢小札（只剩 rollover 的本地兜底，名次可能不对），
    // 这个代价比多跑一趟大得多。
    const r = await settleDay(y)
    console.log('[settle] 定时结算完成', r)
    return r
  }

  const { OPENID } = cloud.getWXContext()

  // 手动补跑（控制台 -> 云函数测试）：{ action:'settleNow', date?:'2026-11-23' }
  //
  // 【必须放在 OPENID 判断里面】小程序端 wx.cloud.callFunction 能直接打到 settle，
  // 而 settleNow 是可写且不可逆的：房间一旦标记 settled，00:05 的正牌结算就会整间跳过，
  // 用户当天的小札永远停在中途那个数字上（没有重算入口）。
  // 控制台/定时器没有 OPENID，所以「没有 OPENID」正好就是运维身份的判据。
  if (!OPENID) {
    if (event && event.action === 'settleNow') {
      return await settleDay(event.date || L.dayKey(Date.now() - 24 * 3600 * 1000))
    }
    return { ok: false, reason: 'no-openid' }
  }

  if (event && event.action === 'settleNow') return { ok: false, reason: 'forbidden' }

  const action = (event && event.action) || 'report'
  try {
    if (action === 'report') return await report(OPENID)
    return { ok: false, reason: 'bad-action' }
  } catch (e) {
    console.error('[settle] action=' + action, e)
    return { ok: false, reason: 'error' }
  }
}
