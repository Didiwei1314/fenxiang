/**
 * 环境声状态机测试（不需要微信环境，假 wx 跑）
 *
 * 覆盖全平台一套方案的关键点：
 *   ① 模块加载 / init 不建实例、不自动播（iOS 无手势会被吞）
 *   ② 统一原生实现，不传 useWebAudioImplement（工具/鸿蒙/iOS 一条路）
 *   ③ 双实例交替：换轨时新实例同步 play、旧实例 pause，从不 stop→play
 *   ④ 文件名英文优先、中文兜底；预热两套 https，点击同步取值
 *   ⑤ -11850 静默、onError 回到「关」、存档跨进程
 *
 * 跑法：node tools/sound-test.js
 */
const path = require('path')
const fs = require('fs')
const root = path.join(__dirname, '..')

let ok = true
const ck = (cond, msg, extra) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg + (extra !== undefined ? '：' + JSON.stringify(extra) : ''))
  if (!cond) ok = false
}

function makeEnv(withApi, platform) {
  const store = {}
  const ctxs = []
  const sharedSeq = []            // 跨实例的动作顺序，验证「先播新、再停旧」
  const createOpts = []

  function newCtx() {
    const id = ctxs.length
    let playCbs = [], pauseCbs = [], stopCbs = [], endedCbs = [], errCbs = []
    const ctx = {
      id, src: '', volume: 1, loop: false,
      played: 0, paused: 0, stopped: 0, destroyed: 0,
      seq: sharedSeq,
      onPlay: fn => playCbs.push(fn),
      onPause: fn => pauseCbs.push(fn),
      onStop: fn => stopCbs.push(fn),
      onEnded: fn => endedCbs.push(fn),
      onError: fn => errCbs.push(fn),
      play() { this.played++; sharedSeq.push('play@' + id) },
      pause() { this.paused++; sharedSeq.push('pause@' + id) },
      stop() { this.stopped++; sharedSeq.push('stop@' + id) },
      destroy() { this.destroyed++; sharedSeq.push('destroy@' + id) },
      firePlay() { playCbs.forEach(f => f()) },
      fireError(e) { errCbs.forEach(f => f(e)) }
    }
    ctxs.push(ctx)
    return ctx
  }

  const wx = {
    getStorageSync: k => (k in store ? store[k] : ''),
    setStorageSync: (k, v) => { store[k] = v },
    getSystemInfoSync: () => ({ platform: platform || 'ios' })
  }
  if (withApi) wx.createInnerAudioContext = opt => { createOpts.push(opt); return newCtx() }

  return {
    wx, ctxs, store, seq: sharedSeq,
    get ctx() { return ctxs[0] },
    get last() { return ctxs[ctxs.length - 1] },
    getCreateOpts: () => createOpts
  }
}

function load(env) {
  global.wx = env.wx
  delete require.cache[require.resolve(root + '/utils/sounds.js')]
  return require(root + '/utils/sounds.js')
}

/* ================= 1. 惰性 ================= */
console.log('\n===== 1. 不点不建实例 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  const st = S.init()
  ck(env.ctxs.length === 0, '加载 + init 不创建音频实例', env.ctxs.length)
  ck(st.on === false, 'init 后状态是「没在播」', st.on)
  ck(st.key === 'rain' && st.name === S.TRACKS[0].name, '默认音轨是第一条', [st.key, st.name])
}

