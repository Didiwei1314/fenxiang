/**
 * 生成三条环境声占位音轨（24s 无缝循环）
 * 用法：node tools/gen-ambient.js      → assets/audio-src/rain.wav 等
 * 上传到云存储 audios/ 目录，文件名与 utils/sounds.js 的 TRACKS.file 逐字一致。
 *
 * 说明：这是**占位素材**，用滤波白噪音合成，胜在体积小、可无缝循环、能立刻试听。
 * 真机上建议换成真实录音（雨打瓦、竹叶风、鸟鸣），文件名保持一致即可。
 */
const fs = require('fs')
const path = require('path')

const SR = 22050
const DUR = 24
const XFADE = 1.5
const N = Math.round(SR * DUR)
const F = Math.round(SR * XFADE)

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const lp = fc => { let y = 0; const a = 1 - Math.exp(-2 * Math.PI * fc / SR); return x => (y += a * (x - y)) }
const hp = fc => { const f = lp(fc); return x => x - f(x) }
const bp = (fc, q) => {
  const w = 2 * Math.PI * fc / SR
  const al = Math.sin(w) / (2 * q)
  const a0 = 1 + al, a1 = -2 * Math.cos(w), a2 = 1 - al, b0 = al, b2 = -al
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  return x => {
    const y = (b0 * x + b2 * x2 - a1 * y1 - a2 * y2) / a0
    x2 = x1; x1 = x; y2 = y1; y1 = y
    return y
  }
}

/* ---------- 雨：宽带噪声 + 稀疏雨点 ---------- */
function rain() {
  const r = mulberry32(1101)
  const h = hp(300), l = lp(7600)
  const out = new Float32Array(N)
  for (let i = 0; i < N; i++) out[i] = l(h(r() * 2 - 1)) * 0.62
  let t = 0
  while (t < N) {
    t += Math.round(SR * (0.003 + r() * 0.016))
    const amp = 0.04 + r() * 0.2
    const len = Math.max(8, Math.round(SR * (0.004 + r() * 0.01)))
    const f = bp(1600 + r() * 3400, 1.6)
    for (let k = 0; k < len && t + k < N; k++) {
      out[t + k] += f(r() * 2 - 1) * amp * Math.exp(-k / (len * 0.35))
    }
  }
  return out
}

/* ---------- 溪：带通水流 + 慢速起伏 ---------- */
function stream() {
  const r = mulberry32(2203)
  const b1 = bp(1400, 0.8), b2 = bp(520, 1.1), h = hp(180)
  const out = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    const t = i / SR
    const n = r() * 2 - 1
    const mod = 0.72 + 0.17 * Math.sin(2 * Math.PI * 0.11 * t) + 0.09 * Math.sin(2 * Math.PI * 0.27 * t + 1.7)
    out[i] = (b1(n) * 0.55 + b2(h(n)) * 0.5) * mod * 0.95
  }
  // 偶尔冒个泡（低频短促）
  let t = Math.round(SR * 0.8)
  while (t < N) {
    t += Math.round(SR * (1.6 + r() * 3.2))
    const len = Math.round(SR * 0.09)
    const f = bp(320 + r() * 260, 3.2)
    for (let k = 0; k < len && t + k < N; k++) {
      out[t + k] += f(r() * 2 - 1) * 0.5 * Math.sin(Math.PI * k / len)
    }
  }
  return out
}

/* ---------- 风：布朗噪声 + 阵风包络 + 竹叶沙沙 ---------- */
function wind() {
  const r = mulberry32(3307)
  const lb = lp(620), leaf = hp(2400)
  let br = 0
  const out = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    const t = i / SR
    const n = r() * 2 - 1
    br = 0.996 * br + 0.02 * n
    const gust = 0.5 + 0.5 * (0.62 * Math.sin(2 * Math.PI * 0.055 * t + 0.4) + 0.38 * Math.sin(2 * Math.PI * 0.13 * t + 2.1))
    const body = lb(br) * 3.4 * (0.22 + 0.78 * gust)
    const rustle = leaf(n) * 0.07 * Math.pow(Math.max(0, gust), 3)
    out[i] = body + rustle
  }
  return out
}

/* ---------- 水滴：安静底噪 + 稀疏清脆滴答 ---------- */
function droplets() {
  const r = mulberry32(5513)
  const bed = lp(420)
  const out = new Float32Array(N)
  for (let i = 0; i < N; i++) out[i] = bed(r() * 2 - 1) * 0.18
  let t = Math.round(SR * 0.2)
  while (t < N) {
    t += Math.round(SR * (0.25 + r() * 0.9))
    const amp = 0.3 + r() * 0.6
    const len = Math.max(12, Math.round(SR * (0.01 + r() * 0.02)))
    // 滴答：频率从高到低扫下来，像水滴落地的「叮咚」
    for (let k = 0; k < len && t + k < N; k++) {
      const p = k / len
      const f = 2400 - 1400 * p
      out[t + k] += Math.sin(2 * Math.PI * f * (k / SR)) * amp * Math.exp(-p * 4)
    }
  }
  return out
}

/* ---------- 火：低频底噪 + 稀疏噼啪 ---------- */
function fire() {
  const r = mulberry32(4409)
  const bed = lp(320)
  const out = new Float32Array(N)
  for (let i = 0; i < N; i++) out[i] = bed(r() * 2 - 1) * 0.4
  let t = 0
  while (t < N) {
    t += Math.round(SR * (0.03 + r() * 0.18))
    const amp = 0.1 + r() * 0.55
    const len = Math.max(10, Math.round(SR * (0.006 + r() * 0.022)))
    const f = bp(800 + r() * 2800, 0.9)
    for (let k = 0; k < len && t + k < N; k++) {
      out[t + k] += f(r() * 2 - 1) * amp * Math.exp(-k / (len * 0.25))
    }
  }
  return out
}

/* ---------- 归一 + 无缝循环 ---------- */
function finish(buf) {
  let sum = 0
  for (let i = 0; i < N; i++) sum += buf[i] * buf[i]
  const rms = Math.sqrt(sum / N) || 1
  const g = 0.11 / rms
  for (let i = 0; i < N; i++) buf[i] = Math.tanh(buf[i] * g * 1.2) / Math.tanh(1.2)

  // 尾部 1.5s 与头部交叉淡化 → 循环点听不出接缝
  const out = new Float32Array(N - F)
  for (let i = 0; i < N - F; i++) {
    if (i < F) {
      const a = i / F
      out[i] = buf[i] * a + buf[N - F + i] * (1 - a)
    } else {
      out[i] = buf[i]
    }
  }
  return out
}

function writeWav(file, samples) {
  const len = samples.length
  const buf = Buffer.alloc(44 + len * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + len * 2, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(len * 2, 40)
  for (let i = 0; i < len; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]))
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
}

const OUT = path.join(__dirname, '..', 'assets', 'audio-src')
fs.mkdirSync(OUT, { recursive: true })

// 文件名用英文：真机 InnerAudioContext 读中文名 cloud fileID 会 onError。
// 与 utils/sounds.js 的 TRACKS.file 逐字一致，上传云存储 audios/ 时直接拖这四个。
// wind 生成器复用给 wind 轨；droplets 用另一段噪声函数。
const jobs = [['rain', rain], ['bird', stream], ['wind', wind], ['droplets', droplets]]
jobs.forEach(([name, fn]) => {
  const s = finish(fn())
  writeWav(path.join(OUT, name + '.wav'), s)
  console.log(name + '.wav', (s.length / SR).toFixed(1) + 's', (fs.statSync(path.join(OUT, name + '.wav')).size / 1024).toFixed(0) + 'KB')
})
