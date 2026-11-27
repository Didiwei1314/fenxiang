/**
 * 素材预处理：裁掉透明留白 + 等比缩小 + 压缩
 * 用法：
 *   node tools/prepare-assets.js        全部处理
 *   node tools/prepare-assets.js bg     只处理背景（换了背景图时用这个，几秒完事）
 * 输出：assets/dist/
 */
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const SRC = path.join(__dirname, '..', 'assets')
const OUT = path.join(SRC, 'dist')
fs.mkdirSync(OUT, { recursive: true })

// ---------- 背景参数 ----------
// 换背景时只改这两行：源文件名、底部要裁掉多少像素（「豆包 AI 生成」水印）
const BG_SRC = 'bg-1.png'
const BG_CROP_BOTTOM = 78
const BG_WIDTH = 828

const ONLY_BG = process.argv[2] === 'bg'

/* ---------- PNG 解码 ---------- */
function decodePng(buf) {
  let pos = 8
  let w = 0, h = 0, ct = 0, bd = 0
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.slice(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4)
      bd = data[8]; ct = data[9]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bd !== 8) throw new Error('仅支持 8bit')
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0
  if (!bpp) throw new Error('仅支持 RGB/RGBA，当前 colortype=' + ct)
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = w * bpp
  const out = Buffer.alloc(h * stride)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]
    const line = raw.slice(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    const cur = Buffer.from(line)
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      let v = cur[i]
      if (f === 1) v += a
      else if (f === 2) v += b
      else if (f === 3) v += (a + b) >> 1
      else if (f === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
      }
      cur[i] = v & 0xff
    }
    cur.copy(out, y * stride)
    prev = cur
  }
  // 统一转 RGBA
  if (bpp === 4) return { w, h, data: out, bpp: 4 }
  const rgba = Buffer.alloc(w * h * 4)
  for (let i = 0, j = 0; i < out.length; i += 3, j += 4) {
    rgba[j] = out[i]; rgba[j + 1] = out[i + 1]; rgba[j + 2] = out[i + 2]; rgba[j + 3] = 255
  }
  return { w, h, data: rgba, bpp: 4 }
}

/* ---------- PNG 编码 ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()
function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
function encodePng(w, h, rgba) {
  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/* ---------- 工具 ---------- */
function alphaBBox(img, threshold = 6) {
  const { w, h, data } = img
  let minX = w, minY = h, maxX = -1, maxY = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > threshold) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  return { minX, minY, maxX, maxY }
}

function crop(img, x, y, cw, ch) {
  const out = Buffer.alloc(cw * ch * 4)
  for (let r = 0; r < ch; r++) {
    img.data.copy(out, r * cw * 4, ((y + r) * img.w + x) * 4, ((y + r) * img.w + x + cw) * 4)
  }
  return { w: cw, h: ch, data: out, bpp: 4 }
}

/** 面积平均缩放（alpha 加权，避免白/黑边） */
function resize(img, nw, nh) {
  const { w, h, data } = img
  const out = Buffer.alloc(nw * nh * 4)
  const sx = w / nw, sy = h / nh
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.min(h, Math.ceil((y + 1) * sy))
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.min(w, Math.ceil((x + 1) * sx))
      let r = 0, g = 0, b = 0, a = 0, n = 0
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * w + xx) * 4
          const al = data[i + 3]
          const f = al / 255
          r += data[i] * f; g += data[i + 1] * f; b += data[i + 2] * f
          a += al; n++
        }
      }
      const o = (y * nw + x) * 4
      const aw = a / 255
      out[o] = aw > 0 ? Math.round(r / aw) : 0
      out[o + 1] = aw > 0 ? Math.round(g / aw) : 0
      out[o + 2] = aw > 0 ? Math.round(b / aw) : 0
      out[o + 3] = n ? Math.round(a / n) : 0
    }
  }
  return { w: nw, h: nh, data: out, bpp: 4 }
}

/** 放进正方形透明画布，底部对齐 */
function padSquare(img, size, bottomPad) {
  const out = Buffer.alloc(size * size * 4)
  const ox = Math.round((size - img.w) / 2)
  const oy = size - img.h - bottomPad
  for (let y = 0; y < img.h; y++) {
    const ty = y + oy
    if (ty < 0 || ty >= size) continue
    img.data.copy(out, (ty * size + ox) * 4, y * img.w * 4, (y + 1) * img.w * 4)
  }
  return { w: size, h: size, data: out, bpp: 4 }
}

function fit(src, maxDim) {
  const s = Math.min(1, maxDim / Math.max(src.w, src.h))
  return resize(src, Math.max(1, Math.round(src.w * s)), Math.max(1, Math.round(src.h * s)))
}

function savePng(name, img) {
  fs.writeFileSync(path.join(OUT, name), encodePng(img.w, img.h, img.data))
  console.log('  ✔', name, `${img.w}x${img.h}`, (fs.statSync(path.join(OUT, name)).size / 1024).toFixed(0) + 'KB')
}

/**
 * 抹掉香炉原图里那根「已经烧了一半的红香」
 * 不清掉的话，会和程序绘制的线香叠在一起出现重影
 */
