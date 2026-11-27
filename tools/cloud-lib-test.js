/**
 * room/lib.js 纯逻辑测试（不需要云环境）
 *
 * 关注三件事：
 *   1) 快照形状与 utils/mock.js 的 toSnapshot 一致 —— 页面靠它渲染
 *   2) NPC 是纯函数：同一时刻结果恒定，相邻时刻连续（不跳变）
 *   3) 时区：云函数是 UTC，dayKey/secOfDay 必须是 +8
 */
const ROOT = require('path').join(__dirname, '..')
const L = require(ROOT + '/cloudfunctions/room/lib.js')
const { INCENSE_TYPES, RULES } = require(ROOT + '/utils/config.js')

let ok = true
const ck = (c, m, e) => {
  console.log((c ? '  ✓ ' : '  ✗ ') + m + (e !== undefined ? '：' + JSON.stringify(e) : ''))
  if (!c) ok = false
}

const room = {
  _id: '2026-11-24#1',
  date: '2026-11-24',
  no: 1,
  seats: [
    { slot: 2, openid: 'oA', name: '竹里抄书人', avatarId: 1, qi: 340, state: 'burning', type: 'normal', totalSec: 1500, startAt: 1000, endAt: Date.now() + 600000 },
    { slot: 5, openid: 'oB', name: '空山煮茶人', avatarId: 2, qi: 90, state: 'idle', type: 'short', totalSec: 900, startAt: 0, endAt: 0 }
  ]
}

console.log('===== A. 快照形状 =====')
const now = Date.now()
const snap = L.materialize(room, now, 'oA')
ck(snap.seats.length === 8, '固定 8 席', snap.seats.length)
ck(snap.realCount === 2 && snap.npcCount === 6, '真人 2 / 道友 6', [snap.realCount, snap.npcCount])
ck(snap.roomId === 108, '对外房号固定 108', snap.roomId)

const need = ['uid', 'name', 'avatar', 'isNpc', 'isSelf', 'qi', 'rank', 'row', 'col', 'medal', 'halo', 'state', 'tag', 'remainSec', 'endAt', 'totalSec']
const miss = []
snap.seats.forEach((s, i) => need.forEach(k => { if (!(k in s)) miss.push(i + ':' + k) }))
ck(miss.length === 0, '每席字段齐全（前端四层 diff 依赖）', miss)

ck(snap.seats[2].isSelf === true, 'isSelf 只标在 oA 那一席')
ck(snap.seats.filter(s => s.isSelf).length === 1, '只有一个人是「我」')
ck(/^\d\.\d\d$/.test(snap.seats[0].halo), 'halo 是两位小数字符串', snap.seats[0].halo)
ck(snap.seats[0].row === 0 && snap.seats[0].col === 0 && snap.seats[4].row === 1 && snap.seats[4].col === 0,
  'row/col 按 4 列切分', [snap.seats[0], snap.seats[4]].map(s => s.row + ',' + s.col))

// 名次只排真人：本场景道友最高 455 分，比真人最高的 340 还高，
// 但它 rank=0、不挂徽。这里必须先在真人里找最高，不能拿全场最高 ——
// 那会把一个不参与排名的道友当成「第一名」（这两条断言此前就是这么挂的）。
const reals = snap.seats.filter(s => !s.isNpc)
const maxSeat = reals.slice().sort((a, b) => b.qi - a.qi)[0]
ck(reals.length === snap.rankTotal, 'rankTotal = 真人总数（名次的分母）', snap.rankTotal)
ck(maxSeat.rank === 1, '清气最高的真人 rank=1', [maxSeat.qi, maxSeat.rank])
ck(maxSeat.medal === 'gold', '第一名金叶', maxSeat.medal)
// 不断言「道友一定比真人高」—— 道友清气是按当前时刻哈希算的，某些时刻可能
// 没有道友超过真人。真正的规则是不变量：所有道友 rank=0、永不挂徽。
const npcSeats = snap.seats.filter(s => s.isNpc)
ck(npcSeats.length > 0 && npcSeats.every(s => s.rank === 0 && !s.medal),
  '道友一律不占名次、不挂徽（不论清气多高）', npcSeats.map(s => [s.qi, s.rank, s.medal]))
