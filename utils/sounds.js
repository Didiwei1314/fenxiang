/**
 * 环境声（白噪音）：四条循环音轨
 * ------------------------------------------------------------------
 * 为什么单独一个模块而不是写在 room.js 里：
 *   1) 音频实例是「页面级单例」，但状态要跨 onHide/onShow 活着；
 *      写在页面里，每次重建页面都要重新建实例、重新下载。
 *   2) 这段逻辑要能脱离 wx 单测（tools/sound-test.js 用假 wx 跑状态机），
 *      所以所有 wx.* 调用都收在这一个文件里。
 *
 * 【最终方案】本地文件播放 —— 全平台一套，不再按平台打补丁：
 *   ① **先把云端 mp3 下载到本地临时文件**，InnerAudioContext 播本地路径。
 *      fileID 直连在 iOS 真机会报 `operateAudio:fail audioInstance is not set`(-1)，
 *      开发者工具和安卓却正常 —— 微信 iOS 客户端不认 fileID 当音频 src。
 *      本地文件路径（wxfile://...）没有协议/编码/签名问题，各端一致。
 *   ② **进页面就预下载默认音轨**（init 里调 warmFile），用户点的时候文件已就位，
 *      点击只做同步的 set src + play() —— iOS 只认同步调用栈里的 play()。
 *   ③ **双实例交替**：换轨时新实例同步 play()、旧实例 pause()，从不 stop()。
 *      同一实例 stop→play 会触发 iOS -11850「操作已停止」，交替后不再产生。
 *   ④ **下载失败兜底**：fileID 直连作为最后一条路（模拟器可用），
 *      onError 时在各条路之间切换，一套代码，哪条通走哪条。
 *
 * 地址前缀与 utils/asset.wxs 的 BASE 同源（都是这个云环境根）。
 * 换环境时两处都要改 —— tools/sound-test.js 有一条断言专门守着它们不会走散。
 */

// 云存储根（环境 ID 换了这个也要换；images/ 在 asset.wxs 里）
const ROOT = 'cloud://pro-d4gdiarzcb79b2ffd.7072-pro-d4gdiarzcb79b2ffd-1256112717/'
const DIR = 'audios/'
// 燃尽提示音：优先用真 mp3（audios/chime.mp3），和循环音轨同一套本地方案 ——
// wx.cloud.downloadFile 预下载到本地临时文件，再用 InnerAudioContext 播本地路径。
// fileID 直连在真机会静默报 -1（audioInstance is not set），绝不走那条路。
// 文件还没传 / 下载失败时自动退回 WebAudio 合成的「叮咚」，不会两头都哑。
const CHIME_FILE = DIR + 'chime.mp3'
const CHIME_USE_FILE = true

/**
 * 音轨表（增删只改这里，页面和 popup 都跟着走）。
 *
 * file 是 **mp3**（英文名）：mp3 全平台原生支持、体积小（24 秒 ~190KB）。
 *
 * name 最多两个字：它要挤在顶栏那个小胶囊里，太长会撑破；
 * 底部 popup 复用同一个 name，所以别写更长的显示名。
 * vol 是按「听起来一样响」定的，不是按文件峰值。
 */
const TRACKS = [
  { key: 'rain', name: '下雨', file: 'rain.mp3', vol: 1 },
  { key: 'bird', name: '鸟鸣', file: 'bird.mp3', vol: 1 },
  { key: 'stream', name: '溪流', file: 'stream.mp3', vol: 1 },
  { key: 'wind', name: '寒风', file: 'howling-wind.mp3', vol: 1 },
  { key: 'droplets', name: '水滴', file: 'droplets.mp3', vol: 1 },
  { key: 'underwater', name: '水下', file: 'underwater.mp3', vol: 1 },
  { key: 'wind-chimes', name: '风铃', file: 'wind-chimes.mp3', vol: 1 },
  { key: 'clock', name: '钟表', file: 'clock.mp3', vol: 1 },
  { key: 'bubbles', name: '气泡', file: 'bubbles.mp3', vol: 1 },
  { key: 'singing-bowl', name: '颂钵', file: 'singing-bowl.mp3', vol: 1 }
]

const STORE_KEY = 'zhshe_sound_track'
const DEFAULT_KEY = 'rain'