/* ================= 2. 播放 ================= */
console.log('\n===== 2. 播放一条（统一原生，英文名） =====')
{
  const env = makeEnv(true)
  const S = load(env)
  S.init()
  const seen = []
  S.onState(s => seen.push({ on: s.on, key: s.key }))
  const st = S.play()
  ck(env.ctxs.length === 1, '首次播放只建一个实例', env.ctxs.length)
  ck(env.ctx.src === S.urlOf('rain'), 'src 用 urlOf 的结果', env.ctx.src.slice(-24))
  ck(env.ctx.src.indexOf('/audios/rain.mp3') > 0, '默认用英文 mp3（体积小、全平台解码稳）', env.ctx.src)
  ck(S.TRACKS.every(t => !t.legacy && /\.mp3$/.test(t.file)), '音轨只有 mp3，没有 legacy wav', S.TRACKS.map(t => t.file))
  ck(env.ctx.loop === true, 'loop 打开（否则 24 秒后就没声了）')
  // 音量从音轨表取，不在测试里写死 —— 用户调过雨的音量（0.1 → 1），
  // 写死数字会让测试在音轨改动后误报。这里守的是「播的时候用了表里定义的 vol」。
  ck(env.ctx.volume === S.TRACKS[0].vol, '音量按音轨表定义的 vol 给', [env.ctx.volume, S.TRACKS[0].vol])
  ck(env.ctx.played === 1, 'play() 被调用一次', env.ctx.played)
  ck(env.ctx.stopped === 0, '首次播放不 stop（不触发 -11850）', env.ctx.stopped)
  ck(st.on === true, '返回状态已是「在播」（乐观置位，不等 onPlay）', st.on)
  ck(seen.length >= 1 && seen[seen.length - 1].on === true, '订阅者收到「开」', seen)
  S.pause()
  ck(S.init().on === false, '暂停后 init() 如实报「关」', S.init().on)
}

/* ================= 3. 暂停 / 续播 ================= */
console.log('\n===== 3. 点第二下 = 暂停，再点续播 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  S.init()
  S.play()
  const st = S.toggle()
  ck(env.ctx.paused === 1, 'pause() 被调用', env.ctx.paused)
  ck(st.on === false, '状态回到「关」', st.on)
  ck(st.key === 'rain', '暂停不清空记住的音轨', st.key)
  const st2 = S.toggle()
  ck(st2.on === true && env.ctx.played === 2, '续播用同一实例，没有重建', [st2.on, env.ctx.played])
  ck(env.ctxs.length === 1, '续播不新建实例', env.ctxs.length)
}

/* ================= 4. 双实例交替换轨 ================= */
console.log('\n===== 4. 换轨：先播新实例，再暂停旧实例 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  S.init()
  S.play('rain')
  env.seq.length = 0
  S.play('stream')
  ck(env.ctxs.length === 2, '换轨建了第二个实例（不是复用旧的）', env.ctxs.length)
  ck(env.last.src === S.urlOf('stream'), '新实例 src 是溪', env.last.src.slice(-12))
  ck(env.last.played === 1 && env.last.volume === 1, '新实例同步 play、音量按轨给', [env.last.played, env.last.volume])
  ck(env.ctx.paused === 1, '旧实例被 pause', env.ctx.paused)
  ck(env.ctx.stopped === 0, '旧实例没有 stop —— 避免同实例 stop→play 竞态', env.ctx.stopped)
  ck(env.seq[0] === 'play@1' && env.seq[1] === 'pause@0',
    '顺序是「先播新、再停旧」，不是反过来', env.seq)
  ck(S.init().on === true, '换轨后状态仍是在播', S.init().on)

  // 同一条重播：不换实例、不重设 src，否则会顿一下
  env.seq.length = 0
  S.play('stream')
  ck(env.ctxs.length === 2 && env.last.played === 2, '同轨重播仍用当前实例', env.last.played)
  ck(env.seq.indexOf('pause@0') === -1, '同轨重播不暂停旧实例', env.seq)

  // 再换回来：交替回实例 0
  S.play('rain')
  ck(env.ctxs.length === 2 && env.ctx.src === S.urlOf('rain'), '第三次播放交替回第一个实例', env.ctx.src)
  ck(env.last.paused === 1, '第二个实例这次被 pause', env.last.paused)
  ck(env.ctxs.every(c => c.stopped === 0), '全程没有实例被 stop', env.ctxs.map(c => c.stopped))
}

