const api = require('../../utils/api')
const env = require('../../utils/env')
const sound = require('../../utils/sounds')
const { INCENSE_TYPES, RULES, TEXT, IDLE_WORDS, SUBSCRIBE_TMPL_ID } = require('../../utils/config')
const { fillSeats, orderSeats, SLOTS } = require('../../utils/seats')

const app = getApp()

const pad = n => (n < 10 ? '0' + n : '' + n)
const fmt = sec => {
  const s = Math.max(0, Math.ceil(sec))
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`
}

// 席位按「层」渲染，一层只负责一类字段。
// 关键：只有 labels 会每秒更新，而 labels 层里没有任何 <image>，
// 所以「每秒更新文字」永远不会碰到图片，也就不会闪。
const LAYERS = [
  { key: 'mats', fields: [] },                       // 坐垫：位置定了就不动
  { key: 'deco', fields: ['halo'] },                 // 光环：只在清气变化时动
  // isSelf 必须算进来的原因：朱红「我」印就挂在这一层。
  // 少写它，续会/换人时 isSelf 变了而 crowd 不 diff → 印要么不出现、要么留在别人头上。
  { key: 'crowd', fields: ['avatar', 'isNpc', 'isSelf', 'away'] },   // 人物 + 印（道 / 我）：只在换人时动
  { key: 'labels', fields: ['name', 'tag', 'medal', 'isSelf'] }  // 名字/状态/徽章：每秒动
]

/**
 * 三排席位：远 3 · 中 3 · 近 2，近大远小。
 *
 * top = 坐垫底边在屏幕高度的百分比；left = 槽的左边缘（槽宽 33.33%）。
 * 三档尺寸写在 wxss 的 .slot.r0 / .r1 / .r2 里，用 vh 表达（基准屏高 1334 时
 * 头像 112 / 140 / 172rpx）。用 vh 而不是 rpx，是因为背景是 scaleToFill 铺满全屏、
 * 桌面线永远是 60.1% 屏高；人物若用 rpx（只跟屏宽走），换到更高的屏上就会显得更小、
 * 离桌子更远。vh 让人物和背景一起缩放，任何机型上「远排头顶刚在桌面下」都成立。
 *
 * 三条硬约束（推算过程见 /tmp/layout5.js，改数值请重跑）：
 *   ① 远排名字顶不能压到桌面 → top0 >= 桌面下沿 60.1% + 1.26a0 + 名字高
 *   ② 后排的脸不能被前排名字压住 → 排间距 Dk >= 1.26a(k) + 名字高 - 0.84a(k-1)
 *   ③ 近排脚不能贴屏幕底 → top2 <= 96%
 * 代入 a=112/140/172、名字高 28rpx，得 top = 73.1 / 83.0 / 95.4%。
 * 此时远排人顶在 62.7%（桌面下 2.6%、桌腿上 4.9%），三排名字均不压脸。
 */
const ROW_LAYOUT = [
  { lefts: [0, 33.33, 66.67], top: 73.6 },   // 远排 3 人
  { lefts: [0, 33.33, 66.67], top: 82.5 },   // 中排 3 人
  { lefts: [13.33, 53.33],    top: 95.4 }    // 近排 2 人（中心 30% / 70%，两名字条不会贴在一起）
]
const ROW_COUNTS = [3, 3, 2]

/**
 * 第 i 个席位排在哪一排、哪一列。
 *
 * 排次按**观看者视角**数，和屏幕 top 方向一致：
 *   row 2 = 近排（top 95.4%，屏幕下方、离我最近、人最大）= 第一排；
 *   row 1 = 中排 = 第二排；
 *   row 0 = 远排（top 73.6%，靠桌子、人最小）= 第三排。
 * i 是 orderSeats 之后的名单顺序（真人排在数组末尾 = 近排），
 * 所以屋里只有一个真人时他占 i=6/7（近排），不会被丢到靠桌子的第三排。
 */
function slotOf(i) {
  let n = i
  for (let r = 0; r < ROW_COUNTS.length; r++) {
    if (n < ROW_COUNTS[r]) return { row: r, left: ROW_LAYOUT[r].lefts[n], top: ROW_LAYOUT[r].top }
    n -= ROW_COUNTS[r]
  }
  // 理论上永远到不了这里：fillSeats 恒定返回 8 席。
  // 真超了也不能让 left/top 变成 undefined（会让整排叠在左上角），一律塞进近排。
  const l = ROW_LAYOUT[2].lefts
  return { row: 2, left: l[i % l.length], top: ROW_LAYOUT[2].top }
}

Page({
  data: {
    statusBarHeight: 20,

    // 房间
    roomId: 108,
    realCount: 1,
    npcCount: 0,
    myQi: 0,        // 我的清气（= 我这一席的 qi），顶栏常驻
    // 坐席按层拆开（见文件顶部 LAYERS）
    mats: [],      // 坐垫   [{ uidx, left, top }]
    deco: [],      // 光环   [{ uidx, left, top, halo }]
    crowd: [],     // 人物   [{ uidx, left, top, avatar, isNpc, away }]
    labels: [],    // 名字/状态/徽章 [{ uidx, left, top, name, tag, medal, isSelf }]
    occupied: false,   // 有人入座了（= seats 非空）
    entered: false,    // 入场动画开关：首次有数据后置 true，触发人物/名字淡入

    // 香
    types: INCENSE_TYPES,
    typeIndex: RULES.DEFAULT_TYPE_INDEX,
    status: 'idle',            // idle | burning | done
    clock: '25:00',
    timerLabel: '',   // 待点燃不显示状态字：三张卡片已经写明 15/25/45 分，重复反被卡片顶边压住
    btnText: TEXT.idleBtn,
    stickH: RULES.STICK_FULL_HEIGHT,

    // 其他
    // 环境声：soundOn 只表示「正在响」，不表示「选中了哪条」——
    // 暂停之后胶囊仍显示上次那条的名字，再点一下是续播，不是重选。
    soundOn: false,
    soundKey: '',
    soundName: '',
    soundPanel: false,
    tracks: [],
    // 燃尽提醒音开关：有人是在安静场合点香的，不能强制响
    chimeOn: true,
    // 悬浮扇形导航：暂时只有「我的」一个入口；加页面往数组里加即可
    navItems: [
      { key: 'mine', label: '我的', icon: 'user', url: '/pages/mine/mine' }
    ],
    // 顶栏右侧要给微信胶囊让位（右上角那个「··· ⊙」是系统的，盖不掉）。
    // 单位 px：默认 34rpx，量到胶囊就按胶囊左边界推。
    headerPadRight: 17,

    toastShow: false,
    toastText: '',
    showReport: false,
    report: null,
    idleWord: '',
    emptyHint: TEXT.empty,
    reportTitle: TEXT.reportTitle,
    reportFooter: TEXT.reportFooter,
    reportFooterDone: TEXT.reportFooterDone
  },

  /* ================= 生命周期 ================= */
  onLoad(options) {
    // 分享链接带进来的目标房号（内部序号）。普通冷启动是 undefined → undefined，
    // api.joinRoom 里会归一成 0，走原来的幂等/分配逻辑，行为不变。
    // 用 Number 兜一道：链接是用户可改的，非数字不能让它进到云函数里参与房号拼接。
    const n = Number(options && options.room)
    this._wantNo = Number.isInteger(n) && n > 0 ? n : 0

    this.setData({
      statusBarHeight: app.globalData.statusBarHeight || 20,
      headerPadRight: this.measureHeaderPad()
    })

    // 环境声：只读存档，不自动播（iOS 无用户手势的 play() 会被吞掉，
    // 白白建一个实例还让人以为「点了没声」）。
    const s0 = sound.init()
    this.setData({
      soundOn: s0.on,
      soundKey: s0.key,
      soundName: s0.name,
      // 底部 popup 的十个选项：从音轨表生成，增删音轨只改 utils/sounds.js。
      // 这行不能省 —— tracks 留空的话 wx:for 不渲染，popup 里一个声音都看不到。
      tracks: sound.TRACKS.map(t => ({ key: t.key, name: t.name }))
    })
    this._soundOff = sound.onState(st => {
      this.setData({ soundOn: st.on, soundKey: st.key, soundName: st.name })
      // 同一个错误只提示一次：onError 之后还可能跟一条 onPause。
      // 用**结构化错误码** st.code 去重，不要从 errMsg 里正则抓数字 ——
      // errMsg 常带完整 URL（云环境 ID 里就有 7072、1256112717 这类数字），
      // 抓出来的「错误码」是假的，会把真实原因盖掉。
      const errKey = st.error ? (st.code ? String(st.code) : String(st.error).slice(0, 24)) : ''
      if (errKey && errKey !== this._soundErr) {
        this._soundErr = errKey
        this.toast('这段声音没加载出来（' + errKey + '），换一个试试')
      }
      if (!errKey) this._soundErr = ''
    })

    try {
      const saved = wx.getStorageSync('zhshe_chime_on')
      if (saved === false) this.setData({ chimeOn: false })
    } catch (e) {}

    this._endAt = 0          // 自己这炷香的权威结束时间点（0 = 没在烧）
    this._total = 0
    this._chimeTimer = 0     // 兼容旧字段：提示音已改为收香时统一播，不再靠定时器
    this._chimeStartAt = 0   // 当前炷香的 startAt（上报/去重）
    this._chimeEndAt = 0     // 当前炷香的 endAt
    this._chimePlayedEndAt = 0  // 已播过提示音的那炷，按 endAt 去重（重进页面也能覆盖）
    this._presenceTimer = 0  // 前台心跳：让后端知道燃尽时该发推送还是本地提示音
    this._absenceNoted = false  // 这一炷香里有没有提过「风有点大」，一提只提一次
    this._notice = null      // 「刚才那炷已入账」：小札关掉之后再弹
    this._triedSettleKey = 0 // 本页已尝试补收的 startAt，防轮询重复触发
    this._ghost = {}         // 补位道友缓存
    this._room = null        // 唯一房间数据：{ roomId, seats: [...] }

    // 云不可用时 api 会整会话回退到本地假房间（页面照样 8 席、照样能烧香）。
    // 不提示的话，用户会以为自己在线上，其实一个真人都没遇见、数据一次都没落库。
    if (api.onDegraded) api.onDegraded(() => this.toast('云深不知处，先在本机静室'))

    // 先用本地快照画一帧，避免首屏空房间。
    // 注意：它和 joinRoom 读的是同一个房间状态（mock 里只有一份），
    // 所以下面 joinRoom 回来时不会有「换一批人」的跳变。
    const local = api.localSnapshot ? api.localSnapshot() : null
    if (local) this.applySnapshot(local)
    else this.resetToIdle()

    // 再拉真实房间（模拟后端）。同步异常也走 catch，避免静默失败
    Promise.resolve()
      .then(() => api.joinRoom(this._wantNo))
      .then(snap => {
        this.applySnapshot(snap)
        // 从分享链接进来，但这炷香还烧着 → 服务端守住了原座，明说一句，
        // 不然用户会以为链接坏了（明明点了「来陪我坐」却没换房）。
        if (snap.shareKeptSeat) this.toast('香还烧着，先把这炷坐完')
        // 离开期间那炷香已经被服务端结算了 → 等小札关掉再告诉他（见 flushNotice）
        if (snap.notice) this._notice = snap.notice
        // 入场动画先走完，再弹小札：两个一起上来会显得「一进来就乱七八糟」
        clearTimeout(this._reportTimer)
        this._reportTimer = setTimeout(() => this.checkReport(), 1400)
      })
      .catch(err => {
        console.error('[joinRoom] 失败：', err)
        this.toast('进房失败：' + ((err && err.message) || err))
        // 拉不到就退回纯本地状态，至少房间是通的
        const local2 = api.localSnapshot ? api.localSnapshot() : null
        if (local2) this.applySnapshot(local2)
        else this.resetToIdle()
      })
  },

  /**
   * 微信右上角「转发给朋友」。
   *
   * path 里带的是内部房号 joinNo，不是界面上那个固定展示号 108 —— 后者人人都是
   * 108，带上等于没带。朋友点开后 onLoad 读出它，云函数 join 会优先进这间房：
   * 有人暂离就顶掉他的位子，真坐满 8 个活人才顺延到别的间。
   *
   * 标题/图片都不含真人花名或清气：转发出去的东西会被群外人看到，
   * 带上别人的名字既不合适也违背「坐席上不露个人数据」的设计。
   */
  onShareAppMessage() {
    const no = Number((this._room && this._room.joinNo) || 0)
    return {
      title: '竹舍有张竹席，来陪我坐一炷香',
      path: '/pages/room/room' + (no > 0 ? '?room=' + no : ''),
      imageUrl: 'cloud://pro-d4gdiarzcb79b2ffd.7072-pro-d4gdiarzcb79b2ffd-1256112717/images/香炉.png'
    }
  },

  onShow() {
    const hideAt = this._hideAt
    this._hideAt = 0
    this.startPresence()

    // 回前台先判「这炷香守到燃尽没有」，而不是「离开了多久」。
    //
    // 以前是 gap > 5 秒就 handleDistract()，但这和产品要人做的事正好相反：
    // 点了焚香中那行「可锁屏走开」，锁屏 25 分钟回来，gap 是 1500 秒 ——
    // 第一次靠「风过无痕」免罚，第二次起每炷香直接作废、清气归零。
    // 越是听话的用户，被扣得越狠。5 秒对 15/25/45 分钟的香也完全不成立。
    //
    // 现在的口径：香燃尽 = 专注到底，先结算；没燃尽 = 人还没走远，继续烧。
    // 走神的判定挪去做「中途回来」的温和提醒，见 noteAbsence()。
    if (this.data.status === 'burning' && this._endAt) {
      const now = Date.now()
      if (now >= this._endAt) {
        this.finishIncense(true)
      } else if (hideAt && now - hideAt > RULES.ABSENCE_NOTICE_SECONDS * 1000) {
        this.noteAbsence()
      }
    }

    // 常亮必须在这里重开一次：切后台/锁屏后系统会把标记释放掉，
    // 详见 armKeepScreenOn 的注释。
    this.armKeepScreenOn()

    this.startTicker()   // 心跳常驻：自己 + 所有道友的倒计时都靠它
    this.startPoll()
  },

  onHide() {
    this._hideAt = Date.now()
    // 离开前台就放开常亮。系统本来也会释放，这里显式写一次是为了让状态确定：
    // 用户从「我的」页回到房间时，onShow 会按真实状态重新决定开还是关。
    wx.setKeepScreenOn({ keepScreenOn: false })
    this.stopPresence()
    // 后台播不了声音，定时提示音一并撤掉；回前台不补播（后端会走订阅消息）
    clearTimeout(this._chimeTimer)
    this._chimeTimer = 0
    this.stopPoll()
    this.stopTicker()
    // 切后台/锁屏就停。不做「回前台自动续播」：人在会议室里切出去再回来，
    // 突然响起来比没声音更糟。想锁屏听需要换成后台音频（见 docs/RULES.md 8.2）。
    sound.pause()
  },

  onUnload() {
    clearTimeout(this._reportTimer)
    clearTimeout(this._toastTimer)
    clearTimeout(this._chimeTimer)
    this.stopPresence()
    this.stopPoll()
    this.stopTicker()
    wx.setKeepScreenOn({ keepScreenOn: false })
    if (this._soundOff) { this._soundOff(); this._soundOff = null }
    sound.pause()
  },

  /* ================= 数据层 ================= */
  /**
   * 快照 -> 内部房间数据（this._room）。
   *
   * 三条硬规矩，缺一条画面就会抖：
   *  1) 永远输出 SLOTS 席（fillSeats 兜底），不会因为后端少给几条就少几个人。
   *  2) 同一个人（uid 相同）的头像/名字一律沿用旧的。
   *     头像变了 <image src> 就会变 -> 重新下载 -> 白一下，这就是「闪」。
   *  3) 倒计时用绝对时间点 endAt 记录（不是每次重算的剩余秒数），
   *     这样心跳和轮询算出来是同一个数，不会互相打架。
   */
  applySnapshot(snap) {
    if (!snap || !Array.isArray(snap.seats) || !snap.seats.length) return

    // 「我的」页要读自己的实时清气，但它拿不到 room 页的 this._room，
    // 而 api.localSnapshot() 在云端模式下固定返回 null（只服务本地 mock）。
    // 所以把原始快照挂到全局：里面 self.dailyQi/totalQi 是权威值，
    // 房间页每次 join/轮询都会刷新这里，「我的」页 onShow 直接读即可。
    if (app && app.globalData) app.globalData.roomSnapshot = snap

    const now = Date.now()
    const prevSeats = (this._room && this._room.seats) || []
    const prevByUid = {}
    prevSeats.forEach(s => { if (s && s.uid) prevByUid[s.uid] = s })

    // 复制一份，别改到 fillSeats 的补位缓存。
    // orderSeats 只调渲染次序（真人坐近排，道友顶到远排/中排），
    // 不改云端 slot；排序结果只取决于真人集合，人没变时序列稳定不闪。
    const seats = orderSeats(fillSeats(snap.seats, this._ghost))
      .map(s => Object.assign({}, s))

    seats.forEach(s => {
      const p = prevByUid[s.uid]
      if (p) {
        // 同一个人：沿用旧头像 / 旧名字，保证 <image src> 不变
        if (p.avatar) s.avatar = p.avatar
        if (p.name) s.name = p.name
      }

      if (s.isSelf) return   // 自己的 endAt 下面统一按本地权威时间写

      if (s.state === 'burning') {
        const guess = s.endAt || (s.remainSec > 0 ? now + s.remainSec * 1000 : 0)
        // 后端两次给的剩余秒数会有几十毫秒抖动；差得不多就沿用之前的结束点，
        // 否则标签会「49、48、49」地跳。
        s.endAt = (p && p.endAt && Math.abs(p.endAt - guess) < 4000) ? p.endAt : guess
      } else {
        s.endAt = 0
      }
    })

    const self = seats.find(s => s.isSelf)
    let selfEndAtForSettle = 0
    if (self) {
      const status = this.data.status
      // 后端这一席的权威结束点。realSeat 保证：state=burning 时 endAt > now。
      const cloudEndAt = Number(self.endAt) || 0
      selfEndAtForSettle = cloudEndAt
      const cloudBurning = self.state === 'burning' && cloudEndAt > now
      // status=done = 本地刚收香（finish 请求还在飞），这时的 burning 是收香前的旧值，
      // 不能让它把「已燃尽」又点回去。走神清零早已取消（见 noteAbsence），
      // 原来「怕轮询晚一拍把香点回去」的前提已经不存在。
      const justFinished = status === 'done'

      // 后端在烧、本地没在烧 → 认后端。
      // 关键：不能再限定「只在第一次快照认后端」—— onLoad 会用本地快照先画一帧，
      // 那时 _room 已经建好；之后 joinRoom / 轮询拿到的 burning 若被丢掉，
      // 用户就会看到「后端点着香、页面写静坐」。
      if (cloudBurning && !(this._endAt > now) && !justFinished) {
        this.resumeIncense(self)
      }

      // 写回渲染层：本地在烧认本地（刚点的乐观值，不能被后端的旧 idle 快照灭掉），
      // 本地没在烧就认后端。原来这里无条件写 this._endAt，后端的 burning 全被丢了。
      const authoritative = (this._endAt > now) ? this._endAt
        : (cloudBurning && !justFinished ? cloudEndAt : 0)
      self.endAt = authoritative
      self.state = authoritative > now ? 'burning' : (self.state === 'fell' ? 'fell' : 'idle')
    }

    // 香在离开期间烧完了但没人收（进程被杀 / 没电 / 后台收到推送）→ 补收一次。
    //
    // 原来判 cloudEndAt > 0，但云端 realSeat() 把「烧完还没结算」的席
    // 渲染成 endAt: 0，条件永远不成立 —— 用户收到推送回来清气还是 0。
    // 现在优先用云端显式给的 needSettle（startAt，同时当幂等键）；
    // mock 通道没有这个字段，保留自己的 endAt 兜底。
    //
    // 放在 self 分支外：被挤掉的人快照里可能没有自己的席，但云端仍会带
    // needSettle（记录搬进了 past），这时也得结算。
    // 只在首屏做、并按 startAt 去重：轮询反复补收会重复弹「已燃尽」。
    const fallbackKey = (selfEndAtForSettle > 0 && selfEndAtForSettle <= now) ? selfEndAtForSettle : 0
    const settleKey = Number(snap.needSettle) > 0 ? Number(snap.needSettle) : fallbackKey
    if (!this._room && this.data.status !== 'burning' && settleKey > 0 && this._triedSettleKey !== settleKey) {
      this._triedSettleKey = settleKey
      this._pendingFinish = true
    }

    // joinNo 是内部房号，专门给 onShareAppMessage 拼 path；界面仍显示展示号 roomId。
    this._room = {
      roomId: snap.roomId || this.data.roomId,
      joinNo: Number(snap.joinNo) || 0,
      seats
    }
    this._self = snap.self || this._self

    this.ensureTicker()
    this.render()

    // 首次有数据后触发入场：垫子先渲染一帧，再淡入人物/名字。只触发一次。
    if (!this._entered) {
      this._entered = true
      setTimeout(() => this.setData({ entered: true }), 60)
    }

    if (!this._seatsLogged) {
      this._seatsLogged = true
      console.log('[坐席] 渲染', seats.length, '席；样例：', seats[0].name, seats[0].avatar,
        '| 自己 = 第', self ? seats.indexOf(self) + 1 : '?', '席')
    }
    if (seats.length !== SLOTS) console.error('[坐席] 席位数量异常：', seats.length)

    // 收香放在渲染之后：finishIncense 会改 status，提前改会被上面的快照覆盖
    if (this._pendingFinish) {
      this._pendingFinish = false
      this.finishIncense()
    }
  },

  /**
   * 渲染：整个页面唯一一处把数据写进 data 的地方（心跳和轮询都走这里）。
   *
   * 席位分四层写，每层只 diff 自己那几个字段：
   *   ① 只有 labels 会每秒变，而 labels 层没有图片 → 文字更新绝不会触发图片重载
   *   ② 每层都是独立数组，改 A 层不会重建 B 层的节点
   *   ③ 逐字段 diff，同值跳过，不整组替换
   */
  render() {
    const room = this._room
    const live = (room && room.seats) || []
    const now = Date.now()
    const patch = {}

    // 顶部倒计时与香杆：只跟自己的 _endAt 走
    if (this._endAt) {
      const remain = Math.max(0, (this._endAt - now) / 1000)
      const clock = fmt(remain)
      if (this.data.clock !== clock) patch.clock = clock
      const stickH = Math.round(RULES.STICK_FULL_HEIGHT * (this._total ? remain / this._total : 0))
      if (this.data.stickH !== stickH) patch.stickH = stickH
    }
    if (room && room.roomId && this.data.roomId !== room.roomId) patch.roomId = room.roomId

    const n = live.length
    if (!n) {
      if (this.data.occupied) {
        patch.occupied = false
        patch.mats = []
        patch.deco = []
        patch.crowd = []
        patch.labels = []
      }
      if (Object.keys(patch).length) this.setData(patch)
      return
    }

    // 位置只由下标决定（第 i 席 = orderSeats 后的第 i 条），不依赖后端字段。
    // 后端少给 row/col、或模块缓存还是旧的，都不会让 8 个人叠在一起。
    const mats = []
    const deco = []
    const crowd = []
    const labels = []
    live.forEach((s, i) => {
      // uidx = 下标 + uid：万一后端给了重复 uid，也不会因为 wx:key 撞车少渲染几个人
      const uidx = (s.uid || 's') + '#' + i
      // 位置只由下标决定（第 i 席 = 名单第 i 条），不依赖后端字段
      const { row, left, top } = slotOf(i)

      mats.push({ uidx, row, left, top })
      deco.push({ uidx, row, left, top, halo: s.halo })
      crowd.push({ uidx, row, left, top, avatar: s.avatar, isNpc: s.isNpc, isSelf: s.isSelf, away: !!s.away })
      labels.push({
        uidx, row, left, top,
        name: s.name,
        tag: this.tagOf(s, now),
        medal: s.medal,
        isSelf: s.isSelf
      })
    })

    this.diffList('mats', mats, patch)
    this.diffList('deco', deco, patch)
    this.diffList('crowd', crowd, patch)
    this.diffList('labels', labels, patch)

    if (!this.data.occupied) patch.occupied = true

    const realCount = live.filter(s => !s.isNpc).length
    if (this.data.realCount !== realCount) patch.realCount = realCount
    if (this.data.npcCount !== n - realCount) patch.npcCount = n - realCount

    // 我的清气：优先认服务端权威的 self.dailyQi（users 表），
    // 席位 qi 只作兜底 —— 换房/补收时香在旧房结算，当前房那一席的 qi
    // 还是 0，只有 users.dailyQi 是对的（「我的」页读的就是它）。
    // 每炷香才变一次，不参与每秒刷新，所以放在这里而不是 tick 里。
    const me = live.find(s => s.isSelf)
    const authoritativeQi = this._self && this._self.dailyQi !== undefined
      ? Number(this._self.dailyQi) : null
    const myQi = Math.round(authoritativeQi !== null && isFinite(authoritativeQi)
      ? authoritativeQi
      : (me ? Number(me.qi) || 0 : 0))
    if (this.data.myQi !== myQi) patch.myQi = myQi

    if (Object.keys(patch).length) this.setData(patch)

    // 香烧完了：收尾（放在渲染之后，避免 setData 里改 status 又被下面覆盖）
    if (this._endAt && this._endAt <= now) this.finishIncense(true)
  },

  /** 一层一层 diff：数量或某人的 uidx 变了就整层写，否则只写变化的字段 */
  diffList(key, list, patch) {
    const fields = (LAYERS.find(l => l.key === key) || {}).fields || []
    const prev = this.data[key] || []
    if (prev.length !== list.length) { patch[key] = list; return }
    list.forEach((r, i) => {
      const p = prev[i]
      if (!p || p.uidx !== r.uidx) { patch[key + '[' + i + ']'] = r; return }
      fields.forEach(f => {
        if (p[f] !== r[f]) patch[key + '[' + i + '].' + f] = r[f]
      })
    })
  },

  /** 单个席位的状态文案：自己看 _endAt，别人看各自的 endAt。
   *  只给「时长 / 状态词」，前面的「焚香中」由模板用「·」接在名字后面，
   *  这样一行放得下（三排布局下名字必须是单行）。 */
  tagOf(s, now) {
    // 租约过期、但位置还给留着的：只标一句「暂离」，不换成道友、也不赶人
    if (s.state === 'away') return '暂离'
    if (s.isSelf) {
      if (this._endAt) return fmt((this._endAt - now) / 1000)
      return '静坐'
    }
    if (s.state === 'fell') return '走神中'
    if (s.state === 'burning') {
      const left = s.endAt ? (s.endAt - now) / 1000 : 0
      // 已经到点但还没轮到下一次轮询刷新：先显示静坐，不要卡一个「00:00」
      return left > 0 ? fmt(left) : '静坐'
    }
    return '静坐'
  },

  /** 头像加载失败（文件缺失/名字不对）时的兜底，避免席位上空一块 */
  onAvatarError(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {}
    const i = Number(ds.index)
    console.warn('[头像] 加载失败：', e && e.detail, '席位', i)

    const crowd = this.data.crowd
    if (!(i >= 0) || !crowd || !crowd[i]) return
    // 回退到一定存在的默认头像；已经是默认就不再重试，防止死循环
    if (crowd[i].avatar === '青年书生') return
    this.setData({ ['crowd[' + i + '].avatar']: '青年书生' })
    if (this._room && this._room.seats[i]) this._room.seats[i].avatar = '青年书生'
  },

  /* ================= 轮询 ================= */
  /**
   * 轮询间隔跟着「这间房有多活」走，而不是只看自己：
   *   自己在焚香 / 屋里有别人在烧 → 12 秒（有实时内容可看）
   *   全屋静坐                    → 20 秒（只等「有人进门」这一件事）
   *
   * 原来只看 `this.data.status`：自己没点香就固定 60 秒。可自己静坐时，
   * 别人进来、别人点香正是最该看见的事 —— 等一分钟，用户体感就是
   * 「这房间是死的，我坐着看不见任何人动」。
   *
   * 成本仍然可控：8 人同屋全在烧 ≈ 每分钟 40 次读，比旧的全屋 20 秒
   * （24 次）只高一点；真正贵的是「每个 tick 都写库」，而写只发生在静坐心跳
   * （5 分钟一次，见 room/index.js 的 HEARTBEAT_MS）。
   */
  _pollMs() {
    const seats = (this._room && this._room.seats) || []
    // 只算真人：道友永远有人在烧（相位错开），把它算进来这档就恒为真，
    // 等于退回「不管有没有人都 12 秒读一次库」—— 而道友烧香并不产生新信息。
    const someoneBurning = seats.some(s => !s.isNpc && !s.away && s.state === 'burning')
    return (this.data.status === 'burning' || someoneBurning)
      ? env.POLL_MS
      : (env.POLL_MS_IDLE || 20000)
  },

  /**
   * 起轮询。
   *
   * 两种进入时机，处理不一样：
   *   - 首次进页面（this._room 还没有）→ 等一轮。onLoad 里的 joinRoom 正在拉，
   *     这里再插一次就是同一份数据读两遍。
   *   - 从后台/别的页面回来（this._room 有数据）→ **立刻拉一次**。
   *     旧实现是回来也先等 60 秒，于是切出去十分钟再回来，
   *     看到的是十分钟前的房间，还要再干等一分钟才刷新。
   */
  startPoll() {
    this.stopPoll()
    // 代次：每次 startPoll 加一，旧的异步链回来发现代次不对就安静退出。
    // 没有它的话，连续两次 onShow 会留下两条轮询链（两个 timer 抢同一个
    // this._poll，其中一个永远 clear 不到），读次数直接翻倍。
    const gen = (this._pollGen = (this._pollGen || 0) + 1)
    const alive = () => !!this._poll && this._pollGen === gen

    // 非 0 即「轮询启用中」；真正的 timer id 在每轮结束时覆盖它。
    // 用 -1 当哨兵，是因为「立即跑一次」那一刻还没有 timer 可存。
    this._poll = -1

    const tick = () => {
      if (!alive()) return             // 已经 stopPoll / 被新一代顶掉
      this._lastPollAt = Date.now()
      Promise.resolve()
        .then(() => api.poll())
        .then(snap => { if (snap) this.applySnapshot(snap) })
        .catch(err => console.error('[poll] 失败：', err))
        .then(() => {
          if (!alive()) return
          this._poll = setTimeout(tick, this._pollMs())
        })
    }

    // 一秒内刚拉过就不再拉：onShow 偶尔会连着触发两次（切前后台、
    // 从分享页返回），每次都是一样的数据，没必要读两遍库。
    const justPolled = this._lastPollAt && Date.now() - this._lastPollAt < 1000
    if (this._room && !justPolled) tick()
    else this._poll = setTimeout(tick, this._pollMs())
  },

  stopPoll() {
    this._pollGen = (this._pollGen || 0) + 1   // 让在飞的旧链作废
    if (this._poll) {
      clearTimeout(this._poll)   // 传 -1 / 已触发的 id 都是安全的
      this._poll = null
    }
  },

  /* ================= 计时 ================= */
  /**
   * 心跳：500ms 一次，只做一件事 —— 让 render() 重新算一遍时间文案。
   * 自己没有单独的定时器，别人也不靠 poll 刷新，
   * 所以「大屏和自己的坐席差几秒」「别人倒计时一跳一跳」都不会再出现。
   */
  startTicker() {
    this.stopTicker()
    this._tick = setInterval(() => this.render(), 500)
    this._lastTickAt = Date.now()
  },

  /** 心跳自愈：任何时刻发现心跳没在跑就拉起来（防止某个异常把它清掉后计时停摆） */
  ensureTicker() {
    if (!this._tick) this.startTicker()
  },

  stopTicker() {
    if (this._tick) {
      clearInterval(this._tick)
      this._tick = null
    }
  },

  /* ================= 交互 ================= */
  onPickType(e) {
    if (this.data.status !== 'idle') return
    const i = Number(e.currentTarget.dataset.i)
    const t = INCENSE_TYPES[i]
    if (!t) return
    this._total = t.minutes * 60
    this.setData({
      typeIndex: i,
      clock: fmt(t.minutes * 60),
      timerLabel: ''
    })
  },

  onMainTap() {
    // 焚香中这块不是按钮（WXSS 里 .main-btn.burning 已 pointer-events: none），
    // 这里只是兜底：老基础库或误触时不要重复点香，也不必再弹一句废话。
    if (this.data.status === 'burning') return
    if (this.data.status === 'done') {
      this.resetToIdle()
      return
    }
    this.beginIncense()
  },

  beginIncense() {
    if (this._starting) return    // 防连点：一次点香只发一次请求
    const self = this._self
    if (self && self.minutes >= RULES.DAILY_MINUTES_CAP) {
      this.toast(TEXT.capReached)
      return
    }

    const t = INCENSE_TYPES[this.data.typeIndex]
    const hour = new Date().getHours()
    const noRank = hour >= RULES.NO_RANK_HOUR
    // 「不入榜」延后到确认真开了新香再提示：若命中别处已点燃的 resumed，
    // 本机这次选择的香型/时段都不作数，先弹这句再说那句会自相矛盾。

    // 音频上下文也要在这次用户手势的同步栈里 unlock —— 燃尽提示音是定时触发、
    // 没有手势，iOS 上没 unlock 过的 AudioContext 出不了声（合成占位音也一样）。
    if (sound.unlockChime) sound.unlockChime()
    // 真提示音再下一个：进页面时若网络抖动下载失败，这次手势给一次重试机会
    // （香要烧十几分钟，足够下完；燃尽时只做同步 play）
    if (sound.warmChime) sound.warmChime()

    // 一次性订阅授权必须发生在点击的同步调用栈里 —— 不能先 await 后端再弹窗，
    // 那样微信会判成「非用户触发」直接拒掉。授权结果异步回来，不挡点香。
    this._subscribed = false
    // 先清空：授权回调可能抢在 start 结果之前回来，别拿上一炷的 startAt 去上报
    this._remindStartAt = 0
    this._remindMarked = 0
    // 授权回调和 start 回调谁先回来不确定，两边都试，用 startAt 防重复上报
    const tryMarkRemind = () => {
      if (!this._subscribed || !this._remindStartAt) return
      if (this._remindMarked === this._remindStartAt) return
      this._remindMarked = this._remindStartAt
      if (api.markRemind) api.markRemind(this._remindStartAt)
    }
    if (app.globalData.cloud && typeof wx.requestSubscribeMessage === 'function') {
      try {
        wx.requestSubscribeMessage({
          tmplIds: [SUBSCRIBE_TMPL_ID],
          success: res => {
            if (res && res[SUBSCRIBE_TMPL_ID] === 'accept') {
              this._subscribed = true
              tryMarkRemind()
            }
          },
          fail: () => {}
        })
      } catch (e) {}
    }

    this._starting = true
    Promise.resolve()
      .then(() => api.startIncense(t.key))
      .then(res => {
        this._starting = false
        if (!res || !res.ok) {
          this.toast((res && res.text) || TEXT.offline)
          return
        }
        // 别处已经点着了（本机轮询还没回来而已）。后端把那炷的权威字段整包回传，
        // 用它恢复真实进度；不能按本机这次的选择重开一炷，否则香型、时长、香杆、
        // 是否入榜都会跟云端那炷对不上，用户还以为自己刚点了一炷新的。
        if (res.resumed) {
          this._noRank = !!res.noRank
          this.resumeIncense({
            endAt: Number(res.endAt),
            totalSec: Number(res.totalSec) || 0
          })
          // 渲染层自己这一席也立刻切成 burning，不等下一轮轮询
          if (this._room) {
            const s = this._room.seats.find(x => x.isSelf)
            if (s) { s.endAt = this._endAt; s.state = 'burning' }
          }
          this.render()
          this.toast(TEXT.resumedElsewhere)
          return
        }
        // 新炷的订阅提醒：后端用 startAt 去重，本地定时器到点播提示音
        this._remindMarked = 0
        this._remindStartAt = Number(res.startAt) || Date.now()
        tryMarkRemind()
        this.scheduleChime(this._remindStartAt, res.endAt)

        this._total = t.minutes * 60
        // 用后端给的权威结束时间点，页面自己算的都可能差几十毫秒
        this._endAt = res.endAt || (Date.now() + this._total * 1000)
        this._noRank = noRank
        this._absenceNoted = false
        if (noRank) this.toast(TEXT.nightNoRank)

        this.setData({
          status: 'burning',
          btnText: TEXT.waitBtn,
          timerLabel: '焚香中',
          clock: fmt(this._total),
          stickH: RULES.STICK_FULL_HEIGHT
        })
        // 自己的席位立刻切成焚香中（不等下一次轮询）
        if (this._room) {
          const s = this._room.seats.find(x => x.isSelf)
          if (s) { s.endAt = this._endAt; s.state = 'burning' }
        }
        this.ensureTicker()
        this.render()
        this.armKeepScreenOn()
      })
      .catch(err => {
        this._starting = false
        console.error('[startIncense] 失败：', err)
        this.toast(TEXT.offline)
      })
  },

  /** 记下当前炷香的提醒标识。
   *  提示音**不再用 setTimeout 排**：render() 每 500ms 检测燃尽后会收香，
   *  finishIncense 里的 clearTimeout 会把还没到点的定时器清掉 —— 前台守着
   *  反而不响。现在统一在收香口播一次，这里只留标识供去重/上报。 */
  scheduleChime(startAt, endAt) {
    this._chimeStartAt = startAt || 0
    this._chimeEndAt = Number(endAt) || 0
  },

  /** 前台心跳：后端靠它决定燃尽时发推送还是留给本地提示音。
   *  只在 onShow 报一次不够 —— 25 分钟的香燃尽时那条记录早过期了。 */
  startPresence() {
    clearInterval(this._presenceTimer)
    if (api.reportPresence) api.reportPresence(true)
    this._presenceTimer = setInterval(() => {
      if (api.reportPresence) api.reportPresence(true)
    }, 30000)
  },

  stopPresence() {
    clearInterval(this._presenceTimer)
    this._presenceTimer = 0
    if (api.reportPresence) api.reportPresence(false)
  },

  /** 底部 popup 里的提醒音开关 */
  toggleChime() {
    const on = !this.data.chimeOn
    this.setData({ chimeOn: on })
    try { wx.setStorageSync('zhshe_chime_on', on) } catch (e) {}
  },

  /**
   * 屏幕常亮：只在「自己这炷还烧着、且还没到点」时开，其余一律关。
   *
   * 为什么每次 onShow 都要重调：`setKeepScreenOn` 的生效范围只有「当前小程序前台」，
   * 官方原话是「仅在当前小程序生效，离开小程序后设置失效」。切后台、锁屏、
   * 甚至跳去别的页面，系统都会把这个标记释放掉，回前台**不会自动恢复**。
   * 只在点香那一下开一次，就会出现「点了香、切出去看条消息再回来，屏幕又开始息屏了」
   * —— 用户看到的就是「常亮时灵时不灵」。
   *
   * 为什么不在不烧香时也开着：这是全产品唯一一处系统级副作用（README 里写死的
   * 硬边界），人在房间里闲聊也常亮，等于替用户决定白耗电、还可能烧屏。
   */
  armKeepScreenOn() {
    const on = this.data.status === 'burning' && this._endAt > Date.now()
    try {
      wx.setKeepScreenOn({ keepScreenOn: on })
    } catch (e) {
      // 基础库 < 1.4.0 没有这个接口：不影响焚香，只是会照常息屏
    }
  },

  /** 从快照恢复一炷还在烧的香（熄屏 / 杀进程回来后仍然在烧） */
  resumeIncense(seat) {
    const now = Date.now()
    this._endAt = seat.endAt
    this._total = seat.totalSec > 0 ? seat.totalSec : Math.max(1, Math.round((seat.endAt - now) / 1000))
    this._absenceNoted = false
    this.setData({
      status: 'burning',
      btnText: TEXT.waitBtn,
      timerLabel: '焚香中',
      stickH: Math.round(RULES.STICK_FULL_HEIGHT * Math.min(1, (seat.endAt - now) / 1000 / this._total))
    })
    this.armKeepScreenOn()
    this.ensureTicker()
  },

  finishIncense() {
    // 注意：不停止心跳 —— 别人还在焚香，坐席倒计时需要继续走
    const endAt = this._endAt
    this._endAt = 0
    clearTimeout(this._chimeTimer)
    this._chimeTimer = 0
    // 燃尽提示音：所有收香路径（本地 tick 到点 / 轮询 / 回前台补收）都汇聚到
    // 这里播一次，按 endAt 去重 —— 这就是「结束没声音」的根治点。
    // 只有页面还活着才会走到这，切后台那条由订阅消息负责，不会两头都响。
    if (endAt && this.data.chimeOn && this._chimePlayedEndAt !== endAt) {
      this._chimePlayedEndAt = endAt
      // 文字反馈由下面的结算 toast 出，这里只管声音，避免两个 toast 打架
      sound.playChime()
    }
    if (this._room) {
      const s = this._room.seats.find(x => x.isSelf)
      if (s) { s.endAt = 0; s.state = 'idle' }
    }

    // 先落状态再套快照，避免快照里的「还在烧」把它又拉回 burning
    this.setData({
      status: 'done',
      clock: '00:00',
      stickH: 0,
      btnText: TEXT.doneBtn,
      timerLabel: '已燃尽'
    })
    this.armKeepScreenOn()   // status 已是 done → 关常亮，别再替用户耗电
    this.render()

    const noRank = !!this._noRank
    Promise.resolve()
      .then(() => api.finishIncense(true, noRank))
      .then(res => {
        // 云端结算失败（事务冲突 / 服务端异常）必须让用户看见。
        // 原来只在 catch 里打 console.error，界面照样显示「已燃尽」，
        // 用户以为入账了，实际清气还是 0 —— 排查时完全摸不着头脑。
        if (res && res.ok === false) {
          this.toast((res && res.text) || '这炷香没能入账，稍后再试')
          return
        }
        // qiGain 是「进榜的清气」，云端和本地都返回；22 点后为 0。
        // 用 gain 会说谎：小札里的累计涨了，头顶那个数却没动。
        const g = res && (typeof res.qiGain === 'number' ? res.qiGain : res.gain)
        if (g) {
          this.toast(`${TEXT.done}　+${g} 清气`)
          wx.vibrateShort({ type: 'light' })
        } else if (res && res.gain) {
          this.toast(`${TEXT.done}　${TEXT.nightNoRank}`)   // 入了累计，但不进榜
          wx.vibrateShort({ type: 'light' })
        } else {
          this.toast(TEXT.done)
        }
        if (res && res.snapshot) this.applySnapshot(res.snapshot)
      })
      .catch(err => {
        console.error('[finishIncense] 失败：', err)
        this.toast('这炷香没能入账，稍后再试')
      })
  },

  resetToIdle() {
    const t = INCENSE_TYPES[this.data.typeIndex] || INCENSE_TYPES[0]
    this._endAt = 0
    this._total = t.minutes * 60
    if (this._room) {
      const s = this._room.seats.find(x => x.isSelf)
      if (s) { s.endAt = 0; s.state = 'idle' }
    }
    this.setData({
      status: 'idle',
      clock: fmt(t.minutes * 60),
      timerLabel: '',
      btnText: TEXT.idleBtn,
      stickH: RULES.STICK_FULL_HEIGHT
    })
    this.render()
  },

  /* ================= 离开与回来 ================= */
  /**
   * 半路回来、香还亮着：轻轻提一句，不动账。
   *
   * 这里刻意不做「走神清零」。香是按 endAt 结算的，人不在也不会多拿清气，
   * 灭香唯一的后果就是让一个本来能成的人白烧一炷 —— 而「点下开始后可以走开」
   * 正是这个产品要卖的东西。一炷香只提一次，别变成唠叨。
   */
  noteAbsence() {
    if (this._absenceNoted) return
    this._absenceNoted = true
    this.toast(TEXT.fallFirst)   // 「风有点大，香还亮着」
  },

  /* ================= 小札 ================= */
  /**
   * 自我对比：只说好话。
   *   今日 > 昨日 → 「比昨日多坐 X 分钟」
   *   今日坐过但没超过 → 「昨日坐了 Y 分钟」（绝不写「少坐了多少」）
   *   今日还没坐 → 空串（当日首次进小札必然是这种情况，别让人一进门先看见一个 0）
   *
   * 为什么不做「人际排名」：房间里的金银铜是按当日清气排的，那是「和别人比」；
   * 这一句是唯一「和自己比」的地方 —— 不用第一也能有成就感，且不制造焦虑。
   */
  buildCompare(r) {
    if (!r) return ''
    const t = Number(r.todayMinutes) || 0
    const y = Number(r.yesterdayMinutes) || 0
    if (t <= 0) return ''
    if (t > y) return `比昨日多坐 ${t - y} 分钟`
    return `昨日坐了 ${y} 分钟`
  },

  checkReport() {
    const shown = wx.getStorageSync('zhshe_report_date')
    const today = new Date().toDateString()
    if (shown === today) { this.flushNotice(); return }

    Promise.resolve()
      .then(() => api.getReport())
      .then(r => {
        if (!r) { this.flushNotice(); return }   // 第一日新用户不弹
        wx.setStorageSync('zhshe_report_date', today)
        this.setData({
          showReport: true,
          report: Object.assign({}, r, { compare: this.buildCompare(r) }),
          idleWord: IDLE_WORDS[Math.floor(Math.random() * IDLE_WORDS.length)]
        })
      })
      .catch(err => {
        console.error('[getReport] 失败：', err)
        this.flushNotice()
      })
  },

  /**
   * 「你不在的时候，那炷香已经替你结算了」。
   *
   * 只在服务端留下 pendingGain 时才有（定时器兜底结算的那一炷）——
   * 服务端带一次就清，所以不会反复弹。小札开着的时候先不说话：
   * 两句话叠在一起，用户只会看清后一句。
   */
  flushNotice() {
    const n = this._notice
    if (!n) return
    this._notice = null
    const qi = Number(n.qi) || 0
    this.toast(qi > 0 ? `刚才那炷已入账　+${qi} 清气` : '刚才那炷香已经入账')
  },

  onReplayReport() {
    Promise.resolve().then(() => api.getReport()).then(r => {
      // 长按重看时才可能有「今日已坐」的数字：当日首次弹出时今天必然是 0
      this.setData({
        showReport: true,
        report: r ? Object.assign({}, r, { compare: this.buildCompare(r) }) : r,
        idleWord: IDLE_WORDS[Math.floor(Math.random() * IDLE_WORDS.length)]
      })
    })
  },

  closeReport() {
    this.setData({ showReport: false })
    this.flushNotice()
  },

  noop() {},

  /* ================= 杂项 ================= */
  /**
   * 顶栏右侧要让开微信胶囊。
   *
   * 胶囊（右上角「··· ⊙」）是系统画的，z-index 再高也盖不住、也点不到它下面，
   * 所以只能把自家内容推到它左边。胶囊宽度固定在 87px 左右、离右边 7px，
   * 但不同机型/不同微信版本仍会差几像素，所以取实测值而不是写死。
   *
   * 返回 px。拿不到就退回 34rpx（设计稿里的常规边距）。
   */
  measureHeaderPad() {
    let win = null
    try {
      win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
    } catch (e) {}
    const w = (win && win.windowWidth) || 375
    const fallback = Math.round(34 / 750 * w)
    let rect = null
    try {
      rect = wx.getMenuButtonBoundingClientRect && wx.getMenuButtonBoundingClientRect()
    } catch (e) {}
    // 开发者工具早期版本、部分安卓机会返回全 0，这种值不能用（会顶到屏幕左边）
    if (!rect || !rect.width || rect.left <= 0 || rect.left >= w) return fallback
    return Math.max(fallback, Math.round(w - rect.left + 8))
  },

  /** 点胶囊主体：播 / 停 */
  toggleSound() {
    // 音频已经打进代码包（audio/），播放不依赖云存储 —— 这里**不能**再拿
    // app.globalData.cloud 当门禁：没 init 云也能出声，拦下来反而是「点了没反应」。
    // 真要没声，sounds 会走 onError 上报，提示语由 toast 统一给。
    try {
      sound.toggle()
    } catch (e) {
      this.toast(e && e.code === 'NO_AUDIO_API' ? '这个环境不支持音频' : '声音没能播出来')
    }
  },

  /** 点胶囊右侧的细箭头：展开 / 收起曲目（catchtap，不会顺带触发 toggleSound） */
  toggleSoundPanel() {
    this.setData({ soundPanel: !this.data.soundPanel })
  },

  closeSoundPanel() {
    this.setData({ soundPanel: false })
  },

  /** popup 里选一条：换轨并立刻播；点已在响的那条 = 暂停（方便对比听）。
       选完收起弹层——popup 的惯例是「选了就走」，不像旧下拉那样停在那让人连点。 */
  pickTrack(e) {
    const i = Number(e.currentTarget.dataset.i)
    const t = sound.TRACKS[i]
    if (!t) return
    // 同上：包内音频不看 cloud 开关
    this.setData({ soundPanel: false })
    if (t.key === this.data.soundKey && this.data.soundOn) {
      sound.pause()
      return
    }
    try {
      sound.play(t.key)
    } catch (err) {
      this.toast(err && err.code === 'NO_AUDIO_API' ? '这个环境不支持音频' : '声音没能播出来')
    }
  },

  // 长按面板标题 = 重置本地数据（原先是长按顶栏那个小圆钮，
  // 挪进来是因为顶栏那块地方现在是「播放/暂停」，一个按钮不该有两种隐藏语义）
  onLongPressSound() {
    this.setData({ soundPanel: false })
    sound.stop()
    api.reset()
    wx.removeStorageSync('zhshe_report_date')
    this.toast('本地数据已重置')
    this._room = null
    this._ghost = {}
    this._entered = false
    this._seatsLogged = false
    // 只重放入场动画：坐垫留着，人物和名字重新淡入一遍
    this.setData({ entered: false })
    this.stopPoll()
    Promise.resolve().then(() => api.joinRoom()).then(snap => {
      this.applySnapshot(snap)
      this.resetToIdle()
      this.startPoll()
    })
  },

  toast(text) {
    clearTimeout(this._toastTimer)
    this.setData({ toastShow: true, toastText: text })
    this._toastTimer = setTimeout(() => {
      this.setData({ toastShow: false })
    }, 2200)
  }
})
