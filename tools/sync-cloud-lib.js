/**
 * 把 cloudfunctions/room/lib.js 同步到其他云函数目录。
 *
 * 微信云函数上传时只带自己目录，不能 require 隔壁函数，所以只能各存一份。
 * 但「各存一份」不等于「各自维护」：这里以 room/lib.js 为唯一来源，
 * 改完跑一次 `node tools/sync-cloud-lib.js`，再跑 `node tools/cloud-lib-test.js`
 * 校验三份完全一致（md5 相同），防止手改其中一份导致规则漂移。
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const ROOT = path.join(__dirname, '..', 'cloudfunctions')
const SRC = path.join(ROOT, 'room', 'lib.js')
const TARGETS = ['incense', 'settle']

if (!fs.existsSync(SRC)) {
  console.error('找不到源文件：' + SRC)
  process.exit(1)
}

const src = fs.readFileSync(SRC)

TARGETS.forEach(name => {
  const dir = path.join(ROOT, name)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const dst = path.join(dir, 'lib.js')
  fs.writeFileSync(dst, src)
  console.log('同步 → ' + path.relative(process.cwd(), dst))
})

const md5 = buf => crypto.createHash('md5').update(buf).digest('hex')
console.log('\nroom/lib.js md5 = ' + md5(src))
TARGETS.forEach(n => {
  const p = path.join(ROOT, n, 'lib.js')
  console.log(n + '/lib.js md5 = ' + md5(fs.readFileSync(p)))
})