/* ================= 5. 加载失败 ================= */
console.log('\n===== 5. 加载失败：UI 回到关 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  S.init()
  const seen = []
  S.onState(s => seen.push(s))
  S.play('bird')
  env.ctx.fireError({ errMsg: 'cloud file not found', errCode: 10002 })
  ck(S.init().on === false, '出错后 UI 回到「关」，不会一直转圈', S.init().on)
  const last = seen[seen.length - 1]
  ck(!!last.error, '状态里带 error，页面据此提示一次', last.error)
  ck(env.ctx.played === 1, '出错不会自动重试（避免死循环）', env.ctx.played)
}

/* ================= 6. 存档 ================= */
console.log('\n===== 6. 记住上次那条 =====')
{
  const env = makeEnv(true)
  let S = load(env)
  S.init()
  S.play('stream')
  ck(env.store.zhshe_sound_track === 'stream', '选择写进了 storage', env.store.zhshe_sound_track)

  S = load(env)
  const st = S.init()
  ck(st.key === 'stream' && st.name === S.TRACKS.find(t => t.key === 'stream').name, '重进后默认选中溪', [st.key, st.name])
  ck(st.on === false, '但**不会**自动播', st.on)

  env.store.zhshe_sound_track = 'not-a-track'
  S = load(env)
  ck(S.init().key === 'rain', '存档脏了退回默认，不崩', S.init().key)
}

/* ================= 7. 没有音频能力 ================= */
console.log('\n===== 7. 环境不支持音频 =====')
{
  const env = makeEnv(false)
  const S = load(env)
  S.init()
  ck(S.hasApi() === false, 'hasApi 为 false')
  let code = ''
  try { S.play() } catch (e) { code = e.code }
  ck(code === 'NO_AUDIO_API', 'play 抛 NO_AUDIO_API（页面接住后提示）', code)
  ck(S.pause().on === false, '没有实例时 pause 也不炸')
}

/* ================= 8. 销毁 ================= */
console.log('\n===== 8. 销毁后能重建 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  S.init()
  S.play()
  S.destroy()
  ck(env.ctx.destroyed === 1, 'destroy 调到了实例上', env.ctx.destroyed)
  S.play('rain')
  ck(env.ctxs.length === 2 && env.last.played === 1, '销毁后再点会重新建实例并播放', env.ctxs.length)
}

/* ================= 9. 前缀与音轨表 ================= */
console.log('\n===== 9. 前缀同源 / 音轨表 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  const wxs = fs.readFileSync(root + '/utils/asset.wxs', 'utf8')
  const m = wxs.match(/var BASE = '([^']+)'/)
  const imgBase = m && m[1]
  ck(!!imgBase, 'asset.wxs 里读到了 BASE')
  ck(imgBase.indexOf(S.ROOT) === 0, '图片 BASE 以声音 ROOT 开头（换环境不会只改一半）', [S.ROOT, imgBase])
  ck(S.ROOT.indexOf('cloud://') === 0 && S.ROOT.slice(-1) === '/', 'ROOT 是带结尾斜杠的 cloud:// 前缀', S.ROOT.slice(0, 20))
  ck(S.TRACKS.length >= 4, '至少四条可选', S.TRACKS.length)
  const keys = S.TRACKS.map(t => t.key)
  ck(new Set(keys).size === keys.length, 'key 不重复', keys)
  ck(S.TRACKS.every(t => t.name.length <= 2), '名字不超过两个字（胶囊里放得下）', S.TRACKS.map(t => t.name))
  ck(S.TRACKS.every(t => /\.mp3$/.test(t.file)), '都是 mp3', S.TRACKS.map(t => t.file))
  ck(S.TRACKS.every(t => !/[\u4e00-\u9fa5]/.test(t.file)), 'file 全是英文名（真机兼容）', S.TRACKS.map(t => t.file))
  const vols = S.TRACKS.map(t => t.vol)
  // 不要求「必须有差异」——用户可能把全部音量都调成 1（当前就是这样）。
  // 这里只守每轨音量是合法的 0~1 数字，且播放时确实取了表里的值。
  ck(vols.every(v => typeof v === 'number' && v >= 0 && v <= 1),
    '每轨音量是合法的 0~1 数字', vols)
}