// 只有 2 个真人 → 只发金和银。人少就是人少，不拿道友凑名额。
ck(snap.seats.filter(s => s.medal).length === 2, '真人 2 人 → 只发 2 枚徽（金、银）', snap.seats.filter(s => s.medal).map(s => s.medal))
ck(snap.seats.filter(s => s.medal === 'silver')[0].rank === 2, '银牌是第 2 名')

console.log('\n===== A2. 花名/头像读时注入（座位只存 openid） =====')
// 新座位只有 id + 香状态 + qi；名字/头像在 users 里，材料化时按 openid 注入。
const bareRoom = {
  ...room,
  seats: room.seats.map(s => ({
    slot: s.slot, openid: s.openid, qi: s.qi, state: s.state,
    type: s.type, totalSec: s.totalSec, startAt: s.startAt, endAt: s.endAt
  }))
}
const bare = L.materialize(bareRoom, now, 'oA')
ck(bare.seats[2].name === '' && bare.seats[2].avatar === L.AVATARS[0],
  '座位没存名字也不崩：空名 + 默认头像', [bare.seats[2].name, bare.seats[2].avatar])
const injected = L.materialize(bareRoom, now, 'oA', {
  oA: { name: '青苔扫雪人', avatarId: 2 },
  oB: { name: '寒江煮雪人', avatarId: 1 }
})
ck(injected.seats[2].name === '青苔扫雪人' && injected.seats[2].avatar === L.AVATARS[2],
  '名字/头像按 openid 从 users 注入', [injected.seats[2].name, injected.seats[2].avatar])
ck(injected.seats[5].name === '寒江煮雪人' && injected.seats[5].qi === 90,
  '注入只覆盖名字/头像，清气与香状态原样保留', [injected.seats[5].name, injected.seats[5].qi])
ck(snap.seats[2].name === '竹里抄书人',
  '老房间座位残留的旧名字仍能兜底显示（灰度期不白屏）', snap.seats[2].name)

console.log('\n===== B. NPC 是纯函数 =====')
const a = L.materialize(room, now, 'oA')
const b = L.materialize(room, now, 'oA')
ck(JSON.stringify(a) === JSON.stringify(b), '同一时刻两次结果完全一致')

// 找一个确定连续处于 burning 的时刻再验递减（随机时刻可能刚好卡在边界）
let tBurn = now
for (let i = 0; i < 3000; i++) {
  const a1 = L.npcAt(room._id, 3, now + i * 1000)
  const a2 = L.npcAt(room._id, 3, now + (i + 31) * 1000)
  if (a1.state === 'burning' && a2.state === 'burning') { tBurn = now + i * 1000; break }
}
const npc0 = L.npcAt(room._id, 3, tBurn)
const npc1 = L.npcAt(room._id, 3, tBurn + 30000)
ck(npc0.uid === npc1.uid && npc0.name === npc1.name, '同一槽位的道友身份不变')
ck(npc0.state === 'burning' && npc1.state === 'burning', '找到连续烧香区间')
ck(npc0.remainSec - npc1.remainSec === 30, '倒计时与真实时间同步（30 秒 → 少 30 秒）', [npc0.remainSec, npc1.remainSec])

// 连续 3 分钟逐秒检查：不能出现「上一秒在烧、下一秒突然多烧 20 分钟」
let jumps = 0
for (let s = 0; s < 180; s++) {
  const p = L.npcAt(room._id, 4, now + s * 1000)
  const q = L.npcAt(room._id, 4, now + (s + 1) * 1000)
  if (p.state === 'burning' && q.state === 'burning' && p.remainSec - q.remainSec !== 1) jumps++
}
ck(jumps === 0, '连续 180 秒内倒计时无跳变', jumps)

