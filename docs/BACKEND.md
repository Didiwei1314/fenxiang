# 云端竹舍 · 后端规划（微信云开发）

> 目标：把 `utils/mock.js` 原地换成真后端，**页面渲染一行不改**。
> 现有 `toSnapshot()` 的输出形状就是接口契约，云函数必须返回同样的东西。
>
> 玩法规则、临界情况、以及「看起来像 bug 其实是设计」的清单见 `docs/RULES.md`；
> 本文只讲实现与契约。

---

## 0. 边界

做：

- 今日房间分配、8 席快照、点香状态机、清气结算、昨日小札
- 防篡改（香型白名单 + 服务端时间戳校验）
- 跨天惰性重置 + 每日定时结算

不做（这一版）：

- 实时通道 / watch / 推送
- 好友、风铃、任何真人之间的交互
- 历史榜单、段位、皮肤
- 除"今日房间"以外的任何房间概念

---

## 1. 总架构

```
pages/room/room.js
      │  只认 5 个方法：joinRoom / poll / startIncense / finishIncense / getReport
      ▼
utils/api.js          ← 唯一出口。CLOUD / MOCK 双通道，云失败自动降级
      │
      ▼  wx.cloud.callFunction
┌─────────────┬──────────────┬─────────────┐
│  room       │  incense     │  settle     │
│ join/state  │ start/finish │ report/cron │
└─────────────┴──────────────┴─────────────┘
      │
      ▼
  云数据库：users（1 doc/openid）· rooms（1 doc/房间/天）
```

**三个云函数**（与 PRD 一致），一个定时触发器。

---

## 2. 集合设计

### `users`（`_id` = openid）

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 花名。入场时服务端生成；用户可在「我的」页改名（`room.rename`）。**只存这里一份** —— 房间座位不冗余名字，快照渲染时按 openid 现查现注入，所以改名不涉及房间表。改名走服务端校验（2–12 字、汉字/字母/数字、宗教禁用词）+ 全局查重 |
| `avatarId` | number | 0–5，同上（同样只在 users 里存一份） |
| `totalQi` | number | 累计清气，通宵不清零 |
| `day` | string | `YYYY-MM-DD`（+8 时区），当日数据的归属日 |
| `dailyQi` | number | 当日所得 |
| `minutes` | number | 当日专注分钟（真实时长，可超 150） |
| `sticks` | number | 当日炷数 |
| `roomId` | string \| null | 当前所在房间 `2026-11-24#1` |
| `slot` | number \| null | 0–7，**当天固定不变** |
| `report` | object \| null | 昨日小札快照，settle 写入 |
| `lastActiveAt` | number | 最后活跃时间戳 |

日字段平铺 + `day` 标记，而不是嵌 `today: {}`：一次读就拿到全部，跨天判断集中在一个函数里。这与 PRD「2 个集合」一致。

### `rooms`（`_id` = `${date}#${no}`）

| 字段 | 类型 | 说明 |
|---|---|---|
| `date` | string | 当日 |
| `no` | number | 当日第几间（显示用，也是 NPC 人设的种子） |
| `seats` | array | **只在座的真人**，每项见下表 |
| `past` | array | 当天坐过、但**已释放**的座位（保留 `qi` / `startAt`，补结算与审计用）。会裁剪：未结算的全留，同一个人只留最新一条，总数封顶 40 |
| `settled` | boolean | 当天是否已结算 |
| `snapshot` | object \| null | settle 冻结的当日结果 `{ date, realCount, topQi }`（`topQi` 是榜首清气，不是 0 号槽位） |

`seats[i]` / `past[i]` 的字段：

| 字段 | 说明 |
|---|---|
| `slot` | 0–7，当天固定 |
| `openid` | 是谁。**只存 id**：花名/头像属于用户，在 `users` 里，渲染快照时由 `usersOf()` 一次 `where _id in` 批量查出注入（`past[]` 里因此也不会残留旧花名）。`qi` 不跟着搬 —— 它是当日冻结快照，跨天补结算要靠它 |
| `qi` | 这一席的当日清气（重坐时从 `users.dailyQi` 恢复，**不能写 0**） |
| `state` | `idle` / `burning` |
| `type` / `totalSec` / `startAt` / `endAt` / `noRank` | 这一炷香 |
| `lastSettledStartAt` | 幂等键：同一炷只结算一次 |
| `joinedAt` / `lastSeenAt` | 入座时间 / 最后一次请求（租约用） |
| `releasedAt` | 只有 `past` 里有：被释放的时刻 |

**索引**：`rooms` 建复合索引 `date + no`。
`settle` 的查询是 `where({date}).orderBy('no')`，`room.join`/`incense.sweep` 是 `where({date})`（走索引前缀）。
没这条索引在数据量上来后会全表扫、超时。房间每天新增，一年约 9000 条，这条索引是必需的。

