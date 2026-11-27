/**
 * 改名前端测试：校验规则 + 本地 mock 持久化
 *
 * 两端各有一份 validateName（utils/naming.js 与 cloudfunctions/room/lib.js），
 * 这里除了测各自行为，还逐例比对结果，防止前端提示和后端拒绝漂移。
 *
 * 跑：node tools/rename-test.js
 */

const path = require('path')
const ROOT = path.join(__dirname, '..')

const storage = {}
global.wx = {
  getStorageSync: k => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : ''),
  setStorageSync: (k, v) => { storage[k] = JSON.parse(JSON.stringify(v)) },
  removeStorageSync: k => { delete storage[k] },
  getWindowInfo: () => ({ statusBarHeight: 20 }),
  setKeepScreenOn: () => {},
  vibrateShort: () => {},
  showToast: () => {}
}

const naming = require(path.join(ROOT, 'utils/naming.js'))
const cloudLib = require(path.join(ROOT, 'cloudfunctions/room/lib.js'))
const mock = require(path.join(ROOT, 'utils/mock.js'))

let ok = true
const ck = (c, msg, extra) => {
  console.log((c ? '  ✓ ' : '  ✗ ') + msg + (extra !== undefined ? '：' + JSON.stringify(extra) : ''))
  if (!c) ok = false
}

;(async () => {
  console.log('===== 1. 校验规则（前后端一致） =====')
  const cases = [
    ['青苔扫雪人', true, '合法中文'],
    [' 竹里客 ', true, '首尾空白自动去掉'],
    ['Lotus201', true, '字母数字可用'],
    ['一', false, '太短'],
    ['青苔扫雪人一二三四五六七八', false, '太长'],
    ['松下@客', false, '特殊字符'],
    ['禅意客', false, '禁用宗教字'],
    ['转运先生', false, '禁用词'],
    ['', false, '空花名']
  ]
  for (const [raw, want, label] of cases) {
    const a = naming.validateName(raw)
    const b = cloudLib.validateName(raw)
    ck(a.ok === want && b.ok === want && a.reason === b.reason,
      label, { front: a.reason, cloud: b.reason })
  }

  console.log('\n===== 2. 本地模式改名 =====')
  const first = await mock.localSnapshot()
  ck(first === null, '首次没有存档时不画假房间')

  const joined = await mock.joinRoom()
  // 本地快照有两个「self」：seats 里那条是座位（名字的真身），
  // snapshot.self 是统计对象。名字要看座位那条。
  const oldName = joined.seats.find(s => s.isSelf).name
  ck(!!oldName, '本地也有初始花名', oldName)

  const bad = await mock.rename('禅意客')
  ck(!bad.ok && bad.reason === 'banned', '非法名被本地拒绝', bad)
  ck(mock.localSnapshot().seats.find(s => s.isSelf).name === oldName, '拒绝后存档没变')

  const good = await mock.rename('青苔扫雪人')
  ck(good.ok && good.name === '青苔扫雪人', '本地改名成功', good)
  const after = await mock.localSnapshot()
  ck(after.seats.find(s => s.isSelf).name === '青苔扫雪人',
    '自己那一席也同步了名字', after.seats.find(s => s.isSelf).name)
  ck(after.self.name === '青苔扫雪人',
    '统计 self 也带上名字（与云端 selfSummary 同形状）', after.self.name)

  const dupName = after.seats.find(s => !s.isSelf).name
  const dup = await mock.rename(dupName)
  ck(!dup.ok && dup.reason === 'duplicate', '不能和屋里的道友重名', dup)

  const same = await mock.rename('青苔扫雪人')
  ck(same.ok && same.unchanged, '改成当前名字幂等', same)

  // 模拟重新进入：名字必须从 storage 读回来，不能只在内存里
  delete require.cache[require.resolve(path.join(ROOT, 'utils/mock.js'))]
  const mock2 = require(path.join(ROOT, 'utils/mock.js'))
  const reopened = await mock2.localSnapshot()
  ck(reopened && reopened.self.name === '青苔扫雪人', '重进页面后名字还在', reopened && reopened.self.name)

  console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
  process.exit(ok ? 0 : 1)
})().catch(e => {
  console.error('\n测试自身崩了：', e)
  process.exit(1)
})