console.log('\n===== C. 道友的清气要和真人同一量级 =====')
const noon = Date.UTC(2026, 10, 24, 4, 0, 0)   // +8 的中午 12:00
const npcQis = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcAt('2026-11-24#1', i, noon).qi)
ck(npcQis.every(q => q >= 0 && q <= 600), '中午时道友清气都在 0~600（真人上限也是 600）', npcQis)
const eod = Date.UTC(2026, 10, 24, 15, 50, 0)  // +8 的 23:50
const eodQis = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcAt('2026-11-24#1', i, eod).qi)
ck(Math.max(...eodQis) <= 600, '到夜里封顶 600，不会碾压真人', Math.max(...eodQis))
ck(Math.max(...eodQis) >= 150, '到夜里也有积累，光环不会一片黑', Math.max(...eodQis))

console.log('\n===== D. 道友名字不重 =====')
const names = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcPersona('2026-11-24#1', i).name)
const dup = names.filter((n, i) => names.indexOf(n) !== i)
ck(dup.length === 0, '7 个补位道友 + 空槽不重名', dup.length ? dup : names.join('/'))

console.log('\n===== E. 时区（云函数是 UTC） =====')
// 2026-11-24 16:30 UTC = 2026-11-25 00:30 (+8) → 应该算新的一天
const t = Date.UTC(2026, 10, 24, 16, 30, 0)
ck(L.dayKey(t) === '2026-11-25', 'UTC 16:30 属于次日（+8）', L.dayKey(t))
ck(L.secOfDay(t) === 1800, '当日秒数 = 00:30 = 1800', L.secOfDay(t))
ck(L.hourOf(Date.UTC(2026, 10, 24, 14, 0, 0)) === 22, 'UTC 14:00 = 22 点（不计榜判定用）', L.hourOf(Date.UTC(2026, 10, 24, 14, 0, 0)))

console.log('\n===== F. 与前端配置一致 =====')
ck(L.TYPES.length === INCENSE_TYPES.length, '香型数量一致')
L.TYPES.forEach((t, i) => {
  const c = INCENSE_TYPES[i]
  ck(t.key === c.key && t.minutes === c.minutes && t.qi === c.qi, `香型 ${t.key} 与 utils/config.js 一致`, [t.minutes, t.qi])
})
ck(L.SEAT_COUNT === RULES.SEAT_COUNT, '席位数量一致', L.SEAT_COUNT)

console.log('\n===== G. 座位不重排 + 道友不占名次 =====')
const bigSeat = { slot: 7, openid: 'oC', name: '晚照独坐人', avatarId: 0, qi: 9999, state: 'idle', type: 'long', totalSec: 0, startAt: 0, endAt: 0 }
const room2 = { ...room, seats: room.seats.concat([bigSeat]) }
const s2 = L.materialize(room2, now, 'oC')
ck(s2.seats[7].uid === 'u_' + L.hash('oC').toString(36), '清气第一的人仍然坐在 7 号槽（不因排名换位）', s2.seats[7].name)
ck(s2.seats[7].rank === 1, '排名只体现在徽章上', s2.seats[7].rank)

// 道友不占名次：造一个清气极低的真人，房间里还有 5 个比他高的道友 ——
// 旧实现里他会被挤到第 8 席、拿不到徽章（这正是「人不满也赢不过」的来源）。
const topNpcQi = Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcAt(L.roomSeed(room), i, now).qi))
const lowRoom = {
  ...room,
  seats: room.seats.concat([{ slot: 7, openid: 'oSelf', name: '我自己', avatarId: 0, qi: 10, state: 'idle', type: 'long', totalSec: 0, startAt: 0, endAt: 0 }])
}
const lowSnap = L.materialize(lowRoom, now, 'oSelf')
const me = lowSnap.seats.find(x => x.isSelf)
ck(topNpcQi > me.qi, '场景成立：道友的清气比这位真人高', [topNpcQi, me.qi])
ck(me.rank === 3, '真人 3 人 → 他仍然是第 3 席（不因道友更高而垫底）', me.rank)
ck(me.medal === 'bronze', '第 3 席照拿铜叶', me.medal)
ck(lowSnap.seats.filter(s => s.isNpc).every(s => s.rank === 0 && !s.medal),
  '道友 rank 恒为 0、永不挂徽', lowSnap.seats.filter(s => s.isNpc).map(s => [s.rank, s.medal]))