（不是 `date + countReal` —— 找空房不看人头字段，`claimSeat` 是在事务里读 `seats` 数组按租约自己数空位的。
`countReal` 这个字段已经删了：写过但从来没人读，留着只会让人以为它可信。）

**归档**：房间只被「当天」读过 —— `settle` 按 `date` 取、`sweep` 按 `date` 取、`join` 只碰今天，
过了子时再没人读第二次。所以它们只会一直堆着，直到撞配额。
`room{action:'purge', before:'YYYY-MM-DD'}` 按日期删旧房，**默认只预览**，只删 `settled` 的，
一次最多 50 间。用法见 `docs/DEPLOY.md` 第 5 节「归档旧房间」。

**权限**：两个集合都设为「仅管理端可读写」，前端一律走云函数。客户端直连数据库等于把 `qi` 交给用户改。

---

## 3. 关键决策：NPC 不入库

这是整套设计里唯一需要反直觉的地方。

原始想法是「NPC 也写进 `rooms.seats`，轮询时推进它」——**不行**，三个原因：

1. **写放大 + 并发冲突。** 8 个真人同屋，每人每十几秒轮询一次，每次都要把整份 `seats` 写回去。A 的写入会覆盖 B 刚改的那一席。要解决就得上事务，8 人 × 每分钟 5 次 = 大量事务冲突重试。
2. **不同客户端算出来的 NPC 不一样。** 每个客户端本地推进，回来一同步就跳。
3. **NPC 本来就没有"属于自己"的历史。** 它不需要记住今天烧了几炷——用户看到的只是「此刻在不在烧香 + 光环多亮 + 排第几名」。

所以 NPC 做成**纯函数**：`materialize(room, now)` 里按 `(roomId, slot, 当日已过秒数)` 确定性生成。同一个时刻、任何客户端、算出来完全一样，且天然连续（不需要存储）。

```js
// 每个 NPC 有自己的相位，避免 7 个人同时点香
const CYCLE = 40 * 60                     // 40 分钟一轮
const phase = (secOfDay + hash(slot) % 600) % CYCLE
const burning = phase < CYCLE * 0.6       // 一轮里 24 分钟在烧，16 分钟静坐
const remainSec = burning ? CYCLE * 0.6 - phase : 0
const type = INCENSE_TYPES[hash(slot) % 3]  // 每人固定香型
```

### 但「视觉节奏」和「清气实力」必须是两套账

第一版是「按视觉周期直接累加 qi」：一天 36 轮 × 100 = 2000+。
而真人受每日 150 分钟上限只可能拿到 600 —— **真人永远进不了前三，金银铜徽章直接作废**。
这是 `tools/cloud-lib-test.js` 的断言抓出来的，不是看代码看出来的。

所以拆成两条互不相干的曲线：

| | 依据 | 效果 |
|---|---|---|
| 在不在烧香 | `secOfDay % 40 分钟` + 每人相位 | 房间一直有人，看起来活着 |
| 清气质 | `goalMinutes(40~150) / 25 × 100 × (sod/86400)^0.8` | 与真人同量级，到夜里封顶 600 |

`goalMinutes` 也由 hash 定，所以同一位道友每天「打算坐多久」是稳定的，
不会今天像劳模、明天像躺平。`0.8` 次幂让白天涨得快、后半夜趋缓，
像"今天已经坐过了"而不是"进度条匀速跑"。

**哈希必须雪崩**：`hash()`（FNV-1a）对「只差最后一个字符」的字符串不散 ——
`'no:1#0'` 到 `'no:1#7'` 算出来只差一个常数倍，取高位就成了
119/121/…/133。所以 `npcPersona` 里除名字外都用 `mix32(hash(...))`（murmur3 的
fmix32）：8 个 slot 的头像、香型、相位、`goalMinutes` 才互不相关。名字故意
仍用未雪崩的 `h`——相邻 slot 的差正好让 24 个地名轮一遍，同房间 8 席必不重名。

~~顺带一条：排名排序加了 `(b.qi - a.qi) || (isNpc - isNpc)`，同分时真人排前。~~

**2026-11-24 起，道友彻底退出排名**（上面那条同分优先级也随之删掉了）：名次和徽章
只在真人之间算，`rank` 对道友恒为 0，`snap.rankTotal` 是真人总数。原因不是「真人赢不了」，
而是这条同分规则根本兜不住的三件事：

1. 房间永远满 8 席，所以永远在跟 7 个假人争前三；
2. 8 个道友的 `goalMinutes` 取自同一个哈希的**高位**，同房几乎一样（当时房 1 是
   119~133 分钟、房 2 是 50~64），于是**房号直接决定难度**：2 号房 300 分拿金、
   1 号房 600 分才第 1，而分房是「从 1 号往后填」；
   （这条已由 `npcPersona` 的 `mix32` 修掉，现在各房平均实力只剩抽样噪声；
   但它不该成为「道友能不能上榜」的理由，所以仍记在这里当决策背景。）