/** 最多两个实例，交替使用；active 是当前在播的那个下标（-1 = 还没建） */
const slots = []
let active = -1
let curKey = DEFAULT_KEY
let curSrc = ''
let playing = false
let lastError = ''
let lastCode = ''
let listeners = []
let errTimer = null
let chimeLocal = ''        // 提示音的本地临时路径（下载成功后填）

/**
 * 每条音轨的本地临时文件路径（下载成功后填）。
 * 这是首选播放地址。key -> wxfile://... 或 http://tmp/...
 */
const localPath = {}
/** 正在下载的 key 集合，避免重复下载 */
const downloading = {}
/**
 * 每条音轨的降级地址偏好。默认走本地文件；下载失败且本地也播不了时，
 * onError 会切到 'file'（fileID 直连，模拟器可用）或 'https'。
 */
const prefer = {}
/** getTempFileURL 换来的 https 备用地址 */
const urlCache = {}

function byKey(key) {
  for (let i = 0; i < TRACKS.length; i++) {
    if (TRACKS[i].key === key) return TRACKS[i]
  }
  return null
}

/** 默认（英文）fileID。测试也用它校验目录与前缀 */
function urlOf(key) {
  const t = byKey(key)
  return ROOT + DIR + (t ? t.file : '')
}

/**
 * 把一条音轨从云存储下载到本地临时文件。
 *
 * 这是解决 iOS `audioInstance is not set` 的根本手段：播本地文件路径时，
 * 微信 iOS 客户端不需要解析 cloud 协议，不会走那条有问题的 audioInstance 路径。
 * 下载是异步的，但发生在**用户点击之前**（init / onShow 预热），
 * 所以点击时文件已在本地，可以同步 play()。
 */
function warmFile(key) {
  const t = byKey(key)
  if (!t || localPath[key] || downloading[key]) return
  if (!wx || !wx.cloud || typeof wx.cloud.downloadFile !== 'function') return

  downloading[key] = true
  const fileID = urlOf(key)
  try {
    wx.cloud.downloadFile({
      fileID,
      success: res => {
        if (res && res.tempFilePath) localPath[key] = res.tempFilePath
        delete downloading[key]
      },
      fail: err => {
        console.warn('[sound] 下载本地音频失败：', fileID, err)
        delete downloading[key]
      }
    })
  } catch (e) {
    console.warn('[sound] downloadFile 抛错：', e)
    delete downloading[key]
  }
}

/**
 * cloud fileID → 临时 https 地址（下载失败时的备用路）。
 * 必须在用户手势**之前**换好，点击时只做同步取值 + 同步 play()。
 */
function warmUrl() {
  if (!wx || !wx.cloud || typeof wx.cloud.getTempFileURL !== 'function') return
  const pending = []
  TRACKS.forEach(t => {
    if (!urlCache[t.key]) pending.push({ cacheKey: t.key, file: t.file })
  })
  if (!pending.length) return
  try {
    wx.cloud.getTempFileURL({
      fileList: pending.map(p => ROOT + DIR + p.file),
      success: res => {
        const list = (res && res.fileList) || []
        list.forEach((item, i) => {
          if (item && item.tempFileURL) urlCache[pending[i].cacheKey] = item.tempFileURL
        })
      },
      fail: err => console.warn('[sound] 换临时地址失败，退回 fileID：', err)
    })
  } catch (e) {
    console.warn('[sound] 换临时地址失败，退回 fileID：', e)
  }
}

/**
 * 播放地址：本地临时文件优先（全平台稳），下载失败时按 prefer 切到 https / fileID。
 * 一条路失败了就换另一条，代码里没有平台分支。
 */
function resolveUrl(key) {
  if (prefer[key] === 'file') return urlOf(key)
  if (prefer[key] === 'https') return urlCache[key] || urlOf(key)
  return localPath[key] || urlCache[key] || urlOf(key)
}

/** 记住上次听的那条，下次进来胶囊直接显示它（但不自动播） */
function remember(key) {
  try { wx.setStorageSync(STORE_KEY, key) } catch (e) {}
}

function savedKey() {
  try {
    const k = wx.getStorageSync(STORE_KEY)
    return byKey(k) ? k : DEFAULT_KEY
  } catch (e) {
    return DEFAULT_KEY
  }
}