console.log('\n===== H. 座位租约（离开判定） =====')
const T0 = now
const burn = { slot: 0, openid: 'oB', name: '烧香的人', state: 'burning', startAt: T0 - 20 * 60000, endAt: T0 + 5 * 60000, lastSeenAt: T0 - 20 * 60000 }
ck(L.seatAlive(burn, T0), '焚香中：即便 20 分钟没请求，仍在座（主路径就是走开）')
ck(L.seatAlive(burn, T0 + 5 * 60000 + 14 * 60000), '香尽 14 分钟：还在宽限里')
ck(!L.seatAlive(burn, T0 + 5 * 60000 + 16 * 60000), '香尽 16 分钟：租约到期')

const sit = { slot: 1, openid: 'oC', name: '静坐的人', state: 'idle', lastSeenAt: T0 }
ck(L.seatAlive(sit, T0 + 9 * 60000), '静坐 9 分钟：还在')
ck(!L.seatAlive(sit, T0 + 11 * 60000), '静坐 11 分钟：让位')

const legacy = { slot: 2, openid: 'oD', name: '老数据', state: 'idle' }
ck(L.seatAlive(legacy, T0 + 24 * 3600 * 1000), '没有时间戳的老记录不误杀')

const mixed = { _id: '2026-11-24#1', no: 1, date: '2026-11-24', seats: [burn, sit, legacy] }
ck(L.liveSeats(mixed, T0 + 11 * 60000).length === 2, '活座位 = 2（静坐的那位到期了）', L.liveSeats(mixed, T0 + 11 * 60000).length)
const mixedSnap = L.materialize(mixed, T0 + 11 * 60000, null)
ck(mixedSnap.realCount === 3, '过期的人还在席上（不再被 NPC 顶掉）', mixedSnap.realCount)
ck(mixedSnap.liveCount === 2, '但「在场真人」只算 2（顶栏不虚高）', mixedSnap.liveCount)
const awaySeat = mixedSnap.seats.find(s => s.openid === undefined && s.uid && s.name === '静坐的人')
ck(awaySeat && awaySeat.away === true && awaySeat.state === 'away' && awaySeat.tag === '暂离',
  '过期的那个人标成「暂离」', awaySeat && [awaySeat.away, awaySeat.state, awaySeat.tag])
ck(L.seatExpireAt(burn) === burn.endAt + L.BURN_GRACE_SEC * 1000, '焚香的到期时刻 = endAt + 宽限')
ck(L.seatExpireAt(sit) === sit.lastSeenAt + L.IDLE_TTL_SEC * 1000, '静坐的到期时刻 = lastSeenAt + 租约')
ck(L.seatExpireAt(legacy) === Number.MAX_SAFE_INTEGER, '没有时间戳的老记录永不判死（挤占时排最后）')

console.log('\n===== I. NPC 人设只跟房间序号有关 =====')
const sameNoOtherDay = { _id: '2026-12-31#1', no: 1, date: '2026-12-31', seats: [] }
ck(L.npcPersona(L.roomSeed(mixed), 0).name === L.npcPersona(L.roomSeed(sameNoOtherDay), 0).name,
  '同号房跨天还是那几位道友', L.npcPersona(L.roomSeed(mixed), 0).name)
ck(L.npcPersona(L.roomSeed(mixed), 0).name !== L.npcPersona(L.roomSeed({ no: 2 }), 0).name,
  '不同房间是不同的道友')
ck(L.npcAt(L.roomSeed(mixed), 0, now).name === L.npcAt(L.roomSeed(sameNoOtherDay), 0, now).name,
  'materialize 实际取到的也是同一个人')