3. 22:00 截榜后真人停分、道友的 qi 还在涨到 600，名次会自己下滑；`settle` 又用 23:59
   冻结，于是小札写的名次比当场看到的更差。

道友的 `qi` 现在只剩一个用途：画光环。光环用**两套分母**（真人按真人最高分、道友按道友
最高分），理由见 `lib.js` 里 `realMaxQi / npcMaxQi` 那段注释。

好处：`rooms` 的写操作只剩真人自己的 join / start / finish，冲突概率降到接近零，且**再也不需要为了让 NPC 动起来而写库**。

> 代价：NPC 的清气和现在 mock 里的随机值不一样，会看起来更"规律"。可接受 —— 用户看不出 40 分钟的周期，但能看出「有人在烧香」。

---

## 4. 云函数契约

### `room`

```jsonc
// action: 'join'
req  {}
res  { ok, snapshot, self: { dailyQi, totalQi, minutes, sticks }, report,
       notice?: { qi, gain, minutes, sticks, endAt, date } }
//   幂等：已有 roomId 且房间是今天的 → 直接返回，不换座
//   notice = 「你不在的时候，那炷香已经替你结算了」。只在定时器兜底结算过、
//   而用户没当场收香时出现；带一次就清，前端在小札关掉后弹一句。
//   snapshot 里每席都可能有 away: true（人不在、位置还留着），
//   同时给 realCount（真人所占席位）与 liveCount（真在场，不含暂离）。

// action: 'state'
req  {}
res  { ok, snapshot, serverNow }
//   20–30 秒一次。惰性推进：房间不存在/跨天 → 自动回到 join 流程

// action: 'purge'（运维，只有「没有 OPENID」能调）
req  { before: '2026-11-20', dryRun?: true, limit?: 50 }
res  { ok, before, dryRun, scanned, matched, unsettled, willDelete, deleted, limited }
     | { ok: false, reason: 'forbidden' | 'bad-date' | 'error' }
//   删 before 之前、已经 settled 的房间。dryRun 默认 true（只报数不删）。
//   查询是 where({date: _.lt(before)})，走 date + no 索引前缀，不全表扫；
//   攒够 limit 就停，limited: true 说明还有下一批。
//   unsettled = 没结算、这次不动的房间数（说明定时器漏了，先跑 settleNow）。
//   带 OPENID 调一律 forbidden —— 小程序端能直接 callFunction 打到 room，
//   删除不可逆，不能挂在用户身份上。
```

#### 分房规则（`join` 内部，按优先级）

0. **分享定向**：`join(wantNo)` 带了目标房号（从分享卡片 `?room=N` 来）→ 优先进那间，
   覆盖下面的「幂等留原房」和 `homeNo`（否则点了「来陪我坐」却被送回上次那间，等于没分享）。
   - 房不存在 → 不凭空造房，落到下面正常分配（防止乱改 URL 刷出空房）；
   - 挤占完全复用 `claimSeat`：有空槽坐空槽、没空槽挤掉**最久没来的暂离者**、
     真满 8 个活人才返回 `full` → 顺延到别的间；
   - 换房时 `releaseSeat` 把旧房那张座搬进 `past`（不删，上面可能挂着没结算的香），
     并由 `seatDone` 写 `orphanRoom`，避免同一个人两间房各有一张活座。
   - **焚香中不换房**：这炷还活着（`seatAlive`，含香尽后 15 分钟宽限）时忽略分享意图，
     快照回 `shareKeptSeat: true`，前端提示「香还烧着」。换房会让那炷香从眼前消失。
   - `wantNo` 只认 1~9999 的正整数，野值当没带。
1. 已经在今天的房间里 → 原样返回，不换座。
2. 自己的老位置 `homeNo` 今天还开着、且未满 8 席 → 回原位（1 次读，最常见路径）。
3. 否则从 1 号房往后扫，**第一间未满 8 人的**就坐进去；全都满 8 人才开新房，
   房号 = 当日最大房号 + 1。房间数**不设上限**，上限只取决于数据库。

两个约束：

- 新房用 `_id = ${date}#${no}` 的 `add` 做并发锁：8 个人同时算出同一个房号时，
  只有一个 add 成功，其余读回同一间房 → 正好坐满 8 席，不会各自开一间。
- `claimSeat` 的 `conflict` 是「没抢到写锁」，不是「进不去」：同间重试 3 次再换房。
  早先直接跳过会把房间提前开成 1 人房。

> 代价：不再保证「明天还是那几位道友」。先到的人先坐 1 号房，同一天内不换座。
> 换来的是房间永远按 8 人紧密排列，不会出现一堆 1~2 人的稀疏房间。

#### 座位生命周期（离开判定）

微信没有可靠的「用户离开」事件：锁屏、切后台、被系统杀、断网，`onHide`/`onUnload` 都可能不触发。
唯一可靠的判据只有「**它不再发请求了**」。所以座位是租的，不是占的 —— 但**租约到期不等于赶人**：