function eraseRedIncense(img) {
  const { w, h, data } = img
  const isRed = i => {
    const r = data[i], g = data[i + 1], b = data[i + 2]
    return r - g > 9 && r - b > 9 && r > 55
  }
  // 采样香灰底色（未被红色污染的像素）
  let sr = 0, sg = 0, sb = 0, n = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 200 && !isRed(i)) { sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; n++ }
  }
  const ash = n ? [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)] : [232, 229, 222]

  const marks = []
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 100 && isRed(i)) marks.push(i)
  }
  // 用「同一列上方最近的香灰像素」填充，保住原有的明暗与颗粒感
  const W = img.w
  marks.forEach(i => {
    const idx = i / 4
    const x = idx % W
    const y0 = Math.floor(idx / W)
    let src = -1
    for (let dy = 1; dy <= 16 && src < 0; dy++) {
      const ny = y0 - dy
      if (ny < 0) break
      const ni = (ny * W + x) * 4
      if (data[ni + 3] > 100 && !isRed(ni)) src = ni
    }
    if (src < 0) src = ((y0 * W + Math.max(0, x - 8)) * 4)
    data[i] = data[src]
    data[i + 1] = data[src + 1]
    data[i + 2] = data[src + 2]
  })
  console.log('  · 抹除红香像素', marks.length, '个，香灰底色', ash.join(','))
  return img
}

/* ---------- 执行 ---------- */
const report = []

// 1. 背景：裁掉底部「豆包 AI 生成」水印，缩到宽 828，转 JPG 省体积
{
  console.log('[背景] 源文件', BG_SRC, '· 裁底', BG_CROP_BOTTOM, 'px')
  const src = decodePng(fs.readFileSync(path.join(SRC, BG_SRC)))
  const c = crop(src, 0, 0, src.w, src.h - BG_CROP_BOTTOM)
  const nw = BG_WIDTH
  const r = resize(c, nw, Math.round(c.h * nw / c.w))
  savePng('bg.png', r)
  report.push({ file: 'bg.png', w: r.w, h: r.h })
  // PNG 太大，转成 JPG（背景不需要透明）
  require('child_process').execFileSync('sips', [
    '-s', 'format', 'jpeg', '-s', 'formatOptions', '88',
    path.join(OUT, 'bg.png'), '--out', path.join(OUT, 'bg.jpg')
  ], { stdio: 'ignore' })
  fs.unlinkSync(path.join(OUT, 'bg.png'))
  console.log('  ✔ bg.jpg', r.w + 'x' + r.h,
    (fs.statSync(path.join(OUT, 'bg.jpg')).size / 1024).toFixed(0) + 'KB')
}

if (!ONLY_BG) {
// 以下为器物与角色，换背景时不需要重跑

// 2. 需要抠图的物件：裁透明留白后缩放
const objects = [
  { src: '香炉.png', out: '香炉.png', max: 560, pad: 0 },
  { src: '香.png', out: '香.png', max: 900, pad: 0 },
  { src: '坐垫.png', out: '坐垫.png', max: 340, pad: 0 },
]
console.log('[器物]')
for (const o of objects) {
  const img = decodePng(fs.readFileSync(path.join(SRC, o.src)))
  const bb = alphaBBox(img)
  const pad = 2
  const x = Math.max(0, bb.minX - pad), y = Math.max(0, bb.minY - pad)
  const w = Math.min(img.w - x, bb.maxX - bb.minX + 1 + pad * 2)
  const h = Math.min(img.h - y, bb.maxY - bb.minY + 1 + pad * 2)
  const r = fit(crop(img, x, y, w, h), o.max)
  // 香炉里那根画死的红香必须清掉，否则和程序画的线香重影
  if (o.src === '香炉.png') eraseRedIncense(r)
  savePng(o.out, r)
  report.push({ file: o.out, w: r.w, h: r.h })
}

// 3. 角色：裁留白 → 等比缩到高 300 → 放进 320 正方形、底部对齐
const chars = ['青年书生', '女书生', '隐士', '隐士1', '茶客', '茶童']
console.log('[角色]')
for (const name of chars) {
  const img = decodePng(fs.readFileSync(path.join(SRC, name + '.png')))
  const bb = alphaBBox(img)
  const pad = 2
  const x = Math.max(0, bb.minX - pad), y = Math.max(0, bb.minY - pad)
  const w = Math.min(img.w - x, bb.maxX - bb.minX + 1 + pad * 2)
  const h = Math.min(img.h - y, bb.maxY - bb.minY + 1 + pad * 2)
  const c = crop(img, x, y, w, h)
  const s = 296 / c.h
  const scaled = resize(c, Math.round(c.w * s), 296)
  const sq = padSquare(scaled, 320, 12)
  savePng(name + '.png', sq)
  report.push({ file: name + '.png', w: 320, h: 320 })
}

console.log('\n[汇总]')
let total = 0
for (const f of fs.readdirSync(OUT)) total += fs.statSync(path.join(OUT, f)).size
console.log('输出文件数:', fs.readdirSync(OUT).length, ' 总体积:', (total / 1024 / 1024).toFixed(2) + 'MB')
console.log('原始体积:', (fs.readdirSync(SRC).filter(x => x.endsWith('.png'))
  .reduce((s, f) => s + fs.statSync(path.join(SRC, f)).size, 0) / 1024 / 1024).toFixed(2) + 'MB')

} // if (!ONLY_BG)