console.log('\n===== J. 子时边界（dayEnd / prevDay） =====')
// +8 的 12 月 24 日 23:59:59.999 是这一天的最后一毫秒
const lastMs = Date.parse('2026-12-24T23:59:59.999+08:00')
ck(L.dayEnd(lastMs) === lastMs, 'dayEnd 落在 23:59:59.999', new Date(L.dayEnd(lastMs)).toISOString())
ck(L.dayEnd(Date.parse('2026-12-24T00:00:00+08:00')) === lastMs, '当天第一毫秒算出来的也是同一个 dayEnd')
ck(L.dayKey(L.dayEnd(lastMs)) === '2026-12-24', 'dayEnd 仍属于当天')
ck(L.dayKey(L.dayEnd(lastMs) + 1) === '2026-12-25', 'dayEnd + 1ms 就跨天了')
ck(L.prevDay(lastMs) === '2026-12-23', 'prevDay 正确', L.prevDay(lastMs))
ck(L.prevDay(Date.parse('2027-01-01T00:00:01+08:00')) === '2026-12-31', '跨年也算得对', L.prevDay(Date.parse('2027-01-01T00:00:01+08:00')))

// 香型阈值：23:35 之后点不了标准香（25 分钟），23:45 之后点不了短香，23:15 之后点不了长香
const canLight = (hhmm, minutes) => {
  const t = Date.parse('2026-12-24T' + hhmm + ':00+08:00')
  return t + minutes * 60000 <= L.dayEnd(t)
}
ck(!canLight('23:35', 25), '23:35 点标准香 → 跨天，拒')
ck(canLight('23:34', 25), '23:34 点标准香 → 23:59 燃尽，可以')
ck(!canLight('23:45', 15), '23:45 点短香 → 跨天，拒')
ck(canLight('23:44', 15), '23:44 点短香 → 23:59 燃尽，可以')
ck(!canLight('23:15', 45), '23:15 点长香 → 跨天，拒')
ck(canLight('23:14', 45), '23:14 点长香 → 23:59 燃尽，可以')

console.log('\n===== K. past 裁剪（P2-2）与对外房号（P2-5） =====')
const rec = (id, st, settled) => ({ openid: id, startAt: st, endAt: st, lastSettledStartAt: settled ? st : 0 })
ck(L.pendingOf(rec('a', 5, false)) === true, 'pendingOf：幂等键没对上 → 未结算')
ck(L.pendingOf(rec('a', 5, true)) === false, 'pendingOf：幂等键对上 → 已结算')
ck(L.pendingOf({ openid: 'a' }) === false, 'pendingOf：没有 startAt → 不算未结算')

const pastList = [rec('a', 1, true), rec('b', 2, true), rec('a', 3, true), rec('c', 4, false), rec('c', 5, false)]
const pruned = L.prunePast(pastList)
ck(pruned.length === 4, '同一个人的两条流水合成一条，未结算的两条都留',
  pruned.map(s => s.openid + ':' + s.startAt))
ck(pruned.filter(s => s.openid === 'a')[0].startAt === 3, '留的是最新那条')

const big = []
for (let i = 0; i < 100; i++) big.push(rec('u' + i, i + 1, true))
const capped = L.prunePast(big, 8)
ck(capped.length === 8, '超过上限按上限截断', capped.length)
ck(capped[0].startAt === 93 && capped[7].startAt === 100, '截断时留下的是最新的 8 条',
  [capped[0].startAt, capped[7].startAt])
const cappedPend = L.prunePast(big.concat([rec('x', 999, false)]), 8)
ck(cappedPend.length === 8 && cappedPend.some(s => s.openid === 'x'),
  '未结算的不会被上限挤掉（丢了就是白烧；挤掉的是最老的已结算流水）',
  cappedPend.map(s => s.openid))
ck(L.prunePast(null).length === 0, '空数组不炸')

// 对外房号是定数：不随真实房号变，否则「第 1 间」等于把今天的人数写在脸上
const r1 = L.materialize({ _id: '2026-11-24#1', date: '2026-11-24', no: 1, seats: [] }, now, null)
const r9 = L.materialize({ _id: '2026-11-24#9', date: '2026-11-24', no: 9, seats: [] }, now, null)
ck(r1.roomId === 108 && r9.roomId === 108, '1 号房和 9 号房对外都是第 108 间', [r1.roomId, r9.roomId])

console.log('\n===== L. 本地调试降噪（只在非云端进程里抬阈值） =====')
const EE = require('events').EventEmitter
const savedMax = EE.defaultMaxListeners
ck(typeof L.quietLocalDebug === 'function' && typeof L.isCloudRuntime === 'function',
  'lib 导出了这两个函数（三个入口 require 的就是它）')
