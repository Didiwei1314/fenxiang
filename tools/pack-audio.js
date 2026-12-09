#!/usr/bin/env node
/**
 * 把「按音轨名命名」的源音频压成可以打进小程序包的本地音频
 * ------------------------------------------------------------------
 * 为什么需要这一步：
 *   线上拉取云存储音频失败（存储桶私有 / 权限 / 域名被挡），
 *   白噪音就整个哑掉。把音频打进包里，播放完全不依赖网络。
 *
 * 为什么不能直接放原文件：
 *   原始的 10 条音轨合计 7.7MB，主包上限只有 2MB。
 *   这里统一转成「单声道 32kHz + 40kbps mp3」，并把尾部交叉淡化做成无缝循环，
 *   10 条合计约 1.2MB，加上现在的 324KB 代码仍在 2MB 以内。
 *
 * 用法：
 *   1) 把源音频按 **TRACKS 里的 key** 命名，放进 assets/audio-src-pack/
 *      rain.mp3  bird.mp3  stream.mp3  wind.mp3  droplets.mp3
 *      underwater.mp3  wind-chimes.mp3  clock.mp3  bubbles.mp3  singing-bowl.mp3
 *      chime.mp3            ← 燃尽提示音，单独处理（不裁循环）
 *      支持 .mp3 / .m4a / .wav / .aac（解码靠 macOS 自带的 afconvert）
 *   2) node tools/pack-audio.js
 *   3) 产物落在 audio/<key>.mp3，直接进包（project.config.json 只忽略 assets/**）
 *
 * 只缺某几条也能跑：缺的那条跳过并提示，页面会自动回退到云端下载。
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

// 单声道 24kHz：lamejs 内部按 24kHz 出帧，解码也按这个来，避免二次重采样。
// 白噪音的高频损失用「体积」换回来更划算（44.1kHz 要两倍多）。
const SR = 24000
const LOOP_SEC = 24       // 循环长度上限；源文件比这短就整段用
const XFADE_SEC = 0.8     // 首尾交叉淡化，消掉循环接缝
const KBPS = 40           // 循环音轨码率
const CHIME_KBPS = 64     // 提示音短，给高一点保住「叮咚」的清脆
const BUDGET_KB = 1700    // 音频部分的目标上限（主包 2MB，留出代码余量）

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'assets', 'audio-src-pack')
const OUT = path.join(ROOT, 'audio')
const EXTS = ['.mp3', '.m4a', '.wav', '.aac']

// 与 utils/sounds.js 的 TRACKS 一一对应（key 必须逐字一致）
const KEYS = [
  'rain', 'bird', 'stream', 'wind', 'droplets',
  'underwater', 'wind-chimes', 'clock', 'bubbles', 'singing-bowl'
]
const CHIME = 'chime'

function readWav(file) {
  const b = fs.readFileSync(file)
  if (b.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 WAV：' + file)
  let off = 12
  let fmt = null
  let dataOff = 0
  let dataLen = 0
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4)
    const len = b.readUInt32LE(off + 4)
    if (id === 'fmt ') {
      fmt = {
        channels: b.readUInt16LE(off + 10),
        rate: b.readUInt32LE(off + 12),
        bits: b.readUInt16LE(off + 22)
      }
    } else if (id === 'data') {
      dataOff = off + 8
      dataLen = Math.min(len, b.length - dataOff)
      break
    }
    off += 8 + len + (len % 2)
  }
  if (!fmt || !dataOff) throw new Error('WAV 结构异常：' + file)
  if (fmt.bits !== 16) throw new Error('只接受 16bit WAV：' + file)
  const n = Math.floor(dataLen / 2 / fmt.channels)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let sum = 0
    for (let c = 0; c < fmt.channels; c++) {
      sum += b.readInt16LE(dataOff + (i * fmt.channels + c) * 2)
    }
    out[i] = sum / fmt.channels / 32768
  }
  return out
}

/** 任意格式 → 单声道 32kHz 16bit wav（临时文件），再读成 Float32 */
function decode(file) {
  const tmp = path.join(require('os').tmpdir(), 'pack-audio-' + process.pid + '.wav')
  execFileSync('afconvert', [
    '-f', 'WAVE', '-d', 'LEI16@' + SR, '-c', '1', file, tmp
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  const pcm = readWav(tmp)
  try { fs.unlinkSync(tmp) } catch (e) {}
  return pcm
}

/**
 * 裁到循环长度并做首尾交叉淡化：out 长度 = cut - F，
 * 头部 F 个采样是「原头部」与「尾部 F 个采样」的交叉混合，
 * 于是播放到结尾接回开头时听不出接缝（和 tools/gen-ambient.js 同一手法）。
 */
function loopify(pcm, loopSec) {
  const F = Math.round(SR * XFADE_SEC)
  const maxLen = Math.round(SR * loopSec)
  const cut = Math.min(pcm.length, maxLen + F)
  if (cut <= F * 2) return pcm.slice(0, cut)      // 太短，不做淡化
  const out = new Float32Array(cut - F)
  for (let i = 0; i < out.length; i++) {
    if (i < F) {
      const a = i / F
      out[i] = pcm[i] * a + pcm[cut - F + i] * (1 - a)
    } else {
      out[i] = pcm[i]
    }
  }
  return out
}

/** 归一化到 -1dBFS 附近，避免各条音轨响度差太多（vol 都是 1） */
function normalize(pcm) {
  let peak = 0
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i])
    if (a > peak) peak = a
  }
  if (peak <= 0) return pcm
  const g = Math.min(1 / peak, 8) * 0.89
  if (Math.abs(g - 1) < 0.05) return pcm
  const out = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] * g
    out[i] = v > 1 ? 1 : v < -1 ? -1 : v
  }
  return out
}