| 状态 | 判据（纯函数 `lib.seatAlive`） | 租约 | 到期后 |
|---|---|---|---|
| 在场 · 焚香中 | `state === 'burning'` | `endAt` + **15 分钟** | 变「暂离」 |
| 在场 · 静坐 | `state === 'idle'` | `lastSeenAt` + **10 分钟** | 变「暂离」 |
| **暂离** | `!seatAlive`，但记录还在 `seats` 里 | —— | 位置还给他留着，**只有真人需要槽位时才挤掉** |
| 释放 | 已经搬进 `past` | —— | 只等补结算/审计 |

三条不能改的：

1. **焚香中的租约挂在 `endAt` 上，与心跳无关。** 主路径是「点香 → 锁屏走开」，这期间必然零请求。
   按心跳判会把最听话的用户最先清走 —— 这正是上一版「离开扣分」被拆掉的原因。
2. **走神 ≠ 离开，我们没有走神状态。** 中途回来只提示一句（`noteAbsence`），座位不动。
3. **暂离不画成道友、也不搬走。** 以前租约一到就把人搬进 `past`，`materialize` 立刻拿一个 NPC
   顶上 —— 用户切出去 11 分钟回来，发现自己被换成了陌生人，而他只是忘了回来点一下。
   现在他继续坐在那儿（前端画淡 42%、标签「暂离」），等真有真人要这个槽位。

落地方式（全部零额外请求）：

- **判定是纯函数**：`materialize` 不再按租约过滤，过期的人照样渲染，只是带 `away: true`；
  快照里永远 8 席，`realCount`（真人席位）与 `liveCount`（真在场）分开给。
- **按需挤占**（`claimSeat`，事务内）：选槽位三条优先级 ——
  ① 自己的老位置空着 → 回原位；② 完全空着的槽 → 坐过去，不打扰任何人；
  ③ 8 个槽都占着 → 挤掉**最久没来的暂离者**（按 `lib.seatExpireAt` 排序），
  把他的记录搬进 `past`（那上面可能还挂着一炷没结算的香，不能删）。第 46 组盯着这条。
- **心跳节流**：只有静坐才落 `lastSeenAt`，且 5 分钟才写一次（用点路径只改一个字段）；
  焚香中一次都不写。`start` / `finish` 本身就是请求，顺手续约。
  为什么是 5 不是 3：租约 10 分钟，5 分钟只花掉一半，中间丢一次写还能活；而写量少 40%
  （100 人挂 10 小时 ≈ 1.2 万写，原先 2 万）。第 39 组盯这个数。
- **自己死了自动重坐**：`state` 发现自己不在座（或已过租约）就走 `join`，不让页面出现「8 席里没有我」。
  空位优先，所以大概率回到原房原席（自己的暂离记录会被搬进 `past`，新座 qi 从 `dailyQi` 恢复）。
- **点香时座位被顶掉也能接住**：`start` 先确认「我还坐着」（`seatAlive`）。不在座就
  先 `finish`（把这间房里挂着的那炷结掉、把席位 qi 补到当日累计），再调 `room.join`
  重新入座，然后照常点香。以前这里直接回 `noroom`，用户看到「云深不知处」——
  而他只是点了一炷香。顺序不能反：先入座再结算的话，新座位会停在 `qi: 0`。
  第 37 组跑的就是「被顶掉 → 直接点香」。
- **心跳的下标必须在事务里现取**：`touch` 传进来的 `room` 是几毫秒前的快照，而 `claimSeat`
  会重排 `seats`（挤人、去残座）—— 数组一压缩，后面所有人的下标都往前挪。
  按快照下标写 `seats.2.lastSeenAt` 就落到**别人**那个槽位：别人明明没在线，
  租约被凭空续 10 分钟（一直占着位子），自己反而因为没续上被踢出去。现在事务里重读再定位，
  读完锁住这条记录，别人再改就冲突。第 42 组人为喂一份「旧快照」复现这件事。
- **`past` 会裁剪**（`lib.prunePast`）：一条只增不减的流水迟早会顶到单文档 16MB，
  那天整间房都进不去（每次占座都要整份读出来再写回）。规则：未结算的一律留，
  同一个人只留最新一条（`settle` 只需要「今天在这间房坐过」这一个事实），其余封顶 40 条。
  第 43 组 + `cloud-lib-test` 第 K 组。

**补结算**（`incense` 的 30 分钟定时器 `sweepStale`）：

- **今天：`seats` 里只碰「已经过了租约」的记录**（= 香尽后又熬过 15 分钟宽限）。
  还活着的人一律不碰 —— 抢先结算会让他回来看到「+0 清气」，比不给更糟。
  结算完**留在原地**（`keepDead`：不搬 `past`、也不刷 `lastSeenAt`）——
  搬走就等于把他赶出房间，而我们刚说过不赶人；刷 `lastSeenAt` 会让死席复活 10 分钟，
  那就真的占着槽位了。`past` 里的记录照常结算。
