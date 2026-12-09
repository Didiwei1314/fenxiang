/**
 * 云存储自检：一次跑完「换临时地址 → 下载 → https 直取」三条链路
 * ------------------------------------------------------------------
 * 为什么需要它：
 *   线上出过一次「所有音轨都拉不到」，当时的代码只 `console.warn` 了一个错误对象，
 *   没有读 `getTempFileURL` 每个文件自己的 `status` / `errmsg`，也没有把
 *   `downloadFile` 的 errCode 打出来 —— 于是只能停在「存储读不到」这种没有结论的
 *   说法上，分不清到底是路径错了、环境错了、权限错了，还是网络/并发的问题。
 *
 * 这个模块只做一件事：把同一个环境里的**一张图**和**十条音频**放在一起测，
 * 图能过、音频全挂 → 是路径/文件名的问题；图也挂 → 是环境/权限/网络的问题。
 * 一次调用就能把范围缩到一类，不用再猜。
 *
 * 跑法（三处入口，随便哪个）：
 *   1. 开发者工具 / 真机 vConsole：`getApp().globalData.cloudcheck.run()`
 *   2. 房间页长按「环境声」标题？不动它（那是重置数据）——
 *      改为音频走云端失败时自动跑一次，错误前因后果直接进 Console
 *   3. 本地：`node tools/sound-test.js` 里有一组假 wx 跑状态机，不碰真云
 *
 * 返回 Promise，报告同时 console 打印；字段说明见 buildReport()。
 */

/** 作为对照的那张图：项目里一直在用、线上确认能显示的那张 */
const CONTROL_IMG = 'images/bg.jpg'

let lastReport = null
let running = null

function getWx() {
  try { return typeof wx !== 'undefined' ? wx : null } catch (e) { return null }
}

function envId() {
  try { return require('./env').ENV_ID || '' } catch (e) { return '' }
}

/**
 * 待测文件清单：一张图（对照）+ TRACKS 里全部音轨。
 * 音轨地址直接取 sounds.urlOf()，保证和真正播放用的是同一套拼法 ——
 * 自检里手写一遍路径，测的就不是线上那条路了。
 */
function buildFiles() {
  let tracks = []
  let root = ''
  try {
    const s = require('./sounds')
    root = s.ROOT
    tracks = s.TRACKS.map(t => ({ name: t.key, file: t.file, id: s.urlOf(t.key) }))
  } catch (e) {
    tracks = []
  }
  return {
    root,
    files: [{ name: 'img:' + CONTROL_IMG, kind: 'img', id: (root || '') + CONTROL_IMG }].concat(
      tracks.map(t => ({ name: 'audio:' + t.name, kind: 'audio', id: t.id, file: t.file }))
    )
  }
}

