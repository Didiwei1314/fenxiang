/**
 * 悬浮快捷导航组件测试（不需要微信环境）
 * 覆盖：单入口不展开、主按钮即入口、点击直达；图标按 icon 映射生成；
 *       多入口才展开（角度/半径自动重算 3/4 个）、交错延迟方向相反、当前页不跳转。
 *
 * 跑法：node tools/radial-fab-test.js
 */
const fs = require('fs')
const path = require('path')
const root = path.join(__dirname, '..')

let ok = true
const ck = (c, m, e) => {
  console.log((c ? '  ✓ ' : '  ✗ ') + m + (e !== undefined ? '：' + JSON.stringify(e) : ''))
  if (!c) ok = false
}

let def = null
let launched = null
let vibrated = 0
global.wx = {
  vibrateShort: () => { vibrated++ },
  reLaunch: o => { launched = o.url }
}
global.Component = d => { def = d }

const src = fs.readFileSync(path.join(root, 'components/radial-fab/index.js'), 'utf8')
new Function('Component', 'wx', src)(global.Component, global.wx)

function makeInst(items, current) {
  const inst = Object.assign({}, def.methods, {
    data: { open: false, single: false, nodes: [], mainIcon: '', mainGlyph: '', items, current },
    setData(p) { Object.assign(this.data, p) },
    triggerEvent() {}
  })
  def.lifetimes.attached.call(inst)
  return inst
}

console.log('===== 1. 单入口（当前产品）：不展开，主按钮即入口 =====')
{
  const one = [{ key: 'mine', label: '我的', icon: 'user', url: '/pages/mine/mine' }]
  const p = makeInst(one, 'room')
  ck(p.data.single === true, '只有一个入口 → single=true', p.data.single)
  ck(p.data.nodes.length === 1, '仍算好 1 个节点供模板取名字', p.data.nodes.length)
  ck(p.data.mainIcon.indexOf('data:image/png;base64,') === 0, '主按钮拿到浅色 base64 PNG 图标', p.data.mainIcon.slice(0, 30))
  ck(p.data.mainGlyph === '', '有图标时不显示文字兜底', p.data.mainGlyph)

  ck(p.data.open === false, '默认不展开', p.data.open)
  p.onMainTap()
  ck(p.data.open === false, '单入口点主按钮不会展开', p.data.open)
  ck(vibrated === 1, '点主按钮轻振动一次', vibrated)

  // 旧的单字图标配置仍兼容
  const legacy = makeInst([{ key: 'mine', label: '我的', icon: '我', url: '/x' }], '')
  ck(legacy.data.mainIcon.indexOf('base64,') > 0, '旧配置 icon=我 仍能映射到图标', legacy.data.mainIcon.slice(0, 30))
  // 完全没配图标时退回文字
  const none = makeInst([{ key: 'x', label: 'X', url: '/x' }], '')
  ck(none.data.mainGlyph === '', '没配 icon 时兜底为空（不渲染坏图）', none.data.mainGlyph)
}

console.log('\n===== 2. 单入口跳转：点主按钮直达 =====')
{
  launched = null
  const p = makeInst([{ key: 'mine', label: '我的', icon: 'user', url: '/pages/mine/mine' }], 'room')
  p.onMainTap()
  ck(launched === '/pages/mine/mine', '从房间点主按钮 → 直达我的页', launched)

  launched = null
  const p2 = makeInst([{ key: 'room', label: '竹舍', icon: 'home', url: '/pages/room/room' }], 'mine')
  p2.onMainTap()
  ck(launched === '/pages/room/room', '从我的页点主按钮 → 直达竹舍', launched)

  launched = null
  const p3 = makeInst([{ key: 'mine', label: '我的', url: '/pages/mine/mine' }], 'mine')
  p3.onMainTap()
  ck(launched === null, '目标就是当前页时不重复跳转', launched)
}

console.log('\n===== 3. 多入口：才走展开，角度与半径自动重算 =====')
{
  const items = [0, 1, 2].map(i => ({ key: 'k' + i, label: '页' + i, icon: 'home', url: '/p' + i }))
  const p3 = makeInst(items, '')
  ck(p3.data.single === false, '3 入口 → single=false', p3.data.single)
  ck(p3.data.nodes.map(n => n.x + ',' + n.y).join('|') === '0,-200|-141,-141|-200,0',
    '3 入口按 0/45/90 分布，半径 200', p3.data.nodes.map(n => [n.x, n.y]))
  ck(p3.data.nodes[0].iconSrc.indexOf('base64,') > 0, '子按钮拿到深色图标', p3.data.nodes[0].iconSrc.slice(0, 30))
  ck(p3.data.nodes[2].delayOpen === 70, '第 3 个展开延迟 70ms', p3.data.nodes[2].delayOpen)
  ck(p3.data.nodes[0].delayClose === 40, '收起延迟反向（第 1 个最后收）', p3.data.nodes[0].delayClose)

  const before = p3.data.open
  p3.onMainTap()
  ck(p3.data.open === !before, '多入口点主按钮才切换展开态', [before, p3.data.open])

  launched = null
  p3.onPick({ currentTarget: { dataset: { i: 1 } } })
  ck(launched === '/p1', '点子按钮跳转对应页', launched)
  ck(p3.data.open === false, '点子按钮后收起', p3.data.open)

  const p4 = makeInst([0, 1, 2, 3].map(i => ({ key: 'k' + i })), '')
  ck(p4.data.nodes[0].y === '-230', '4 入口半径放大到 230rpx', p4.data.nodes[0].y)
  ck(p4.data.nodes.every(n => n.delayOpen >= 0), '4 入口交错延迟齐全', p4.data.nodes.map(n => n.delayOpen))
}

console.log(ok ? '\n全部通过 ✅' : '\n有失败 ❌')
process.exit(ok ? 0 : 1)