function snapshot() {
  const t = byKey(curKey) || TRACKS[0]
  return { on: playing, key: t.key, name: t.name, error: lastError, code: lastCode }
}

function emit() {
  const s = snapshot()
  listeners.slice().forEach(fn => {
    try { fn(s) } catch (e) { console.error('[sound] 订阅者报错：', e) }
  })
}

/** 惰性创建第 i 个实例：第一次真的要播才建，且只建到 2 个 */
function ensureSlot(i) {
  if (slots[i]) return slots[i]
  if (!wx || typeof wx.createInnerAudioContext !== 'function') {
    const e = new Error('NO_AUDIO_API')
    e.code = 'NO_AUDIO_API'
    throw e
  }
  // 全平台统一原生：不传 useWebAudioImplement，工具/鸿蒙/iOS 同一条路径
  const c = wx.createInnerAudioContext()
  c.loop = true
  // 白噪音是用户主动点的，跟着系统静音键走会让人以为「点了没反应」
  try { c.obeyMuteSwitch = false } catch (e) {}

  // 旧实例已经让位，它的回调不该再改全局状态
  c.onPlay(() => {
    if (i !== active) return
    if (errTimer) { clearTimeout(errTimer); errTimer = null }
    playing = true
    lastError = ''
    lastCode = ''
    emit()
  })

  c.onPause(() => {
    if (i !== active) return
    playing = false
    emit()
  })

  c.onStop(() => {})

  // loop 偶尔不生效（切后台回来、系统回收音频焦点）→ 兜底重播一次
  c.onEnded(() => {
    if (i !== active || !playing) return
    try { c.play() } catch (e) {}
  })

  c.onError(err => {
    if (i !== active) return
    const code = err && err.errCode
    const msg = (err && (err.errMsg || err.errCode)) || 'PLAY_FAIL'
    // 完整的 code / msg / src 都打出来：toast 只给用户看 code，
    // 真正的排查信息在这行里（尤其 msg 会说明是 decode / network / invalid src）。
    console.error('[sound] onError code=', code, 'msg=', msg, 'src=', curSrc)

    // -11850 在原生实现里可能是竞态误报：静默等 onPlay，
    // 1.5 秒还没起来才按失败处理（不弹提示，只更新状态）。
    if (code === -11850 || String(msg).indexOf('-11850') >= 0) {
      if (errTimer) clearTimeout(errTimer)
      errTimer = setTimeout(() => {
        errTimer = null
        if (!playing) {
          lastError = msg
          lastCode = String(code || '')
          playing = false
          emit()
        }
      }, 1500)
      return
    }

    playing = false
    lastError = msg
    lastCode = String(code || '')

    // 换另一条路重试：本地失败 → https → fileID；fileID 失败 → 回到本地/https。
    // 不同端支持不同，但代码只有一套。
    const usedLocal = String(curSrc).indexOf('cloud://') !== 0 && String(curSrc).indexOf('https://') !== 0
    const usedHttps = String(curSrc).indexOf('https://') === 0
    if (usedLocal) {
      prefer[curKey] = 'https'
      delete localPath[curKey]      // 本地文件坏了，重新下载
      warmFile(curKey)
      warmUrl()
    } else if (usedHttps) {
      prefer[curKey] = 'file'
      delete urlCache[curKey]
      warmUrl()
    } else {
      // fileID 直连失败（iOS 上这条本来就不能用）→ 回本地并重新预热
      prefer[curKey] = ''
      warmFile(curKey)
      warmUrl()
    }
    emit()
  })

  slots[i] = c
  return c
}

/* ================= 对外接口 ================= */

/**
 * 读一次存档 + 预热。页面 onLoad / onShow 调。
 *
 * 全部音轨预下载（各 ~190KB）：用户点任意一条、包括第一次切轨，
 * 本地文件都已就位，能同步 play()。若只下当前那条，切轨时新轨还在下载，
 * 就会退回 https/fileID —— fileID 直连在 iOS 上正是 `audioInstance is not set` 的根源。
 */
function init() {
  curKey = savedKey()
  TRACKS.forEach(t => warmFile(t.key))   // 全部预下载，切轨不用等
  warmUrl()                              // https 备用地址也换好
  warmChime()                            // 提示音也提前下好，燃尽时不用现下
  return snapshot()
}

