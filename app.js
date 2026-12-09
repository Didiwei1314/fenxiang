const env = require('./utils/env')

App({
  globalData: {
    statusBarHeight: 20,
    safeBottom: 0
  },

  onLaunch() {
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
      this.globalData.statusBarHeight = info.statusBarHeight || 20
      const safe = info.safeArea
      this.globalData.safeBottom = safe ? Math.max(0, info.screenHeight - safe.bottom) : 0
    } catch (e) {
      // 兜底：老基础库拿不到就按 iPhone 常规值
      this.globalData.statusBarHeight = 20
      this.globalData.safeBottom = 0
    }

    // 云开发：ENV_ID 没填就完全不 init，走本地模拟，开发者工具不报错
    if (env.ENV_ID && wx.cloud) {
      try {
        wx.cloud.init({ env: env.ENV_ID, traceUser: true })
        this.globalData.cloud = true
      } catch (e) {
        console.error('[cloud.init] 失败，回退本地：', e)
      }
    }

    // 环境声：全局设一次就够了，必须在播放前调。
    // obeyMuteSwitch=false —— 白噪音是「人主动点的」，跟系统静音键走会让人以为坏了。
    // mixWithOther=true —— 不打断用户正在听的歌/播客，我们只是叠一层背景。
    try {
      if (wx.setInnerAudioOption) {
        wx.setInnerAudioOption({ obeyMuteSwitch: false, mixWithOther: true })
      }
    } catch (e) {
      // 老基础库没有这个接口：不影响播放，只是 iOS 上会遵守静音键
    }

    // 调试入口：Console 里 getApp().globalData.api.status() 就能看清走云还是本地。
    // 降级是静默的（页面照样能玩），不主动暴露的话很容易「以为通了」。
    this.globalData.api = require('./utils/api')

    // 云存储自检：Console 里 getApp().globalData.cloudcheck.run() 一次打印
    // 图 + 十条音频各自的 getTempFileURL status、downloadFile errCode 和结论。
    // 只读不写，不产生额外云函数调用，出问题再跑，平时不用管。
    this.globalData.cloudcheck = require('./utils/cloudcheck')
  }
})
