/**
 * 全局配置：香型、文案、规则阈值
 * 改这里就能改玩法，不用满项目找魔法数字
 */

// 三种香型（燃香前可切换）
const INCENSE_TYPES = [
  { key: 'short', name: '短香', minutes: 15, qi: 60, desc: '碎片小憩' },
  { key: 'normal', name: '标准香', minutes: 25, qi: 100, desc: '默认' },
  { key: 'long', name: '长香', minutes: 45, qi: 180, desc: '深度自习' }
]

// 一次性订阅模板：公众平台「签到提醒」（thing1 = 活动名称，time48 = 结束时间）。
// 与 cloudfunctions/incense/index.js 的 REMIND_TPL 必须一致，改一处另一处也要改。
const SUBSCRIBE_TMPL_ID = 'RpS7PJgECfw7lAIdL2xsnh415rmWVengzaFm8Va_Ch4'

const RULES = {
  DEFAULT_TYPE_INDEX: 1,      // 默认选标准香
  DAILY_MINUTES_CAP: 150,     // 每日计入清气的专注分钟上限
  NO_RANK_HOUR: 22,           // 22:00 之后不计榜
  // 中途离开超过这么久、回来时香还亮着：轻轻说一句「风有点大」，不灭香、不清零。
  // 原来是「后台超过 5 秒算走神」，和「可以锁屏走开」直接矛盾 ——
  // 锁屏 25 分钟 = 1500 秒，听话的人反而全被判走神。
  ABSENCE_NOTICE_SECONDS: 180,
  SEAT_COUNT: 8,              // 一间竹舍 8 人
  STICK_FULL_HEIGHT: 285      // 线香满长（rpx），用于按剩余时间等比缩放
}

const TEXT = {
  idleBtn: '点一炷香，慢慢来',
  // 焚香中这里不是按钮，是一句指引。上面已经写着「焚香中」，别再重复一次「香燃着」。
  // （原来是「放下手机」，看着像该点、点了只回一句「香还燃着」，等于没说）
  waitBtn: '可以锁屏走开',
  doneBtn: '再点一炷',
  idleHint: '不点也行，看会儿竹子',
  done: '一炷清欢，茶也正好',
  fallFirst: '风有点大，香还亮着',
  capReached: '今日已经足够，去喝杯水吧',
  night: '夜深了，明天再卷也不迟',
  nightNoRank: '夜深了，这炷不入榜',
  resumedElsewhere: '香已在别处点着，接着烧就好',
  // 燃尽提示音没传上云端文件时的占位反馈（c.mp3 传上去后这里就不弹了）
  remindDone: '这一炷香燃尽了，起身活动一下',
  empty: '道友们还在路上，先坐着',
  offline: '云深不知处，稍后再试',
  reportTitle: '昨日竹舍小札',
  reportFooter: '今日闲坐，也是好日子',
  reportFooterDone: '明日再会',
  reportNone: '昨日闲坐，也是好日子。'
}

// 今日闲语（MVP 只备 20 条，够轮换）
const IDLE_WORDS = [
  '今日宜：喝水、散步、不回消息。',
  '坐久了，起来看看窗外。',
  '立冬了，给自己加件衣服。',
  '慢一点也没关系。',
  '一杯茶凉了，就再泡一杯。',
  '今天不必赢过谁。',
  '把手机放下，世界不会塌。',
  '记得吃早饭。',
  '心里乱的时候，先扫地。',
  '竹子长得很慢，但它一直在长。',
  '不必把所有事都做完。',
  '抬头看看天，云在动。',
  '困了就睡，明天再说。',
  '雨天适合发呆。',
  '你今天已经很好了。',
  '慢慢呼吸，别急。',
  '给窗台上的植物浇点水。',
  '沉默也是一种回答。',
  '走路的时候别低头看手机。',
  '今天的风，是往南吹的。'
]

module.exports = { INCENSE_TYPES, RULES, TEXT, IDLE_WORDS, SUBSCRIBE_TMPL_ID }