/* ================= 10. 下载不可用时的兜底链 ================= */
console.log('\n===== 10. 本地文件没下成 → https 兜底 → fileID 最后一条 =====')
{
  const env = makeEnv(true)
  let calls = 0
  env.wx.cloud = {
    // 不提供 downloadFile：模拟下载能力不可用，走兜底
    getTempFileURL: o => {
      calls++
      o.success({
        fileList: o.fileList.map(f => ({
          tempFileURL: 'https://cdn/' + calls + '/' + encodeURIComponent(f.replace('cloud://', ''))
        }))
      })
    }
  }
  const S = load(env)
  S.init()
  ck(calls === 1, 'init 先预热 https 当备用，但还不建实例', [calls, env.ctxs.length])
  S.play()
  ck(env.ctx.src.indexOf('https://cdn/1/') === 0 && env.ctx.src.indexOf('.mp3') > 0,
    '本地没下成时用 https（mp3）', env.ctx.src.slice(0, 46))
  ck(env.ctx.played === 1, '点击同步 play，没塞进异步回调', env.ctx.played)

  // https 也失败 → 最后试 fileID（模拟器可用）
  env.ctx.fireError({ errMsg: 'network error', errCode: 10002 })
  ck(calls === 2, 'https 失败后重新预热', calls)
  S.pause()
  S.play()
  ck(env.last.src.indexOf('cloud://') === 0, 'https 失败后切到 fileID 最后兜底', env.last.src.slice(0, 46))

  // fileID 也失败（iOS 上必然）→ 回到本地/https 重试
  env.last.fireError({ errMsg: 'operateAudio:fail audioInstance is not set', errCode: -1 })
  S.pause()
  S.play()
  ck(env.ctxs[0].src.indexOf('https://cdn/2/') === 0, 'fileID 失败后切回 https 重试', env.ctxs[0].src.slice(0, 40))
}

/* ================= 11. -11850 竞态误报 ================= */
console.log('\n===== 11. iOS -11850 静默，不当加载失败 =====')
{
  const env = makeEnv(true)
  const S = load(env)
  S.init()
  S.play('rain')
  ck(env.ctxs.length === 1 && env.ctx.stopped === 0, '首次播放不 stop（-11850 的源头）', env.ctx.stopped)

  const seen = []
  S.onState(s => seen.push({ on: s.on, error: s.error }))
  const before = seen.length
  env.ctx.fireError({ errMsg: 'INNERERRCODE:-11850, ERRMSG:操作已停止', errCode: 10002 })
  ck(seen.length === before, '-11850 不广播 → 页面不弹「加载不出来」', seen.length - before)
  ck(S.init().on === true, '不把播放状态打成「关」', S.init().on)
  env.ctx.firePlay()
  ck(seen.every(s => !s.error), 'onPlay 到了确认是误报，全程无 error 状态', seen)

  // 换轨时旧实例仍不 stop（这正是不再出现 -11850 的原因）
  env.seq.length = 0
  S.play('stream')
  ck(env.seq.indexOf('stop@0') === -1 && env.seq.indexOf('pause@0') >= 0,
    '换轨只 pause 旧实例、不 stop', env.seq)
}

/* ================= 12. 全平台一条路 ================= */
console.log('\n===== 12. 安卓/鸿蒙/iOS/模拟器统一，不按平台分支 =====')
;[
  ['ios', 'iOS'], ['android', '安卓'], ['ohos', '鸿蒙手机'], ['ohos_pc', '鸿蒙 PC'],
  ['devtools', '开发者工具'], ['windows', 'Windows'], ['mac', 'macOS']
].forEach(([platform, label]) => {
  const env = makeEnv(true, platform)
  const createOpts = []
  const realCreate = env.wx.createInnerAudioContext
  env.wx.createInnerAudioContext = opt => { createOpts.push(opt); return realCreate() }
  const S = load(env)
  S.init()
  S.play('rain')
  ck(createOpts.length === 1 && createOpts[0] === undefined,
    label + '（' + platform + '）不传任何 WebAudio 参数', createOpts)
  ck(env.ctxs.length === 1 && env.ctx.played === 1 && env.ctx.stopped === 0,
    label + '（' + platform + '）同一套原生实现，正常点播', env.ctxs.length)
})

