/**
 * 花名词库：地点 + 人物 两段拼接
 * 禁用字：佛、禅、功德、祈福、开光、善缘、居士、僧、寺、观、签、运、拜、香火
 */

const PLACES = [
  '终南', '寒江', '空山', '竹里', '溪畔', '松下', '云边', '石上',
  '篱下', '半山', '渡口', '青苔', '疏雨', '晚照', '秋声', '春涧',
  '南窗', '北窗', '檐下', '一苇', '苔痕', '野渡', '柳堤', '雨檐'
]

const TITLES = [
  '客', '书生', '茶客', '钓者', '隐者', '听风人', '观云人',
  '拾叶人', '煮茶人', '看竹人', '抄书人', '扫叶人', '独坐人', '晚归人'
]

const AVATARS = ['青年书生', '女书生', '隐士', '隐士1', '茶客', '茶童']

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)]
}

/** 随机生成一个花名，2~6 字 */
function randomName() {
  return pick(PLACES) + pick(TITLES)
}

/** 批量生成互不重复的花名 */
function randomNames(count) {
  const set = new Set()
  let guard = 0
  while (set.size < count && guard++ < 500) {
    set.add(randomName())
  }
  return Array.from(set)
}

/* ---------------- 自定义花名校验 ---------------- */
// 用户自己取的花名也要过这一关。云端 lib.js 里有一份完全相同的实现
// （由 tools/sync-cloud-lib.js 同步），前端校验只为即时反馈，最终以服务端为准。
const BANNED = [
  '佛', '禅', '功德', '祈福', '开光', '善缘', '居士', '僧', '寺',
  '签', '运', '拜', '香火', '开运', '转运', '算命', '大师', '活佛'
]
const MIN_LEN = 2
const MAX_LEN = 12

/** 校验自定义花名，返回 { ok, name, reason, text } */
function validateName(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'type', text: '花名得是文字' }
  const name = raw.trim().replace(/\s+/g, '')
  const len = Array.from(name).length
  if (len < MIN_LEN) return { ok: false, reason: 'short', text: '花名至少两个字' }
  if (len > MAX_LEN) return { ok: false, reason: 'long', text: '花名最多十二个字' }
  if (!/^[\u4e00-\u9fa5A-Za-z0-9]+$/.test(name)) {
    return { ok: false, reason: 'char', text: '花名只用汉字、字母和数字' }
  }
  const hit = BANNED.find(w => name.indexOf(w) >= 0)
  if (hit) return { ok: false, reason: 'banned', text: '这几个字用不得，换一个吧' }
  return { ok: true, name, reason: '', text: '' }
}

module.exports = {
  PLACES, TITLES, AVATARS, pick, randomName, randomNames,
  BANNED, MIN_LEN, MAX_LEN, validateName
}
