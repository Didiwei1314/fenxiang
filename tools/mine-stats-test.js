/**
 * 验证「我的」页清气取数：
 *  1) 云端快照 self.dailyQi/totalQi（房间页写进 globalData）
 *  2) 没有快照时由 getReport 的 todayQi/totalQi 兜底
 *  3) 本地 mock 老快照只有 self.qi 时兼容
 */
const assert = require('assert')
const Module = require('module')
const path = require('path')

let fakeSnap = null
let fakeReport = null
let localSnap = null

const fakeApi = {
  localSnapshot: () => localSnap,
  getReport: () => Promise.resolve(fakeReport)
}
const fakeSeats = { fillSeats: () => [] }

global.wx = { getWindowInfo: () => ({ statusBarHeight: 20 }) }
global.getApp = () => ({ globalData: { roomSnapshot: fakeSnap } })

let pageDef = null
global.Page = def => { pageDef = def }

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '../../utils/api') return fakeApi
  if (request === '../../utils/seats') return fakeSeats
  return origLoad.call(this, request, parent, isMain)
}

require(path.join(__dirname, '..', 'pages/mine/mine.js'))

function makePage() {
  const p = Object.assign({}, pageDef)
  p.data = Object.assign({}, pageDef.data)
  p.setData = function (patch) { Object.assign(this.data, patch) }
  return p
}

async function run() {
  // 1. 云端模式：本地快照为 null，房间页把云端快照挂到 globalData
  fakeSnap = {
    roomId: 108,
    self: { dailyQi: 123, totalQi: 456, minutes: 7 },
    seats: [{ uid: 'self', isSelf: true, qi: 123 }]
  }
  localSnap = null
  let p = makePage()
  p.loadSelf()
  assert.strictEqual(p.data.qi, 123, '当前清气应取 self.dailyQi')
  assert.strictEqual(p.data.totalQi, 456, '累计清气应取 self.totalQi')
  assert.strictEqual(p.data.todayMinutes, 7)
  console.log('  ✓ 云端快照取 self.dailyQi / totalQi')

  // 2. 没进过房间：快照空，小札现查 users 表兜底
  fakeSnap = null
  fakeReport = { rank: 1, seats: 1, sticks: 2, todayQi: 80, totalQi: 300, todayMinutes: 12, yesterdayMinutes: 20 }
  p = makePage()
  p.loadSelf()
  assert.strictEqual(p.data.qi, 0, '没快照时先显示 0')
  await p.loadReport()
  assert.strictEqual(p.data.qi, 80, '小札回来后当前清气应补上')
  assert.strictEqual(p.data.totalQi, 300, '小札回来后累计清气应补上')
  console.log('  ✓ 无快照时由 getReport 兜底')

  // 3. 本地 mock 老快照：self 里只有 qi
  fakeSnap = { roomId: 108, self: { qi: 88 }, seats: [] }
  fakeReport = null
  p = makePage()
  p.loadSelf()
  assert.strictEqual(p.data.qi, 88, '老 mock 用 self.qi 兜底')
  assert.strictEqual(p.data.totalQi, 0)
  console.log('  ✓ 本地 mock 只有 qi 时兼容')

  console.log('\n我的页统计测试全部通过 ✅')
}

run().catch(e => { console.error(e); process.exit(1) })