/* ================= 13. 本地文件优先（解决 iOS audioInstance is not set） ================= */
console.log('\n===== 13. 预下载到本地，播本地路径（iOS 真机关键） =====')
{
  const env = makeEnv(true)
  const downloads = []          // 记录 downloadFile 下载了哪些 fileID
  env.wx.cloud = {
    downloadFile: o => {
      downloads.push(o.fileID)
      // 模拟下载成功：返回本地临时路径（wxfile:// 是 iOS 真机的形式）
      o.success({ tempFilePath: 'wxfile://usr/' + o.fileID.split('/').pop() })
    },
    getTempFileURL: o => {
      o.success({
        fileList: o.fileList.map(f => ({ tempFileURL: 'https://cdn/' + f.replace('cloud://', '') }))
      })
    }
  }
  const S = load(env)
  S.init()
  ck(downloads.length === S.TRACKS.length + 1 && downloads.every(d => /\.mp3$/.test(d)) &&
     downloads.some(d => /chime\.mp3$/.test(d)),
    'init 预下载全部音轨 + 提示音（都在本地就位）', downloads)
  ck(env.ctxs.length === 0, '预下载不建音频实例（iOS 无手势不播）', env.ctxs.length)

  S.play()
  ck(env.ctx.src.indexOf('wxfile://') === 0 && env.ctx.src.indexOf('rain.mp3') > 0,
    '点击播本地文件路径，不是 cloud://（避开 iOS audioInstance is not set）', env.ctx.src)
  ck(env.ctx.played === 1, '点击同步 play', env.ctx.played)

  // 换轨：新轨已在 init 预下载过，立刻就是本地路径，不用等下载
  env.seq.length = 0
  S.play('stream')
  ck(env.last.src.indexOf('wxfile://') === 0 && env.last.src.indexOf('stream.mp3') > 0,
    '切轨立刻用本地文件路径（新轨早已下好，不退回 fileID）', env.last.src)
  ck(env.seq[0] === 'play@1' && env.seq[1] === 'pause@0',
    '本地文件换轨仍是「先播新、再停旧」', env.seq)
  ck(env.ctxs.every(c => c.stopped === 0), '全程不 stop', env.ctxs.map(c => c.stopped))
}