/** fileID 里的环境段：cloud://<env>.<bucket>/path */
function envOfFileID(id) {
  const s = String(id || '').replace(/^cloud:\/\//, '')
  const dot = s.indexOf('.')
  return dot > 0 ? s.slice(0, dot) : ''
}

/**
 * 判定：先看环境是否一致，再用「图」当基准区分是「整套存储不通」还是「只有音频路径不对」。
 * 返回 { verdict, advice }，verdict 是给代码看的枚举，advice 是给人看的一句话。
 */
function judge(files, urlRows, env) {
  const img = urlRows.filter(r => r.kind === 'img')[0]
  const audios = urlRows.filter(r => r.kind === 'audio')
  const audioOk = audios.filter(r => r.status === 0).length
  const fileEnv = envOfFileID((files[0] && files[0].id) || '')

  if (env && fileEnv && env !== fileEnv) {
    return {
      verdict: 'ENV_MISMATCH',
      advice: 'fileID 的环境段（' + fileEnv + '）和 utils/env.js 的 ENV_ID（' + env + '）不是同一个，' +
        '文件在另一个环境里，怎么下都下不到。要么把文件传到 ENV_ID 这个环境，要么改 BASE/ROOT。'
    }
  }
  if (img && img.status !== 0) {
    return {
      verdict: 'STORAGE_UNREADABLE',
      advice: '连对照图都换不到地址（status=' + img.status + '，' + (img.errmsg || '无 errmsg') + '），' +
        '说明不是音频的问题：先查存储权限是不是「所有用户可读」、云环境是否可访问、手机网络是否通。'
    }
  }
  if (audios.length && audioOk === 0) {
    return {
      verdict: 'AUDIO_PATH_WRONG',
      advice: '图能换到地址、十条音频全失败 —— 存储本身是通的，问题在音频的路径/文件名：' +
        '核对云存储里是不是 audios/（复数）、大小写、后缀 .mp3，以及 TRACKS.file 与云端文件名是否逐一对应（含 howling-wind）。'
    }
  }
  if (audioOk > 0 && audioOk < audios.length) {
    return {
      verdict: 'AUDIO_PARTIAL',
      advice: '有 ' + audioOk + '/' + audios.length + ' 条能换到地址，其余是文件名对不上：' +
        '看下面 errmsg 里写着 not exist 的那几条，把云端文件名改成和 TRACKS.file 一致（或反过来）。'
    }
  }
  if (audioOk === audios.length) {
    return {
      verdict: 'STORAGE_OK',
      advice: '存储这一层是通的：全部 fileID 都能换到临时地址。' +
        '之前「拉不到」就不是权限或路径问题，而要看下载/播放那一环（并发、临时地址过期、iOS 不认 fileID 直连）。'
    }
  }
  return { verdict: 'NO_AUDIO_FILES', advice: '没取到音轨清单，检查 TRACKS 是否正常加载。' }
}

/** 把一条链路的结果压成一行，Console 里一眼能扫 */
function line(r) {
  const parts = [r.name]
  if (r.status !== undefined) parts.push('status=' + r.status)
  if (r.errmsg) parts.push('errmsg=' + r.errmsg)
  if (r.errCode !== undefined) parts.push('errCode=' + r.errCode)
  if (r.errMsg) parts.push('errMsg=' + r.errMsg)
  if (r.bytes !== undefined) parts.push('bytes=' + r.bytes)
  if (r.ok !== undefined) parts.push(r.ok ? 'OK' : 'FAIL')
  return '  ' + parts.join('  ')
}

function print(report) {
  if (typeof console === 'undefined') return
  console.log('[cloud-check] ===== 云存储自检 =====')
  console.log('[cloud-check] env=' + (report.env || '(空)') + '  cloud=' + report.cloud +
    '  files=' + report.files.length + '  at=' + new Date(report.at).toLocaleString())
  console.log('[cloud-check] -- getTempFileURL（每个文件自己的 status）--')
  report.urlRows.forEach(r => console.log(line(r)))
  console.log('[cloud-check] -- downloadFile（真正取字节）--')
  report.downloadRows.forEach(r => console.log(line(r)))
  console.log('[cloud-check] 结论：' + report.verdict)
  console.log('[cloud-check] ' + report.advice)
  console.log('[cloud-check] =====================')
}

/** 第二步：对「图」和第一条能换到地址（拿不到就第一条）的音频各下一次，看字节 */
function downloadStep(w, files, urlRows, report) {
  const pick = [files[0]]
  const firstAudio = files.filter(f => f.kind === 'audio' && urlRows.filter(r => r.id === f.id && r.status === 0)[0])[0]
  if (firstAudio) pick.push(firstAudio)
  else if (files[1]) pick.push(files[1])

  return pick.reduce((p, f) => p.then(() => new Promise(resolve => {
    if (!w || !w.cloud || typeof w.cloud.downloadFile !== 'function') {
      report.downloadRows.push({ name: f.name, ok: false, errMsg: 'NO_DOWNLOAD_API' })
      return resolve()
    }
    let settled = false
    const done = row => { if (!settled) { settled = true; report.downloadRows.push(row); resolve() } }
    // downloadFile 没有超时参数，网络挂住会一直不回调 —— 自己兜一个
    const timer = setTimeout(() => done({ name: f.name, ok: false, errMsg: 'TIMEOUT_8S' }), 8000)
    try {
      w.cloud.downloadFile({
        fileID: f.id,
        success: res => {
          clearTimeout(timer)
          done({
            name: f.name,
            ok: !!(res && res.tempFilePath),
            errCode: 0,
            bytes: (res && typeof res.fileContent === 'number') ? res.fileContent : undefined
          })
        },
        fail: err => {
          clearTimeout(timer)
          done({
            name: f.name,
            ok: false,
            errCode: err && err.errCode,
            errMsg: (err && (err.errMsg || err.message)) || 'FAIL'
          })
        }
      })
    } catch (e) {
      clearTimeout(timer)
      done({ name: f.name, ok: false, errMsg: String(e && e.message || e) })
    }
  })), Promise.resolve())
}

/**
 * 跑一次自检。幂等：并发调用共用同一个 Promise，避免十次失败打出十份报告。
 * 不想看打印就传 { quiet: true }。
 */
function run(opts) {
  if (running) return running
  const quiet = !!(opts && opts.quiet)
  const w = getWx()
  const built = buildFiles()
  const env = envId()
  const report = {
    at: Date.now(),
    env,
    cloud: !!(w && w.cloud),
    files: built.files,
    urlRows: [],
    downloadRows: [],
    verdict: '',
    advice: ''
  }

  const finish = () => {
    const j = judge(built.files, report.urlRows, env)
    report.verdict = j.verdict
    report.advice = j.advice
    lastReport = report
    if (!quiet) print(report)
    return report
  }

  running = new Promise(resolve => {
    if (!w || !w.cloud || typeof w.cloud.getTempFileURL !== 'function') {
      built.files.forEach(f => report.urlRows.push({
        name: f.name, kind: f.kind, id: f.id, status: -1, errmsg: 'NO_CLOUD_API'
      }))
      report.verdict = 'NO_CLOUD_API'
      report.advice = 'wx.cloud 不可用或没 init：先看 app.js 的 ENV_ID 与基础库版本，' +
        '小程序端云能力需要 2.2.3 以上。'
      report.downloadRows.push({ name: '(跳过)', ok: false, errMsg: 'NO_CLOUD_API' })
      lastReport = report
      if (!quiet) print(report)
      return resolve(report)
    }
    try {
      w.cloud.getTempFileURL({
        fileList: built.files.map(f => f.id),
        success: res => {
          const list = (res && res.fileList) || []
          built.files.forEach((f, i) => {
            const item = list[i] || {}
            report.urlRows.push({
              name: f.name,
              kind: f.kind,
              id: f.id,
              status: typeof item.status === 'number' ? item.status : (item.tempFileURL ? 0 : -1),
              errmsg: item.errmsg || item.message || '',
              hasUrl: !!item.tempFileURL
            })
          })
          downloadStep(w, built.files, report.urlRows, report).then(() => resolve(finish()))
        },
        fail: err => {
          built.files.forEach(f => report.urlRows.push({
            name: f.name,
            kind: f.kind,
            id: f.id,
            status: -1,
            errmsg: (err && (err.errMsg || err.message)) || 'getTempFileURL FAIL'
          }))
          report.verdict = 'URL_API_FAIL'
          report.advice = '整批换地址就失败了（不是某个文件的问题）：看 errMsg 里的 ' +
            'env / permission / network 关键词，对应环境没 init 好、存储规则拒绝、或网络不通。'
          downloadStep(w, built.files, report.urlRows, report).then(() => resolve(finish()))
        }
      })
    } catch (e) {
      report.verdict = 'URL_API_THROW'
      report.advice = 'getTempFileURL 直接抛错：' + String(e && e.message || e)
      lastReport = report
      if (!quiet) print(report)
      resolve(report)
    }
  }).then(r => { running = null; return r })

  return running
}

/** 上次报告（没跑过就是 null），状态栏/调试面板可以直接读 */
function last() {
  return lastReport
}

module.exports = {
  run,
  last,
  CONTROL_IMG,
  // 测试用：不依赖 wx 也能验证判定逻辑
  judge,
  envOfFileID,
  buildFiles
}