ck(L.isCloudRuntime({ SCF_FUNCTIONNAME: 'room' }) === true, '云上（SCF_FUNCTIONNAME）识别为云端')
ck(L.isCloudRuntime({ TENCENTCLOUD_RUNENV: 'SCF' }) === true, '云上（TENCENTCLOUD_RUNENV）识别为云端')
ck(L.isCloudRuntime({}) === false, '本地调试识别为非云端')
EE.defaultMaxListeners = 10
ck(L.quietLocalDebug({ SCF_FUNCTIONNAME: 'room' }) === false && EE.defaultMaxListeners === 10,
  '云端一个字节都不改', EE.defaultMaxListeners)
ck(L.quietLocalDebug({}) === true && EE.defaultMaxListeners === 0,
  '本地把上限抬掉（0 = 不限，那条 SDK 的 socket 警告不再刷屏）', EE.defaultMaxListeners)
EE.defaultMaxListeners = savedMax

console.log('\n===== M. 名次只排真人（房间号不再决定难度） =====')
// 不写死房号：哈希一改，写死的那间就不是「最难」了。
// 从 40 间房里挑「道友最强」的一间——8 席里最高分那位的 qi 最大者。
const T22 = Date.UTC(2026, 10, 24, 14, 0, 0)      // +8 的 22:00（截榜时刻）
const T2359 = Date.UTC(2026, 10, 24, 15, 59, 0)   // +8 的 23:59（settle 冻结用的时刻）
let hardNo = 1, hardTop = -1
for (let no = 1; no <= 40; no++) {
  const top = Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcAt('no:' + no, i, T22).qi))
  if (top > hardTop) { hardTop = top; hardNo = no }
}
const hell = {
  _id: '2026-11-24#' + hardNo, date: '2026-11-24', no: hardNo,
  seats: [{ slot: 0, openid: 'oH', name: '寒江客', avatarId: 0, qi: 400, state: 'idle', type: 'normal', totalSec: 0, startAt: 0, endAt: 0 }]
}
const hSnap = L.materialize(hell, T22, 'oH')
const hMe = hSnap.seats[0]
const hellNpcTop = Math.max(...hSnap.seats.filter(s => s.isNpc).map(s => s.qi))
ck(hardNo >= 1 && hellNpcTop > 400, `场景成立：${hardNo} 号房的道友最高 ${hellNpcTop} 分，比 400 高`, hellNpcTop)
ck(hSnap.rankTotal === 1, '1 人房 → rankTotal 就是 1', hSnap.rankTotal)
ck(hMe.rank === 1 && hMe.medal === 'gold', '400 分在「最难那间」也是第 1 席金叶', [hMe.rank, hMe.medal])
ck(hMe.halo === '0.70', '光环按真人最高分归一（不被道友的高分衬暗）', hMe.halo)

// 刚进房 0 分：名次是第 1（房间里就他），但徽章要等第一炷入账才亮
const fresh = L.materialize({ ...hell, seats: [{ ...hell.seats[0], qi: 0 }] }, T22, 'oH').seats[0]
ck(fresh.rank === 1 && fresh.medal === '', '0 分拿名次但不挂徽（烧了才有）', [fresh.rank, fresh.medal])

// 22 点截榜后名次不能再动：真人已停止得分，道友的 qi 还在涨到 600。
// 旧实现里 500 分的人在 1 号房 22:00 第 1、23:59 掉到第 5（settle 正是用 23:59 冻结）。
const h22 = L.materialize(hell, T22, 'oH').seats[0]
const h59 = L.materialize(hell, T2359, 'oH').seats[0]
ck(h22.rank === 1 && h59.rank === 1, '22:00 与 23:59 的名次一致（截榜后不再下滑）', [h22.rank, h59.rank])
ck(h22.medal === h59.medal, '徽章也不变（小札不会跟当场看到的打架）', [h22.medal, h59.medal])

