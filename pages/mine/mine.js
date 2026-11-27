/**
 * 我的：个人页。数据是「自己这一席」的清气 + 昨日小札摘要，
 * 都从现有 api 拿（云上/本地 mock 都通），不额外加云函数。
 */
const api = require('../../utils/api')
const naming = require('../../utils/naming')
const { fillSeats } = require('../../utils/seats')

Page({
  data: {
    statusBarHeight: 20,
    avatar: '',
    name: '竹里客',
    // 改花名弹层：draftName 是输入框草稿，submit 成功才写回 name
    renameOpen: false,
    draftName: '',
    renameError: '',
    renaming: false,
    qi: 0,
    totalQi: 0,
    rank: 0,
    sticks: 0,
    seatCount: 0,
    todayMinutes: 0,
    yesterdayMinutes: 0,
    roomNo: 108,
    report: null,
    // 在「我的」页只放一个回竹舍的入口：current=mine 与 key=room 不同，
    // 组件会走 reLaunch 跳回主页（点当前页才只收起不跳）。
    // 以后加页面往这个数组里加即可，组件会按数量自动重算扇形角度和半径。
    navItems: [
      { key: 'room', label: '竹舍', icon: 'home', url: '/pages/room/room' }
    ]
  },

  onLoad() {
    let sys = {}
    try { sys = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync() } catch (e) {}
    this.setData({ statusBarHeight: (sys && sys.statusBarHeight) || 20 })
  },

  onShow() {
    this.loadSelf()
    this.loadReport()
  },

  /** 我这一席：从房间页留下的快照取实时清气，没有就等 loadReport 兜底 */
  loadSelf() {
    // api.localSnapshot() 在云端模式固定返回 null（只服务本地 mock），所以优先读
    // room 页 applySnapshot 存进 globalData 的那份 —— 它带 self.dailyQi/totalQi。
    const app = getApp()
    const snap = (app && app.globalData && app.globalData.roomSnapshot) ||
      (api.localSnapshot ? api.localSnapshot() : null)
    const self = snap && snap.self ? snap.self : null
    const seats = snap && snap.seats ? snap.seats : fillSeats([])
    const me = seats.find(s => s && s.isSelf) || null

    // 当前清气 = 今日清气：云端 self.dailyQi；老 mock 座位只有 qi。
    // 累计清气 = self.totalQi（座位上没有这个字段，别再从 me 上取）。
    const dailyQi = self
      ? Number(self.dailyQi !== undefined ? self.dailyQi : (self.qi || 0))
      : (me ? Number(me.qi || 0) : 0)
    const totalQi = self ? Number(self.totalQi || 0) : 0
    this.setData({
      // 云端 selfSummary 现在带 name；老快照没有就从座位上取，都没有就保留页面现值
      name: (self && self.name) || (me && me.name) || this.data.name,
      qi: Math.max(0, Math.round(dailyQi)),
      totalQi: Math.max(0, Math.round(totalQi)),
      todayMinutes: self ? Math.round(self.minutes || 0) : 0,
      roomNo: snap ? snap.roomId : 108
    })
  },

  /** 昨日小札：云上/本地都从 getReport 拿，失败就留空，不打断页面 */
  loadReport() {
    api.getReport()
      .then(r => {
        if (!r) return
        // report 的 todayQi/totalQi 是现查 users 表的，比页面缓存的快照新，
        // 用它覆盖 loadSelf 的快照值。没有昨日小札时 r 为 null，就用快照那份。
        const patch = {
          report: r,
          rank: Math.round(r.rank || 0),
          sticks: Math.round(r.sticks || 0),
          seatCount: Math.round(r.seats || 0),
          todayMinutes: Math.round(r.todayMinutes || 0),
          yesterdayMinutes: Math.round(r.yesterdayMinutes || r.minutes || 0)
        }
        if (r.todayQi !== undefined) patch.qi = Math.max(0, Math.round(r.todayQi))
        if (r.totalQi !== undefined) patch.totalQi = Math.max(0, Math.round(r.totalQi))
        this.setData(patch)
      })
      .catch(() => {})
  },

  /* ---------------- 改花名 ---------------- */
  openRename() {
    this.setData({
      renameOpen: true,
      // 首屏默认值「竹里客」是占位，不该当成已有花名塞进输入框
      draftName: this.data.name && this.data.name !== '竹里客' ? this.data.name : '',
      renameError: '',
      renaming: false
    })
  },

  closeRename() {
    if (this.data.renaming) return
    this.setData({ renameOpen: false })
  },

  onNameInput(e) {
    this.setData({ draftName: e.detail.value, renameError: '' })
  },

  /** 弹层里的空白点击：只吃掉冒泡，不让遮罩关掉卡片 */
  noop() {},

  submitRename() {
    if (this.data.renaming) return
    // 前端先过一遍，省一次云调用；服务端仍会重校验（见 room.rename）
    const v = naming.validateName(this.data.draftName)
    if (!v.ok) {
      this.setData({ renameError: v.text })
      return
    }
    this.setData({ renaming: true, renameError: '' })
    api.rename(v.name).then(r => {
      if (!r || !r.ok) {
        this.setData({ renaming: false, renameError: (r && r.text) || '没改成，稍后再试' })
        return
      }
      // 立即同步全局快照：房间页下次渲染就用新名字，不用等下一轮 poll
      const app = getApp()
      const snap = app && app.globalData && app.globalData.roomSnapshot
      if (snap) {
        if (snap.self) snap.self.name = r.name
        const mine = (snap.seats || []).find(s => s && s.isSelf)
        if (mine) mine.name = r.name
      }
      this.setData({ name: r.name, renameOpen: false, renaming: false })
      wx.showToast && wx.showToast({ title: '花名已改', icon: 'success' })
    }).catch(() => {
      this.setData({ renaming: false, renameError: '云深不知处，稍后再试' })
    })
  },

  /** 顶部返回胶囊：reLaunch 回主页，页面栈只剩主页一页，系统返回键也不会误退出 */
  backToRoom() {
    wx.reLaunch({ url: '/pages/room/room' })
  }
})
