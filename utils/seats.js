/**
 * 坐席渲染层适配
 * ------------------------------------------------------------
 * 页面拿到的坐席数据可能来自：模拟后端、未来云函数、本地旧存档。
 * 字段缺失（缺 avatar、缺 halo、缺 row/col）不能让画面塌掉：
 *   - 缺 avatar  -> 文件名拼成 ".png"，图片 404，人就不见了
 *   - 缺 halo    -> opacity 失效变成 1，光环炸成一团黄色光晕
 *   - 缺 row/col -> left:NaN%，8 个人全叠在一个位置（看起来「只剩一个人」）
 * 所以这里统一收口：输出一定是 8 席、字段一定齐、头像一定是个合法文件名。
 *
 * 注意：**这里只给「文件名」，不给路径**。完整地址（云存储 fileID）
 * 在 utils/asset.wxs 里拼 —— 那是视图层的事，改了不重启也能生效。
 *
 * 另外 row/col 在这里算好，WXML 里直接 用 item.col * 25% 定位，
 * 不再在模板里写 index 算术（模板表达式出错时布局会整体塌成左上角一堆）。
 */

const { RULES } = require('./config')
const { AVATARS, randomName } = require('./naming')

const SLOTS = RULES.SEAT_COUNT      // 一间竹舍固定 8 席
const DEFAULT_AVATAR = '青年书生'
const DEFAULT_HALO = '0.24'
const COLS = 4                      // 一行 4 席

/** 头像只认素材目录里真实存在的 6 张，其余一律按位置取默认 */
function avatarOf(name, i) {
  return AVATARS.indexOf(name) >= 0 ? name : AVATARS[i % AVATARS.length]
}

/** 把一条坐席整理成渲染层可以直接用的形状，保证没有 undefined */
function normalizeSeat(raw, i) {
  const s = raw || {}
  const avatar = avatarOf(s.avatar, i) || DEFAULT_AVATAR
  const qi = Number(s.qi) || 0
  return {
    uid: s.uid || ('seat_' + i),
    name: s.name || '无名道友',
    // avatar 是「合法文件名」（不带扩展名、不带目录）：
    // WXML 拿它去 asset.wxs 拼完整地址，云存储换环境也不用动这里。
    avatar,
    isNpc: s.isSelf ? false : s.isNpc !== false,
    isSelf: !!s.isSelf,
    qi,
    rank: Number(s.rank) || 0,
    tag: s.tag || '静坐',
    halo: s.halo !== undefined && s.halo !== null && s.halo !== ''
      ? String(s.halo)
      : DEFAULT_HALO,
    medal: s.medal || '',
    // 倒计时相关：心跳靠 endAt（绝对毫秒时间点）推算，remainSec 只是兜底
    state: s.state || 'idle',                 // idle | burning | fell | away（暂离）
    away: !!s.away || s.state === 'away',     // 人不在、位置还给留着（不换道友、不赶人）
    endAt: Number(s.endAt) || 0,
    remainSec: Number(s.remainSec) || 0,
    totalSec: Number(s.totalSec) || 0,
    row: Math.floor(i / COLS),
    col: i % COLS
  }
}

/**
 * 补足 8 席。
 * 席位不够时补「系统道友」（PRD 里冷启动必须补位，且要有「道」标识）。
 * ghostCache 让补出来的道友在多次轮询之间保持不变，否则名字每 5 秒乱跳。
 *
 * @param {Array} list 后端返回的坐席
 * @param {Object} ghostCache 页面级缓存，按席位下标存补出来的道友
 */
function fillSeats(list, ghostCache) {
  const raw = Array.isArray(list) ? list : []
  const cache = ghostCache || {}
  const used = {}
  raw.forEach(s => { if (s && s.name) used[s.name] = true })

  const out = []
  for (let i = 0; i < SLOTS; i++) {
    if (raw[i]) {
      out.push(normalizeSeat(raw[i], i))
      continue
    }
    if (!cache[i]) {
      let name = randomName()
      let guard = 0
      while (used[name] && guard++ < 50) name = randomName()
      used[name] = true
      cache[i] = normalizeSeat({
        uid: 'ghost_' + i,
        name,
        isNpc: true,
        isSelf: false,
        tag: '静坐',
        halo: 0.2
      }, i)
    }
    out.push(cache[i])
  }
  return out
}

/**
 * 道友靠后（画面远排）、真人靠前（画面近排）—— 稳定排序，不改后端 slot。
 *
 * 排次按**观看者视角**数：屏幕下方、离我最近、人物最大的近排是「第一排」；
 * 屏幕上方、靠桌子、人物最小的远排是「第三排」。
 * 后端 slot 0..2 是远排，新来的真人拿到 slot 0 就被塞在第三排，
 * 屋里只有他一个真人时前两排全是道友，主视角反而缩在最后，很奇怪。
 *
 * 这里只调整**渲染次序**：真人在数组末尾 → slotOf 的 6/7 → 近排（第一排），
 * 道友顶到前面的远排/中排。每一轮排序只取决于真人集合，人没变时结果完全一致，
 * 所以四层 diff 的 uid 序列稳定，不会每 12 秒重建一次、头像乱闪。
 * 真人进出那一轮才会重排 —— 那一刻本来就有换人动画。
 */
function orderSeats(list) {
  const arr = Array.isArray(list) ? list : []
  const real = []
  const npc = []
  arr.forEach(s => {
    if (s && !s.isNpc) real.push(s)
    else npc.push(s)
  })
  return npc.concat(real)
}

module.exports = { SLOTS, normalizeSeat, fillSeats, orderSeats, DEFAULT_AVATAR }