console.log('\n===== N. 道友的实力要散开（哈希雪崩） =====')
// 只用 FNV-1a 时，'no:1#0' … 'no:1#7' 的高位连号，同一间房 8 个道友的
// goalMinutes 只差 14 分钟 → 房号直接决定难度。mix32 之后必须散开。
const spreadOf = no => {
  const g = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcPersona('no:' + no, i).goalMinutes)
  return Math.max(...g) - Math.min(...g)
}
const spreads = []
for (let no = 1; no <= 40; no++) spreads.push(spreadOf(no))
const minSpread = Math.min(...spreads)
ck(minSpread >= 40, `每间房 8 席的「打算坐多久」至少差 40 分钟（最小 ${minSpread}，房 ${spreads.indexOf(minSpread) + 1}）`, minSpread)
ck(spreads.filter(s => s >= 80).length >= 20, '40 间房里至少一半跨度 ≥ 80 分钟', spreads)

// 反过来：房号不能再决定难度 —— 各房平均值之间的差异应该只剩「抽 8 个人」的
// 统计噪声（理论 sd ≈ 11 分钟），而不是被哈希高位切成两档。
// 旧实现的对照值：sd = 26.4、min 50 / max 138；现在 sd = 10.0、min 61 / max 107。
const means = []
for (let no = 1; no <= 40; no++) {
  const g = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcPersona('no:' + no, i).goalMinutes)
  means.push(g.reduce((a, b) => a + b, 0) / 8)
}
const mu = means.reduce((a, b) => a + b, 0) / means.length
const sd = Math.sqrt(means.reduce((a, b) => a + (b - mu) ** 2, 0) / means.length)
ck(sd < 16, `各房平均实力只剩抽样噪声，不再分档（sd ${sd.toFixed(1)} 分钟；旧实现 26.4）`, sd.toFixed(1))
ck(sd > 4, '也不是被拍平成同一个数（真的在随机，不是退化）', sd.toFixed(1))
ck(mu > 85 && mu < 105, '整体均值落在 40~150 的中段（均匀抽样应 ≈ 92）', mu.toFixed(1))

// 数值字段散开，但名字不能撞：同一间房 8 席必须互不重名（名字仍走未雪崩的 h）
let dupRooms = 0
for (let no = 1; no <= 200; no++) {
  const names = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcPersona('no:' + no, i).name)
  if (new Set(names).size !== 8) dupRooms++
}
ck(dupRooms === 0, '200 间房里没有一间出现两个同名道友', dupRooms)

// 头像/香型也要散：旧实现里头像的步长 gcd=2，一间房只出得来 3 种
let fewAvatar = 0, fewType = 0
for (let no = 1; no <= 100; no++) {
  const ps = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcPersona('no:' + no, i))
  if (new Set(ps.map(p => p.avatar)).size < 3) fewAvatar++
  if (new Set(ps.map(p => p.type.key)).size < 2) fewType++
}
ck(fewAvatar === 0, '没有「一屋 8 个人只有 2~3 种头像」的房间', fewAvatar)
ck(fewType === 0, '每间房至少有两种香型在烧', fewType)

// 相位：旧实现 8 席只差 77 秒（全屋同时点香、同时灭，房间一阵一阵地黑）
const ph = [0, 1, 2, 3, 4, 5, 6, 7].map(i => L.npcPersona('no:1', i).phase)
ck(Math.max(...ph) - Math.min(...ph) > 300, '8 席相位铺开在 10 分钟以上（不再同起点香）', Math.max(...ph) - Math.min(...ph))

// 散开之后，任一时刻仍应有 5~7 席在烧（60% 占空比），房间不会空
let burning = 0, total = 0
for (let m = 0; m < 1440; m += 10) {
  const t = Date.UTC(2026, 10, 24, 0, 0, 0) + m * 60000
  for (let i = 0; i < 8; i++) { total++; if (L.npcAt('no:1', i, t).state === 'burning') burning++ }
}
ck(burning / total > 0.5 && burning / total < 0.7, '全天在烧比例 ≈ 60%（60% 的占空比）', (burning / total).toFixed(2))

console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
process.exit(ok ? 0 : 1)