- **顺手留一张到账凭据**（`user.pendingGain`）：人可能几小时后才回来，那时页面上
  已经是「待点燃」，他只会觉得这炷白烧了。凭据由 `room.join` 带出去一次、带完即清，
  前端在小札关掉后弹「刚才那炷已入账 +100 清气」。第 26 组盯着。
- **子时后 6 小时内，连昨天的房间一起扫**（`seats` + `past`）。跨过零点后没人还坐在昨天的房里，
  那些记录只可能是「香燃尽、人没回来」；不补它们就永远是 `burning`，而且再没人会读到那间房。
  昨天不写 `pendingGain`（跨天的香不进榜，说「已入账」会和今天的小札对不上）。
- **跨天燃烧的残留直接作废**（`state: idle`、`lastSettledStartAt = startAt`）。这是历史数据，
  现在 `start` 已经拦住了（见下节）。
- 幂等键仍是 `lastSettledStartAt`，与真人收香撞车也只加一次。

> **为什么早先只扫 `past` 是错的**：`past` 只有「有人来占这个空位」时才会有东西进去。
> 于是「白天手机没电、当天再没人进这间房」的那一炷永远不结算 —— 而最后进房、最晚走的那批人
> 恰恰一定丢。这一条在 `cloud-e2e` 第 34 组。

> **cron 必须是 `0 */30 * * * *`**：跨天分支的条件（`now - 昨日 23:59:59.999 ≤ 6h`）只在
> 00:00–05:59 成立，早先写成 `6-23`，那几趟永远不会触发 —— 代码看着对，线上一次没跑过。
> 第 35 组直接读 `config.json` 断言「时」字段是 `*`。

### `incense`
```jsonc
// action: 'start'
req  { type: 'short' | 'normal' | 'long' }
res  { ok: true, type: { key, name, minutes, qi }, endAt, serverNow }
     | { ok: true, resumed: true, type, startAt, totalSec, endAt, noRank, serverNow }
     | { ok: false, reason: 'cap' | 'noroom' | 'crossday', text }
//   已在烧时幂等返回 resumed：整包回传原炷字段，多设备据此恢复真实进度。
//   不重置 startAt、不按本机这次的选择重判香型/入榜；前端提示「香已在别处点着」。
//   crossday：这一炷烧到 23:59:59.999 之后还是没完 —— 不许点。
//   阈值：短香 23:45、标准香 23:35、长香 23:15 之后
//   座位不在 / 已过租约：内部先 finish 再 room.join 重新入座，然后照常点香
//   （noroom 只剩「重新入座也失败了」这一种情况）

// action: 'finish'
req  {}                       // 客户端不再上报 success —— 成功与否由服务端算
res  { ok, gain, qiGain, capped, minutes, snapshot }
//   服务端判：elapsed = now - startAt；elapsed >= totalSec - 3 → 成功
//   early → gain 0，不报错（可能是网络重放），直接回 idle
//   按顺序在「今天的房 → 昨天 homeNo 那间 → orphanRoom」里找自己的记录，
//   找到几条结算几条（seats 与 past 都认）

// 定时触发（30 分钟，见 config.json 的 sweepStale）／运维手动：{ action: 'sweep' }
//   今天：seats 只碰已过租约的（结算后留在原地 keepDead）+ past 全扫，
//         结算到的每一炷都写 user.pendingGain（等用户回来时由 room.join 带出去）
//   子时后 6 小时内：连昨天的 seats 一起扫（不写 pendingGain）
```

**运维入口的鉴权（很重要）**：`sweep` 与 `settleNow` 都包在 `if (!OPENID)` 里 ——
控制台和定时器没有 OPENID，而小程序端 `wx.cloud.callFunction` 是**带** OPENID 的。
早先把它们写在鉴权之前，等于任何用户都能触发全场补结算、甚至把当天提前冻结
（`room.settled = true` 之后 00:05 的正牌结算整间跳过，用户小札永远停在中途，没有重算入口）。
带 OPENID 调这两个动作一律返回 `{ ok: false, reason: 'forbidden' }`，第 33 组盯着。

**为什么 `finish` 不接受客户端的 `success`：** 现在前端传 `true`，等于"我说我烧完了"。接后端后这个参数必须消失，否则改一行代码就能领 180 清气。

#### 子时规则（一炷香不跨天）

一条香只有 15/25/45 分钟，但「起始、燃尽、点收香」三个时刻任意一个跨过零点，账就会算不清。
早先的实现只在 `finish` 里判 `user.day !== today → stale`，结果：

| 场景 | 旧行为 |
|---|---|
| 23:59 点一炷标准香 | 烧到 00:24，`finish` 一律 stale → **25 分钟白烧，还收到「已燃尽」** |
| 21:25 燃尽、00:02 才回来点收 | 同上，**香是真的烧完了，也白烧** |
| 燃尽后锁屏过夜 | `sweep` 只扫当天，昨天的房永远没人读 → 记录永久 `burning` |