/* ================= N. 燃尽提示音（真 mp3 优先，合成兜底） ================= */
console.log('\n===== N. 燃尽提示音：合成兜底 + 手势解锁 =====')
{
  const oscs = []
  const gains = []
  const webctx = {
    state: 'running',
    currentTime: 1,
    destination: {},
    createOscillator() {
      const o = { type: '', frequency: {}, connect() {}, start(t) { this.started = t }, stop(t) { this.stopped = t } }
      oscs.push(o)
      return o
    },
    createGain() {
      const g = { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
      gains.push(g)
      return g
    },
    resume() { this.state = 'running' }
  }
  const env = makeEnv(true, 'ios')
  env.wx.createWebAudioContext = () => webctx
  let vibrates = 0
  env.wx.vibrateShort = () => { vibrates++ }
  const S = load(env)

  ck(S.unlockChime() === true, '点香手势里能 unlock WebAudio 上下文（iOS 出声前提）')
  ck(S.playChime() === true, '提示音没下载到也能用合成音兜底（不静默）')
  ck(oscs.length === 2, '合成双音「叮咚」两次振荡', oscs.length)
  ck(oscs.every(o => o.started >= 1), '两个音都有起播时刻', oscs.map(o => o.started))
  ck(vibrates === 0, '合成成功就不振动（不重复反馈）', vibrates)

  ck(S.CHIME_FILE.indexOf('chime.mp3') > 0, '真提示音走 audios/chime.mp3', S.CHIME_FILE)
}

/* ================= O. 真提示音：预下载 + 播本地路径 ================= */
console.log('\n===== O. 真提示音：下载到本地再播（不用 fileID 直连） =====')
{
  const env = makeEnv(true)
  env.wx.cloud = {
    downloadFile: o => o.success({ tempFilePath: 'wxfile://usr/' + o.fileID.split('/').pop() }),
    getTempFileURL: o => o.success({ fileList: o.fileList.map(f => ({ tempFileURL: 'https://cdn/' + f })) })
  }
  let webUsed = 0
  env.wx.createWebAudioContext = () => {
    webUsed++
    return {
      state: 'running', currentTime: 1, destination: {},
      createOscillator() { throw new Error('有真文件时不该再合成') },
      createGain() { return { gain: {} } }, resume() {}
    }
  }
  const S = load(env)
  S.init()                                    // 触发 warmChime，把 chime.mp3 下到本地
  ck(S.playChime() === true, '真提示音能播', env.ctxs.length)
  ck(env.last.src === 'wxfile://usr/chime.mp3',
    '提示音播本地临时文件，不是 cloud://（避开 iOS -1）', env.last.src)
  ck(webUsed === 0, '有真文件就不走合成兜底', webUsed)
}

/* ================= P. 包内音频优先 ================= */
console.log('\n===== P. 包内音频优先（不依赖网络与存储权限） =====')
{
  const written = {}
  const stores = {}
  let cloudCalls = 0
  let writeCalls = 0
  // 只有 rain 与 chime 在包里，其余模拟「没打进包」→ 必须自动回退云端
  const packSet = { 'audio/rain.mp3': true, 'audio/chime.mp3': true }

  const wx = {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getStorageSync: k => (k in stores ? stores[k] : ''),
    setStorageSync: (k, v) => { stores[k] = v },
    getSystemInfoSync: () => ({ platform: 'ios' }),
    getFileSystemManager: () => ({
      accessSync(p) { if (!written[p]) throw new Error('no such file') },
      mkdirSync() {},
      readFile(opt) {
        if (packSet[opt.filePath]) opt.success({ data: 'MP3DATA' })
        else opt.fail({ errMsg: 'readFile:fail no such file or directory' })
      },
      writeFile(opt) {
        writeCalls++
        written[opt.filePath] = true
        if (opt.success) opt.success({})
      }
    }),
    cloud: {
      downloadFile(opt) {
        cloudCalls++
        opt.success({ tempFilePath: 'wxfile://tmp/' + opt.fileID.split('/').pop() })
      }
    }
  }

  global.wx = wx
  delete require.cache[require.resolve(root + '/utils/sounds.js')]
  const S = require(root + '/utils/sounds.js')
  S.init()

  const rainLocal = S.localOf('rain')
  ck(rainLocal.indexOf('wxfile://usr/amb') === 0, '包内音轨释放到本地用户目录', rainLocal)
  ck(S.resolveUrl('rain') === rainLocal, '播放地址直接用本地文件，不是 cloud://', S.resolveUrl('rain'))
  ck(S.chimeStatus().local === 'wxfile://usr/amb' + S.PACK_VER + '/chime.mp3',
    '提示音也优先用包内文件', S.chimeStatus().local)
  ck(S.chimeStatus().source === 'pack', '诊断字段标明来源是包内', S.chimeStatus().source)

  // 包内没有的必须回退云端：10 条里只有 rain 在包里 → 云端应被调 9 次
  ck(cloudCalls === S.TRACKS.length - 1, '包内缺的音轨自动回退云端下载', cloudCalls)
  ck(S.localOf('bird') === 'wxfile://tmp/bird.mp3', '回退后同样拿到本地临时文件', S.localOf('bird'))

  // 已就位的不重复复制（init 之后 play 还会再 warm 一次）
  const before = writeCalls
  S.warmFile('rain')
  ck(writeCalls === before, '已释放的音轨不重复写盘', [before, writeCalls])
  ck(writeCalls === 2, '只释放了包内那两条（rain + chime）', writeCalls)
}

/**
 * 第 Q 组：云存储自检的判定逻辑
 * 线上「十轨全哑」时只能得出「存储读不到」，就是因为判定没有分叉。
 * 这里把五种典型形态各跑一遍，保证报告说的是人话、且不会把两类问题混成一条。
 */
console.log('\n第 Q 组：云存储自检判定')
{
  const C = require(root + '/utils/cloudcheck.js')
  const row = (kind, status, errmsg) => ({ name: kind, kind, status, errmsg, id: 'cloud://env.bucket/x' })

  ck(C.envOfFileID('cloud://pro-a.7072-pro-a-125/x.mp3') === 'pro-a', 'fileID 环境段解析正确')

  const files = [{ name: 'img', kind: 'img', id: 'cloud://pro-a.b/images/bg.jpg' }]
  const envMismatch = C.judge(files, [row('img', 0)], 'pro-b')
  ck(envMismatch.verdict === 'ENV_MISMATCH', '环境和 fileID 不一致 → ENV_MISMATCH', envMismatch.verdict)

  const imgDead = C.judge(files, [row('img', -1, 'permission denied')], 'pro-a')
  ck(imgDead.verdict === 'STORAGE_UNREADABLE', '对照图也失败 → 判存储不可读而不是音频路径', imgDead.verdict)

  const rows = [row('img', 0)].concat(Array.from({ length: 10 }, () => row('audio', -1, 'file not exist')))
  const pathWrong = C.judge(files, rows, 'pro-a')
  ck(pathWrong.verdict === 'AUDIO_PATH_WRONG', '图通、音频全挂 → 判音频路径/文件名', pathWrong.verdict)
  ck(/audios\//.test(pathWrong.advice), '建议里点明要核对 audios/ 目录名')

  const part = [row('img', 0)].concat(Array.from({ length: 9 }, () => row('audio', 0)), [row('audio', -1)])
  ck(C.judge(files, part, 'pro-a').verdict === 'AUDIO_PARTIAL', '个别失败 → AUDIO_PARTIAL')

  const allOk = [row('img', 0)].concat(Array.from({ length: 10 }, () => row('audio', 0)))
  const okRep = C.judge(files, allOk, 'pro-a')
  ck(okRep.verdict === 'STORAGE_OK', '全部可换地址 → 存储这层是通的', okRep.verdict)

  // 假 wx 跑一遍完整流程：逐条 status 必须被记下来，而不是只留一句「失败了」
  global.wx = {
    cloud: {
      getTempFileURL(opt) {
        opt.success({
          fileList: opt.fileList.map((id, i) => (
            i === 0
              ? { fileID: id, tempFileURL: 'https://x/bg.jpg', status: 0 }
              : { fileID: id, status: -1, errmsg: 'file not exist' }
          ))
        })
      },
      downloadFile(opt) { opt.fail({ errCode: -501004, errMsg: 'file not exist' }) }
    }
  }
  delete require.cache[require.resolve(root + '/utils/cloudcheck.js')]
  const C2 = require(root + '/utils/cloudcheck.js')
  C2.run({ quiet: true }).then(rep => {
    ck(rep.urlRows.length === 11, '11 个 fileID 全部有独立结果', rep.urlRows.length)
    ck(rep.urlRows.filter(r => r.status === -1).length === 10, '逐条 status 被记录下来')
    ck(rep.downloadRows.some(r => r.errCode === -501004), 'downloadFile 的 errCode 被记录下来')
    ck(rep.verdict === 'AUDIO_PATH_WRONG', '整体判定落到音频路径', rep.verdict)
    console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
    process.exit(ok ? 0 : 1)
  })
  return
}

console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
process.exit(ok ? 0 : 1)