/** 播放指定音轨（不传 = 继续上次那条） */
function play(key) {
  const t = byKey(key) || byKey(curKey) || byKey(DEFAULT_KEY)
  // 点播时若本地还没就位，触发下载 + 先用 https/fileID 顶上，下次点击就是本地文件
  warmFile(t.key)
  const src = resolveUrl(t.key)
  const prev = active
  const next = prev === 0 ? 1 : 0

  // 同一条、同一地址：直接续播，不换实例、不重设 src（重设会顿一下）
  if (prev >= 0 && curSrc === src) {
    const c = slots[prev]
    c.volume = t.vol
    playing = true
    lastError = ''
    lastCode = ''
    if (errTimer) { clearTimeout(errTimer); errTimer = null }
    emit()
    c.play()
    return snapshot()
  }

  // 换轨：先让新实例同步 play()，再把旧实例 pause()。
  // 关键是 **pause 不是 stop**：同一实例 stop→play 会触发 iOS -11850，
  // 两个实例交替后每个实例的生命周期里都没有这个接续。
  const c = ensureSlot(next)
  c.src = src
  c.volume = t.vol
  active = next
  curSrc = src
  curKey = t.key
  remember(t.key)

  playing = true
  lastError = ''
  lastCode = ''
  if (errTimer) { clearTimeout(errTimer); errTimer = null }
  emit()
  c.play()

  if (prev >= 0 && slots[prev] && slots[prev] !== c) {
    try { slots[prev].pause() } catch (e) {}
  }
  return snapshot()
}

function pause() {
  const c = slots[active]
  if (c) {
    try { c.pause() } catch (e) {}
  }
  playing = false
  emit()
  return snapshot()
}

function toggle() {
  if (playing) return pause()
  return play(curKey)
}

/** 页面卸载 / 长时间离开：只暂停，不销毁 —— 回来点一下是秒响 */
function stop() {
  slots.forEach(c => {
    if (c) { try { c.pause() } catch (e) {} }
  })
  playing = false
  emit()
}

/** 真正的销毁（热重载、换环境排查用） */
function destroy() {
  slots.forEach(c => {
    if (c) { try { c.destroy() } catch (e) {} }
  })
  slots.length = 0
  active = -1
  curSrc = ''
  playing = false
}

/** 订阅状态变化，返回取消函数 */
function onState(fn) {
  if (typeof fn !== 'function') return function () {}
  listeners.push(fn)
  return function () {
    listeners = listeners.filter(f => f !== fn)
  }
}

/**
 * 燃尽提示音。跟循环白噪音完全分开的一个短实例：
 * 白噪音是「背景」，提示音是「事件」，共用实例会互相 pause 掉。
 * 真声走「下载到本地 + InnerAudioContext」，fileID 直连在真机会静默 -1。
 * 下载不到时退回 WebAudio 合成的「叮咚」，再不行振动兜底 —— 三条路都不会静默。
 * 诊断：控制台打 require('/utils/sounds').chimeStatus() 看 local 是否已下载。
 */
/** 兜底提示音：WebAudio 合成一段双音「叮咚」，不依赖任何文件。
 *  iOS 需要在用户手势里 unlock AudioContext；燃尽提示走不到手势，但上下文
 *  在点香时 unlock 过就保持可用 —— beginIncense 里会调 unlockChime()。 */
let chimeCtx = null

function unlockChime() {
  if (typeof wx === 'undefined' || typeof wx.createWebAudioContext !== 'function') return false
  try {
    if (!chimeCtx) chimeCtx = wx.createWebAudioContext()
    if (chimeCtx.state === 'suspended' && typeof chimeCtx.resume === 'function') chimeCtx.resume()
    return true
  } catch (e) {
    chimeCtx = null
    return false
  }
}