现在的口径是「**归属日看燃尽那一刻**」，两头都堵：

1. **起点**：`endAt > dayEnd(now)` 直接拒（`reason: 'crossday'`，前端 toast 服务端文案）。
   与其让人坐满 25 分钟再告诉他「不算」，不如现在就不让点。
2. **收点**：`settleRecord` 按 `seat.endAt` 定归属日。跨天了就补进**昨天的小札**：
   - `totalQi += gain`（累计不清零，跨天照加）
   - 小札（`report` 或 `pendingReport`）的 `qi / minutes / sticks` 各加一次
   - **今天的 `dailyQi / minutes` 一个都不碰**（所以今天的 150 分钟不会被昨天的香吃掉）
   - 名次不重算：00:05 已经冻结；而且这类跨天的香必然 22 点后点（`noRank`），本来就不进榜
3. **窗口**：只认子时后 6 小时内。再晚就不补了 —— 否则「昨天点一炷放着不烧、今晚来领」也成立。
   过窗口的记录直接标作废，不留 `burning` 尸体。
4. **已冻结的小札要跟着涨**：`u.day` 还是昨天，说明用户没调过 `room.join`（没 rollover），
   而 00:05 已经按当时的数字把 `pendingReport` 冻住了。这时只加 `u.minutes` 的话，
   明早 rollover 认领的是 `pendingReport`，这一炷的 25 分钟 / 1 炷就**静默消失**
   （`totalQi` 涨了、小札没涨，用户看到的和实际不符）。
   所以同日分支也合并一次 `reportPatch` —— 当天没有冻结记录时它返回 `null`，白天的正常路径完全不受影响。
   第 36 组盯着。

另外两类人被 `settle` 单独照顾（都在 `cloud-e2e` 第 32 组）：

- **被顶进 `past` 的人**：以前写 `pendingReport` 只遍历 `room.seats`，这些人第二天没有小札，
  名次会退回 `lastRank`（可能是前天的）。现在按 `seats + past` 去重遍历，`past` 里的人用清气与 8 席比较出名次。
- **00:02 就 rollover 过的人**：`day` 已是今天，再写 `pendingReport` 日期对不上、数值又全是 0，
  只会把 `lastRank` 写坏。现在跳过，改为直接补正 `report.rank` **和 `report.seats`**。
  为什么连人数也要补：rollover 那一刻定时器还没跑，兜底只能拿 `lastRank` 顶同坐人数
  （写成「1 人同坐、第 1 席」），以前结算只改 rank 不改 seats，这个 1 就永远留在小札上。

### `settle`

```jsonc
// 定时触发：每天 00:05（+8）正牌 + 01:05 补漏，处理前一天
// action: 'report'（客户端调用）
req  {}
res  { report: { rank, seats, sticks, minutes, qi, todayQi, totalQi, todayMinutes, yesterdayMinutes } | null }
//   report 只认「昨日」：r.date !== prevDay(now) → null。
//   隔三天回来还把 12-09 的小札当「昨日」弹，等于说「你昨天坐了 25 分钟」。
//   老数据没有 date 字段 → 照旧给（宁可多弹一次，也别让老用户丢小札）。
//   seats = 同坐的**真人**数（不是 8），口径是「当天在这间房里坐过的人」：
//           room.seats ∪ room.past 按 openid 去重后的条数，含后来被顶走的。
//           不能只数 23:59 还占着座的：满 8 人轮换一天后，半夜可能只剩 1 个人在座，
//           小札会写成「1 人同坐」，和用户看到的「屋里 8 个人」自相矛盾。
//           名次只在真人之间排，所以 seats 同时也是名次的分母（rank ≤ seats）；
//           轮换过的房间唯一人数可能 > 8，这是真实的「今天来过几个人」。
//           老数据里 seats 仍可能是 8（当时按 SEAT_COUNT 写的）。
```

**为什么有第二趟（01:05）**：一趟挂掉，当天所有人的 `pendingReport` 就没了，只剩 `rolloverIfNeeded`
的本地兜底（名次可能不对）。第二趟靠 `room.settled` 幂等 —— 已冻结的房间整间跳过，
只会捡第一趟因超时漏掉的那几间，**不会把用户的小札重算成另一个数**。第 40 组盯着这两件事。

定时器失败时的兜底：`room.join` 的 `rolloverIfNeeded` 发现没有 `pendingReport`（定时器挂了 / 昨天没进过房）
→ 就地按 `user` 自己那份当日字段拼一张小札，名次取 `lastRank`，人数取 `lastSeats`
（定时器每次结算都会顺手写一份，后面没有就退回 `lastRank`）。用户永远不会因为定时器没跑而看不到小札。

---

## 5. 时间与跨天

云函数运行在 **UTC**。全部日期运算走同一条口径：