function encodeMp3(pcm, kbps) {
  const lamejs = loadLame()
  const enc = new lamejs.Mp3Encoder(1, SR, kbps)
  const int16 = new Int16Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i]))
    int16[i] = Math.round(v * 32767)
  }
  const chunks = []
  const BLOCK = 1152
  for (let i = 0; i < int16.length; i += BLOCK) {
    const buf = enc.encodeBuffer(int16.subarray(i, Math.min(i + BLOCK, int16.length)))
    if (buf.length) chunks.push(Buffer.from(buf))
  }
  const tail = enc.flush()
  if (tail.length) chunks.push(Buffer.from(tail))
  return Buffer.concat(chunks)
}

/**
 * 装 lamejs。
 *
 * 直接 require('lamejs') 在新版 Node 上会报 `MPEGMode is not defined`：
 * 它的 main 指向 src/js/index.js，而那些内部变量只存在于打包后的
 * lame.all.js 里。所以这里用 vm 把打包产物当浏览器脚本加载一次，
 * 拿它挂在 `lamejs` 全局上的 Mp3Encoder —— 不引第二个依赖。
 */
function loadLame() {
  const vm = require('vm')
  const code = fs.readFileSync(require.resolve('lamejs/lame.all.js'), 'utf8')
  const ctx = { console }
  ctx.self = ctx
  ctx.window = ctx
  ctx.global = ctx
  vm.createContext(ctx)
  vm.runInContext(code, ctx, { filename: 'lame.all.js' })
  return ctx.lamejs
}

function findSrc(key) {
  for (const ext of EXTS) {
    const p = path.join(SRC, key + ext)
    if (fs.existsSync(p)) return p
  }
  return null
}

function main() {
  if (!fs.existsSync(SRC)) {
    fs.mkdirSync(SRC, { recursive: true })
    console.error('源目录不存在，已创建：' + path.relative(ROOT, SRC))
    console.error('把源音频按 key 命名放进去（rain.mp3 / bird.mp3 / …）后重跑。')
    process.exit(1)
  }
  fs.mkdirSync(OUT, { recursive: true })

  const rows = []
  const missing = []

  const jobs = KEYS.map(k => ({ key: k, loop: true, kbps: KBPS }))
    .concat([{ key: CHIME, loop: false, kbps: CHIME_KBPS }])

  for (const job of jobs) {
    const src = findSrc(job.key)
    if (!src) { missing.push(job.key); continue }
    process.stdout.write('转码 ' + job.key + ' … ')
    const pcm0 = decode(src)
    const sec0 = pcm0.length / SR
    let pcm = normalize(pcm0)
    if (job.loop) pcm = loopify(pcm, LOOP_SEC)
    const out = encodeMp3(pcm, job.kbps)
    const dst = path.join(OUT, job.key + '.mp3')
    fs.writeFileSync(dst, out)
    const kb = out.length / 1024
    rows.push({
      key: job.key,
      sec: (pcm.length / SR).toFixed(1),
      srcSec: sec0.toFixed(1),
      kb: kb.toFixed(0),
      size: out.length
    })
    console.log(kb.toFixed(0) + 'KB')
  }

  console.log('\n文件            源时长   包内   体积')
  rows.forEach(r => {
    console.log(
      r.key.padEnd(14) + (r.srcSec + 's').padEnd(8) + (r.sec + 's').padEnd(7) + r.kb + 'KB'
    )
  })

  const total = rows.reduce((s, r) => s + r.size, 0) / 1024
  console.log('\n音频合计 ' + total.toFixed(0) + 'KB（目标 <' + BUDGET_KB + 'KB）')
  if (missing.length) {
    console.log('缺源文件（将回退云端下载）：' + missing.join(', '))
  }
  if (total > BUDGET_KB) {
    console.log('⚠️ 音频偏大，考虑降低 KBPS 或缩短 LOOP_SEC')
    process.exitCode = 2
  }
}

main()