function synthChime() {
  const ctx = chimeCtx
  if (!ctx || typeof ctx.createOscillator !== 'function') return false
  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume()
    const now = ctx.currentTime || 0
    // 两声：高音先响、低音稍后，各自带一个渐弱包络，像轻轻一声「叮咚」
    ;[[880, 0, 0.32], [659, 0.16, 0.42]].forEach(([hz, at, dur]) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = hz
      const peak = 0.16
      if (gain.gain.setValueAtTime) {
        gain.gain.setValueAtTime(0.0001, now + at)
        gain.gain.exponentialRampToValueAtTime(peak, now + at + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, now + at + dur)
      } else {
        gain.gain.value = peak
      }
      osc.connect(gain)
      if (ctx.destination) gain.connect(ctx.destination)
      osc.start(now + at)
      if (typeof osc.stop === 'function') osc.stop(now + at + dur + 0.02)
    })
    return true
  } catch (e) {
    return false
  }
}

/** 提示音预下载：进页面就下好，燃尽时只做同步 play()。
 *  和白噪音同一个 wx.cloud.downloadFile，拿到的 tempFilePath 各端一致。
 *  失败后不锁死 —— 每次点香都会再调一次，给网络抖动留重试机会。 */
let chimeDownloading = false
function warmChime() {
  if (chimeLocal || chimeDownloading) return
  if (typeof wx === 'undefined' || !wx.cloud || typeof wx.cloud.downloadFile !== 'function') {
    console.warn('[chime] 无 wx.cloud.downloadFile，无法下载真提示音')
    return
  }
  const fileID = ROOT + CHIME_FILE
  chimeDownloading = true
  try {
    wx.cloud.downloadFile({
      fileID,
      success: res => {
        chimeDownloading = false
        if (res && res.tempFilePath) {
          chimeLocal = res.tempFilePath
          console.log('[chime] 真提示音已下载到本地：', chimeLocal)
        } else {
          console.warn('[chime] 下载返回但没有 tempFilePath', res)
        }
      },
      fail: err => {
        chimeDownloading = false
        console.warn('[chime] 下载失败：', fileID, err)
      }
    })
  } catch (e) {
    chimeDownloading = false
    console.warn('[chime] 下载抛错：', e)
  }
}

function playChimeFile() {
  // 没本地文件就别用 fileID 硬连（真机 -1）；交给合成音兜底
  if (!chimeLocal) {
    console.warn('[chime] 本地文件未就绪，跳过真声（会在点香时重试下载）')
    return false
  }
  if (typeof wx === 'undefined' || typeof wx.createInnerAudioContext !== 'function') return false
  try {
    const c = wx.createInnerAudioContext()
    c.src = chimeLocal
    c.volume = 1
    c.onError(err => {
      console.warn('[chime] 真声播放失败，实例错误：', err)
      try { c.destroy() } catch (e) {}
    })
    c.onEnded(() => {
      console.log('[chime] 真声播放结束')
      try { c.destroy() } catch (e) {}
    })
    c.play()
    console.log('[chime] 播真 mp3：', chimeLocal)
    return true
  } catch (e) {
    console.warn('[chime] 真声播放抛错：', e)
    return false
  }
}

function playChime() {
  // 传了真文件就走文件（本地优先的思路见文件头），否则走合成占位音
  if (CHIME_USE_FILE && playChimeFile()) return true
  console.log('[chime] 走 WebAudio 合成「叮咚」兜底')
  if (synthChime()) return true
  // 两条路都不通：振动兜底，至少手上有个反馈
  console.warn('[chime] 合成也不支持，只能振动')
  try {
    if (typeof wx !== 'undefined' && wx.vibrateShort) wx.vibrateShort({ type: 'medium' })
  } catch (e) {}
  return false
}

/** 控制台诊断：getApp() 拿不到模块时用 —— 在房间页 require('/utils/sounds').chimeStatus() */
function chimeStatus() {
  return {
    useFile: CHIME_USE_FILE,
    fileID: ROOT + CHIME_FILE,
    local: chimeLocal || '',
    downloading: !!chimeDownloading,
    webAudioReady: !!(chimeCtx && typeof chimeCtx.createOscillator === 'function')
  }
}

module.exports = {
  TRACKS,
  ROOT,
  DIR,
  DEFAULT_KEY,
  init,
  play,
  pause,
  toggle,
  stop,
  destroy,
  onState,
  urlOf,
  resolveUrl,
  warmFile,
  warmChime,
  unlockChime,
  playChime,
  chimeStatus,
  CHIME_FILE,
  hasApi: () => !!(wx && typeof wx.createInnerAudioContext === 'function')
}