```js
const TZ = 8 * 3600 * 1000
const cnDate = (t = Date.now()) => new Date(t + TZ)
const dayKey = (t = Date.now()) => {
  const d = cnDate(t)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
const secOfDay = (t = Date.now()) => {
  const d = cnDate(t)
  return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()
}
```

- **写库的时间戳一律 `Date.now()`（服务端）**，客户端的 `endAt` 只用于显示倒计时
- 跨天不做定时迁移，只做**惰性重置**：任何请求进来先 `ensureUserToday(user)`
- 22:00 后不计榜：用 `secOfDay() >= 22*3600` 判，且**在 start 时就记下 `noRank`**，避免 21:59 点的香在 22:24 结算时被判成不计榜
- **一炷香不跨天**：`start` 用 `dayEnd()` 拦住烧不完的香；收香晚了按 `endAt` 归到昨天（细则见上面「子时规则」）

---

## 6. 不变量（改代码前先读这四条）

1. **`snapshot.seats` 的顺序永不重排。** 快照顺序 = slot 0..7，真人进出只换槽位内容，不移动、不 splice —— 后端这条不变量不变。
   前端另做**渲染次序**整理：`utils/seats.orderSeats()` 把真人按快照原顺序放到数组末尾、
   道友顶到前面。名单顺序走进 `slotOf(i)`，i=6/7 是近排（屏幕下方、离观看者最近、人最大），
   i=0..2 是远排（靠桌子、人最小）。排次按观看者视角数：近排=第一排，远排=第三排。
   这样只有 1 个真人时他坐在第一排，而不是被丢到靠桌子的第三排。
   它不改 slot、不写库；结果只取决于真人集合，人没变时 uid 序列稳定，四层 diff 不会每轮重建、头像不会闪。
   真人进出那一轮才会重排 —— 那一刻本来就有换人动画。
2. **`qi` 只在 `incense.finish` 里增长，且只有服务端能写。**
3. **`snapshot` 形状不许改。** 字段名、单位（秒）、`halo` 的两位小数字符串、`medal` 的三值，全部照抄现有 `toSnapshot()`。
4. **所有云函数都要幂等。** join 重复进同一间房不换座；start 在 burning 时返回 `resumed: true` + 原炷完整字段（旧文档写 `busy`，早就不准了）；finish 在 idle 时返回 `gain: 0`。

---

## 7. 前端要改的地方（很少）

| 文件 | 改动 |
|---|---|
| `app.js` | `wx.cloud.init({ env, traceUser: true })` |
| `utils/env.js` | 新增，只有 `ENV_ID` 一个常量 |
| `utils/api.js` | 新增。5 个方法映射到云函数，失败降级到 `mock.js` |
| `utils/mock.js` | 保留，改成「离线演练」通道，不再被默认引用 |
| `pages/room/room.js` | 只改 `require` 的路径；`poll` 间隔 6s → 20s（省读次数） |
| `project.config.json` | 加 `"cloudfunctionRoot": "cloudfunctions/"` |

`room.js` 里 `api.finishIncense(true, noRank)` 改成 `api.finishIncense()` —— 两个参数都归服务端。

---

## 8. 实施顺序（每步可验收）

| 步 | 内容 | 验收 |
|---|---|---|
| 0 | 骨架：`cloudfunctions/`、env 配置、`wx.cloud.init`、建集合与索引、权限 | 开发者工具能调通一个 ping 函数 |
| 1 | `room.join` + `room.state` + NPC 确定性生成 | 真机进房间，8 席正常、名字头像稳定；杀进程重进座位不变 |
| 2 | `incense.start` + `incense.finish` | 烧一炷标准香拿 100；把手机时间改早/改晚都不影响结果；直接调 finish 拿不到分 |
| 3 | `settle.report` + 定时器 + 惰性兜底 | 小札出真数据；手动改 `day` 到昨天，下次进入自动结算 |
| 4 | 前端切云 + 降级开关 | 飞行模式进房间不崩，走 mock；恢复网络后自动回云 |
| 5 | 联调：双端同房、跨天、并发占位 | 两端看到同一批人；同时进同一间房不会超 8 人 |

---

## 9. 待确认

1. ~~**云开发环境 ID**~~ → 已定：`utils/env.js` 里是 `pro-d4gdiarzcb79b2ffd`。
   注意「填 ID」和「在 IDE 里给 cloudfunctions 目录选环境」是两件事，见 `docs/DEPLOY.md` 第 1 节
2. ~~**轮询间隔**~~ → 已定：**有真人在烧 12 秒 / 全屋静坐 20 秒**（`utils/env.js`）。
   静坐档不能再拉回 60 秒 —— 那等于「别人进来你一分钟才知道」，真机体感就是页面卡死
3. ~~**保留 mock 降级**~~ → 已定：保留，但**必须让用户知道**。`api.onDegraded` 在切到本地那一刻
   回调一次，页面弹一句「云深不知处，先在本机静室」。以前只有 console 一行 ——
   环境 ID 填错、云函数没上传，用户能连着玩几天都以为自己在线上（数据一次都没落库）。
4. ~~**房间号显示**：硬编码「第 108 间」，是否改成真实房号~~ → 已定：**保持 108**。
   真实序号一冷启动就变成「第 1 间」「第 2 间」，等于把「今天只有 2 个人」写在脸上。
   它是 `lib.DISPLAY_ROOM_NO`，不是 bug，别"顺手修正"成真实房号（`cloud-lib-test` 第 K 组锁住）。

---

## 10. 实现状态（代码已写完，待真机联调）

| 步 | 内容 | 状态 | 验证方式 |
|---|---|---|---|
| 0 | 骨架 / env / wx.cloud.init / 建集合权限 | ✅ 代码就绪，**待你建集合** | `docs/DEPLOY.md` 第 2–3 步 |
| 1 | `room.join` + `room.state` + NPC 确定性生成 | ✅ | `tools/cloud-lib-test.js` + `cloud-e2e` 第 1–4 组 |
| 2 | `incense.start` + `incense.finish` | ✅ | `cloud-e2e` 第 5–10、17–19 组 |
| 3 | `settle.report` + 定时器 + 惰性兜底 | ✅ | `cloud-e2e` 第 11–14、27 组 |
| 4 | 前端切云 + 降级开关 | ✅ | `tools/api-test.js`（6 组） |
| 5 | 房间无限 / 座位租约 / 补结算 | ✅ | `cloud-e2e` 第 15、20–28 组 |
| 6 | 跨子时：不许点 / 晚收补记 / 扫昨天 / 冻结后补记 | ✅ | `cloud-e2e` 第 29–32、36 组 + `cloud-lib-test` 第 J 组 |
| 7 | 死席兜底结算 + 运维入口鉴权 + cron 覆盖子时 | ✅ | `cloud-e2e` 第 33–35 组 |
| 8 | P1：点香时重新入座 / 小札只认昨日 / 心跳 5 分钟 / 01:05 补漏 / 超时配置 | ✅ | `cloud-e2e` 第 37–41 组 |
| 9 | P2：心跳下标现取 / `past` 裁剪 / 删死字段 / topQi / 房号定数 / 归档 / 降级提示 | ✅ | `cloud-e2e` 第 42–45 组 + `cloud-lib-test` 第 K 组 + `api-test` C 组 |
| 10 | 租约到期不赶人（暂离保留 + 按需挤占）/ 离开期间那炷的到账提示 / 冷启动补收香 | ✅ | `cloud-e2e` 第 46 组、第 26 组 + `cloud-lib-test` H 组 + `/tmp/noticetest.js` |
| 10 | 双端同房 / 跨天 / 并发占位 | ⏳ 待真机 | `docs/DEPLOY.md` 第 6 节第 11、16–18 条 |

### 落地时和计划不一样的五处（都是测试逼出来的，不是口味问题）

1. **`snapshot.self` 也要下发。** 前端 `applySnapshot()` 读的是 `snap.self`（判 150 分钟上限），
   而 `utils/api.js` 只把 `snapshot` 往上返。所以 `respond()` 里既放在顶层、也挂进 snapshot 一份。
2. **`rolloverIfNeeded` 必须显式搬运 `pendingReport`。** 它用 `set()` 写用户档，
   而 `set()` 是**整份替换** —— 定时器辛苦写的 pendingReport 会被顺手抹掉，定时器等于白跑。
   e2e 第 14 组就是盯这个的（断言消息里写了原因）。
3. **`incense.start` 会先补结算。** 上一炷烧完了但用户没点「收香」（关了 App / 断网），
   直接开新的一炷会覆盖 `startAt`，那 25 分钟就白烧了。现在 start 先调一次 finish（幂等），
   再重读 user / room，然后才判上限、开新香。
4. **`api.localSnapshot()` 的判断要用 `cloudReady()`，不能用 `mode`。** 这两个条件在
   「`ENV_ID` 填了、但运行时没有 `wx.cloud`」时会分叉：其余接口都老实走本地，
   只有首屏这个函数因为 `mode === 'cloud'` 返回 `null` → 首帧空房间。
   填上环境 ID 之后前端八套测试里 `flowtest` 立刻挂了三个断言，就是这么暴露的。
5. **轮询间隔跟着「这间房有多活」走**：自己或别人在烧 12 秒、全屋静坐 20 秒。
   判断依据不是只看自己 —— 自己静坐时别人进来/点香，恰恰是最该看见的事。
   **静坐不等于不轮询**：早先静坐档是 60 秒，真机上体感就是「房间是死的」。
   道友烧香不算活跃（他们永远有人在烧，算进去这档就恒为真），否则省不下额度。

另外运维入口（`incense{sweep}` / `settle{settleNow}` / `room{purge}`）一律锁在
「没有 OPENID」那一支：控制台和定时器没有 OPENID，而小程序端 `wx.cloud.callFunction`
能直接打到这三个函数。带 OPENID 调一律 `forbidden`。
