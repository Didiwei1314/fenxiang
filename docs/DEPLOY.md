# 部署手册（微信云开发）

> 代码已经写完了，这一份是「怎么让它真的跑起来 + 怎么确认它跑对了」。
> 全程在微信开发者工具里点，不需要命令行部署。

---

## 0. 一条命令先自检

部署前先确认代码本身是好的（不连云、纯本地，几秒跑完）：

```bash
node tools/cloud-lib-test.js   # 纯逻辑：快照形状 / NPC 纯函数 / 时区 / 与前端配置一致
node tools/cloud-e2e.js        # 三个云函数全流程：占座 / 点香 / 结算 / 防作弊 / 跨天 / 定时
node tools/api-test.js         # 接口层：双通道 + 三档降级
```

三个都应该是 `全部通过 ✅`。如果 e2e 挂了，先别部署 —— 它用的是内存数据库跑真代码，
挂了说明逻辑有问题，不是环境问题。

---

## 1. 先让 IDE 认到环境（cloudfunctionRoot 报错就卡在这）

打开项目先弹这个：

> 请在编辑器云函数根目录（cloudfunctionRoot）选择一个云环境

原因：`project.config.json` 里声明了 `cloudfunctionRoot: "cloudfunctions/"`，
但「这个目录对应哪个云环境」是开发者工具的**本地绑定**，存在工具自己的设置里，不在项目文件里。
所以换电脑、换登录账号、重新 clone 项目，都得重新绑一次 —— 这不是代码写错了。

**操作（30 秒）**

1. 左侧资源管理器找到 `cloudfunctions` 目录，名字后面应该有个云朵图标。
2. **右键这个目录 → 「选择云环境」（部分版本叫「切换云环境」）→ 选你的环境。**
3. 选完图标变成实心，再右键 `room` / `incense` / `settle` 才会出现「上传并部署」。

**三种异常**

| 现象 | 原因 | 处理 |
|---|---|---|
| 右键没有「选择云环境」 | 工具还没把它认成云函数根目录 | 关闭项目重新打开（重读 project.config.json）；还不行确认 `cloudfunctionRoot` 这行末尾带 `/` |
| 环境列表是空的 | 当前 AppID 没开通云开发，或没建环境 | 点顶部「云开发」→ 开通 → 建环境，回来再右键 |
| 选完能上传，但真机报 env not found | `utils/env.js` 的 `ENV_ID` 和这里选的不是同一个 | 云开发控制台 → 设置 → 环境 ID，复制粘贴，一字不差 |

**「选环境」和「填 ENV_ID」是两件事，都得做：**

- 选环境 → 工具知道 `cloudfunctions/` 该传到哪；
- `ENV_ID` → 小程序运行时知道该调哪。

只做前一步：能上传，但真机调不通，`utils/api.js` 会静默降级到本地 mock ——
**看起来能用，其实一个字节都没上云**（这是最容易自欺的一种"通了"）。
只做后一步：本地能跑，但右键上传时一直弹这个错。

**怎么确认自己真的在云上**：编译后打开 Console，执行

```js
getApp().globalData.api.status()
// { mode: 'cloud', degraded: false, envId: 'pro-xxx', cloudInited: true, cloudReady: true }
```

`mode` 是 `mock` 就说明还在本地（`degraded: true` = 调过云但失败了，Console 里往上翻有 `[api] 云函数不可用` 的 warn 和原始错误）。
这一步别省 —— 降级是静默的，页面在本地也照样能玩。

> 暂时不想配云？把 `project.config.json` 里 `"cloudfunctionRoot": "cloudfunctions/"` 这一行删掉，
> 就不再弹窗、页面照常跑（纯本地模拟）。代价是不能上传云函数，配好了再加回来。

---

## 2. 填环境 ID（只有两处要改）

云开发控制台 → 设置 → 环境 ID，形如 `cloud1-2gabcd3ef4567890`，填进：

```js
// utils/env.js
module.exports = {
  ENV_ID: 'cloud1-2gabcd3ef4567890',
  ...
}
```

**留空 = 纯本地模拟**：数据走 `utils/mock.js`，页面照常能玩。
但**插画不会显示** —— 静态图只在云存储里，代码包里一张都没有。

### 2.1 静态图的 fileID 前缀

`<image src>` 用的是云存储 fileID，前缀写死在 `utils/asset.wxs`：

```js
// utils/asset.wxs
var BASE = 'cloud://pro-d4gdiarzcb79b2ffd.7072-pro-d4gdiarzcb79b2ffd-1256112717/images/'
```

填法：控制台 → 存储 → 随便点一张图 → 复制 fileID，形如
`cloud://<env>.<env>-<数字>/images/bg.jpg`，**去掉末尾文件名、保留 `/`**。

换环境时这行必须跟着换，否则图全白（`<image>` 不会报错，只是不显示）。

要求：

| 项 | 值 | 说明 |
|---|---|---|
| 目录 | `images/` | 所有图平铺在这一层，不再分子目录 |
| 文件名 | `bg.jpg`、`香.png`、`香炉.png`、`坐垫.png`、6 张头像 | 见下 |
| 权限 | 所有用户可读 | 默认就是；不要改成"仅创建者可读"，否则别人看不到图 |

10 个文件（文件名必须一模一样，大小写敏感）：

```
images/bg.jpg
images/香.png      images/香炉.png    images/坐垫.png
images/青年书生.png  images/女书生.png   images/隐士.png
images/隐士1.png    images/茶客.png    images/茶童.png
```

文件名对不上时，只需改 WXML 里 `asset.file('xxx.png')` 那 4 处字面量（头像名来自 `utils/naming.js` 的 `AVATARS`），
不用动其它地方。

### 2.2 环境声（白噪音）

**音频已经打进代码包，这是主路径；云存储只是回退。**

线上出过一次「所有音轨都拉不到」：文件、名字、权限、fileID 全对，但客户端读不到存储，
于是 10 条音轨一起哑。包内音频把这条链路整个绕开——播放不依赖网络，也不依赖存储权限。

```
audio/rain.mp3  audio/bird.mp3  …  audio/chime.mp3     ← 打包进小程序，共 11 个
assets/audio-src-pack/<key>.mp3                          ← 源文件（不进 git、也不进包）
```

- **生成**：把源音频按 `TRACKS` 的 key 命名放进 `assets/audio-src-pack/`，跑
  `node tools/pack-audio.js`，产物落在 `audio/`。
- **规格**：单声道 24kHz mp3、40kbps（提示音 64kbps），24 秒循环 + 0.8 秒首尾交叉淡化
  （短于 24 秒的保持原长）。**全部 11 条合计约 1.05MB**，主包代码只有 0.3MB，2MB 以内还有余量。
- **为什么不能放 `assets/`**：`project.config.json` 里 `assets/**` 是整体排除的，放那儿不会进包。
- **换音频**：重新 pack 之后把 `utils/sounds.js` 的 `PACK_VER` 加 1。老用户机器上
  `USER_DATA_PATH/amb<VER>/` 那份副本会因此作废、重新释放，否则会一直播旧的。
- **运行方式**：首次用到某条音轨时，用 `FileSystemManager` 从包内读出来写进
  `USER_DATA_PATH`，之后播 `wxfile://` 本地路径。逐条懒复制，不卡首屏。
- **回退**：包内没有这条（只打了部分音频）时，自动走下面的云端下载，行为与以前完全一致。

#### 回退：云存储（旧方案，仍然可用）

音轨放云存储，**和图片同一个根**、单独一个 `audios/` 目录（复数，云端实际就是这个）：

```
audios/rain.mp3   audios/bird.mp3       audios/stream.mp3
audios/howling-wind.mp3   audios/droplets.mp3   audios/underwater.mp3
```

**用 mp3，不要传 wav**。wav 未压缩，24 秒单声道也要 5~11MB：
首次播放要等下载，iOS 解码器还常因采样率/位深不标准报错（表现为 `-7072` 一类）。
mp3 单声道 64kbps 同样 24 秒只有 ~190KB，微信全平台原生支持最稳。
`TRACKS` 里只有 mp3，没有旧 wav 兜底。

**文件名用英文，不要中文**：带中文名的地址在真机会 `onError`，模拟器却能容忍——踩过。

**必须先下载到本地再播，不能把 fileID 直接当 src**：iOS 真机上 fileID 直连必然报
`operateAudio:fail audioInstance is not set`(-1)，而开发者工具和安卓都正常（社区确认的
微信 iOS 客户端限制）。`sounds.js` 用 `wx.cloud.downloadFile` 把 mp3 下到本地临时文件
（`wxfile://...`），InnerAudioContext 播本地路径——这就是 web `<audio>` 那种普通文件路径，
没有协议/编码/签名问题，各端一致（`sound-test` 第 13 组）。

**预热在点击前做**：`init()` 就把**音轨表里的全部音轨**下载好（`warmFile`，每条 ~190KB），
并用 `wx.cloud.getTempFileURL` 换好 https 备用（`warmUrl`）。全部预下是为了切轨时新轨也已就位
——只下当前那条的话，切轨瞬间新轨还在下载，就会退回 https/fileID，而 fileID 直连正是 iOS 报错的根源。
用户点的时候文件已在本地，点击只做同步的 `set src` + `play()`（iOS 只认同步调用栈里的 play，
塞进异步回调会被吞）。本地临时文件在小程序重启后会失效，`init()` 每次进页面都会重新下。

**兜底链：本地文件 → https → fileID**。下载不可用时用 https（`onError` 记下
`prefer='https'` 重新预热）；https 也失败才最后试 fileID（模拟器能读）；fileID 失败
（iOS 必然）再切回本地/https。一条路不通自动换下一条，代码里没有平台分支（`sound-test` 第 10 组）。

**全平台一套实现，不再按平台打补丁**：统一原生 `wx.createInnerAudioContext()`，
不传 `useWebAudioImplement`（WebAudio 只适合短音效，开发者工具里还不解码云端音频）。
iOS / 安卓 / 鸿蒙(`ohos`, `ohos_pc`) / 模拟器 / PC 微信走同一条路径（`sound-test` 第 12 组逐个验）。

**换轨用两个实例交替**：新实例同步 `play()`、旧实例 `pause()`，**从不 `stop()`**。
同一实例 `stop→play` 会触发 iOS `-11850「操作已停止」`（常带 `errCode:10002`，
极易误判成文件找不到）。两个实例轮流用，每个实例的生命周期里都没有这个接续，
`-11850` 从根上不再产生；残留的误报仍静默等 `onPlay` 判定（`sound-test` 第 11 组）。

排查：若某端没声，看 Console `[sound] onError code= … msg= … src= …` 这一整行。
**别信 toast 里的数字**：那是从错误文本抓的，曾把云环境 ID 里的 `7072` 当成错误码。
以 `code` 和 `msg` 为准；`msg` 里 decode / network / invalid src 分别对应格式、网络、路径。

- 规格：mp3、单声道、22.05kHz、64kbps，**24 秒一段，首尾做了 1.5 秒交叉淡化**
  （换成真实录音也要按这个做，否则循环点会「咔」一下）
- 想换音色：文件名保持一致就能直接覆盖；加减音轨要同步改 `TRACKS` 并把文件上传/删除
- 前缀写在 `utils/sounds.js` 的 `ROOT`（不是 `asset.wxs`），换环境两处都要改 ——
  `tools/sound-test.js` 有一条断言专门守着「图片前缀必须以声音前缀开头」，改漏一处就会红

真机再报加载失败时：看 Console 里 `[sound] onError code= … msg= … src= …` 这一整行，
拿它跟云存储实际文件比对，别猜。要重新生成占位音：`node tools/gen-ambient.js` 产出 WAV，
再转成 mp3（`TRACKS.file` 已经是 `.mp3`，不用再改），上传到 `audios/` 对应英文名。

#### 存储自检：图能显示、音频全挂时先跑这个

早先「十轨全哑」只留了一句「存储读不到」，因为代码没读 `getTempFileURL` 每个文件自己的
`status`，`downloadFile` 的 `errCode` 也没打出来 —— 结论只能靠猜。`utils/cloudcheck.js`
把这件事一次说清：同一环境里放**一张对照图**和**十条音轨**一起测，一次运行输出
每条的 `status` / `errmsg`、真正下载的 `errCode`，并给一句判定。

跑法（开发者工具或真机 vConsole）：

```js
getApp().globalData.cloudcheck.run()
```

也可以什么都不做：云端取音频失败时 `sounds.js` 会自动跑一次（整会话一次），
报告直接进 Console，前缀 `[cloud-check]`。

判定表：

| verdict | 含义 | 下一步 |
|---|---|---|
| `ENV_MISMATCH` | fileID 里的环境段 ≠ `utils/env.js` 的 `ENV_ID` | 文件传错环境了：传到 `ENV_ID` 那个环境，或把 `ROOT`/`BASE` 改成文件所在环境 |
| `STORAGE_UNREADABLE` | **连对照图都换不到地址** | 不是音频问题：查存储权限是否「所有用户可读」、云环境是否正常、网络是否通 |
| `AUDIO_PATH_WRONG` | 图通、十条音频全失败 | 路径/文件名：`audios/`（复数）、大小写、后缀 `.mp3`、`TRACKS.file` 与云端逐一对应（含 `howling-wind.mp3`） |
| `AUDIO_PARTIAL` | 部分失败 | 看 errmsg 里 `not exist` 的那几条，改文件名 |
| `STORAGE_OK` | 全部 fileID 都能换地址 | 存储这层没问题，去查下载/播放那一环（并发、临时地址过期、iOS 不认 fileID 直连） |

「图能显示、音频全挂」在判定上只会是 `AUDIO_PATH_WRONG` 或 `AUDIO_PARTIAL`：
`<image>` 和 `downloadFile` 用的是同一个存储读权限，图片能出来，就说明**不是权限问题**。


---

### 2.3 燃尽提醒（订阅消息 + 提示音）

**链路**：点香按钮的同步调用栈里请求一次性订阅授权 → 授权成功把 `startAt` 上报给
`incense` 的 `remind` 动作 → `notifyDue` 每分钟扫刚燃尽的炷 → 前台只写去重标记、
后台发一条订阅消息。去重键是 `user.notifiedStartAt`，同一炷只提醒一次。

**提示音用真 mp3**：进页面时 `warmChime()` 把云存储 `audios/chime.mp3` 预下载到
本地临时文件，燃尽时 `InnerAudioContext` 播本地路径 —— 和循环白噪音同一套方案，
绝不用 fileID 直连（真机会静默报 -1 `audioInstance is not set`）。下载失败或文件
没传时自动退回 WebAudio 合成的「叮咚」兜底，不会两头都哑。播放点在
`finishIncense()`（按 endAt 去重），不再用 setTimeout —— 收香逻辑会把没到点的
定时器清掉，这就是早先"结束没声音"的根因。

把 1~2 秒短 mp3 传到云存储 `audios/chime.mp3` 即可换成真声（英文名，不要改代码）。
下载在进页面和每次点香时各试一次（失败能重试），燃尽时只做同步播放。
**真机排查**： Console 里打 `require('/utils/sounds').chimeStatus()`，看 `local` 有没有
拿到 `wxfile://` 路径、`downloading` 是不是 false；播放时看 `[chime]` 前缀日志，
会明确写出走真 mp3 / 合成兜底 / 振动。底部选曲 popup 里有「燃尽提醒音」开关，
关掉后只走订阅消息。

**前台心跳不能省**：页面 `onShow` 后每 30 秒上报一次 `presence(true)`，`onHide` 报 false。
只在 `onShow` 报一次的话，25 分钟的香燃尽时那条记录早过期，后台会误判成「不在前台」
而多推一条，和本地提示音撞成两声。

**心跳按小程序版本分开存**：上报带 `miniprogramState`，落在 `users.presence.<state>`
（developer/trial/formal 各一份）；判定时只读这炷香授权时那个版本。模拟器和真机常登
同一个微信号（同一 openid），若共用一个 `foreground` 字段，模拟器持续报前台会把
已关掉微信的真机盖成「在前台」，推送被吞去等本地提示音 —— 结果两头都没有。
老数据里没有 `presence` 字段的，一律判后台（宁可多推一条）。调试时记得**关掉模拟器**
再用真机测，避免同一 openid 在两处点香覆盖 `remindStartAt`。

## 3. 建两个集合

云开发控制台 → 数据库 → 新建集合：

| 集合 | 说明 |
|---|---|
| `users` | 一人一档，`_id` 就是 openid |
| `rooms` | 一间一天一档，`_id` 是 `2026-11-24#1` |

**权限必须设为「所有用户不可读写」**（不是"仅创建者可读写"）。

客户端直连数据库 = 把 `qi` 交给用户改。所有读写都必须经过云函数，
云函数用的是管理员权限，不受这条限制。

### 索引（一条）

`rooms` 集合 → 索引管理 → 新建：

| 字段 | 类型 | 排序 |
|---|---|---|
| `date` | string | 升序 |
| `no` | number | 升序 |

**复合索引，不是两个单列索引。** `settle` 的查询是 `where({date}).orderBy('no')`，
没有这条索引在数据量上来后会超时。

---

## 4. 上传三个云函数

开发者工具左侧 → `cloudfunctions` 目录，对每个函数右键 →
**「上传并部署：云端安装依赖」**（三个都要，缺一个就是半瘫）：

| 函数 | 作用 | 何时被调 |
|---|---|---|
| `room` | 进房、占座、拉快照 | 进页面、轮询 |
| `incense` | 点香、收香、算清气、补结算 | 点香 / 香烧完（推送后当场结算）/ 每 30 分钟兜底 |
| `settle` | 昨日小札、每日冻结 | 拉小札、每天 00:05 |

> `cloudfunctions/*/lib.js` 是三份一模一样的副本（云函数不能 require 隔壁目录）。
> **只改 `room/lib.js`**，改完跑 `node tools/sync-cloud-lib.js` 同步，
> `node tools/cloud-lib-test.js` 会校验三份 md5 相同 —— 防止手改其中一份导致规则漂移。

---

## 5. 定时触发器

两个函数各有一份 `config.json`，都写好了：`settle` 挂了**两个**触发器（正牌 + 补漏）：

```json
// cloudfunctions/settle/config.json
{ "triggers": [
    { "name": "dailySettle",      "type": "timer", "config": "0 5 0 * * * *" },
    { "name": "dailySettleRetry", "type": "timer", "config": "0 5 1 * * * *" }
] }

// cloudfunctions/incense/config.json
{ "triggers": [
    { "name": "incenseTick", "type": "timer", "config": "0 * * * * * *" }
] }
```

**触发器必须单独上传**（这是最容易漏的一步）：右键 `incense` 目录 → **上传触发器**，
或右键 `config.json` → 上传触发器。只「上传并部署：云端安装依赖」不会同步触发器，
代码上去了、定时器却没建，推送永远不会发生。切环境后要重新上传。

**去控制台确认**：云函数 → `settle` → 触发器看到
`dailySettle` 和 `dailySettleRetry`；云函数 → `incense` → 触发器看到 **`incenseTick`**。
缺了就手动加。`incenseTick` 每分钟扫一次刚燃尽的炷发提醒，**推送成功后当场结算那炷香**
（写 `pendingGain`，用户回来时提示「刚才那炷已入账」）；逢第 0/30 分钟再兜底 sweep 一次。
顺序必须是「先提醒、后结算」：结算会写掉幂等键 `lastSettledStartAt`，
抢在提醒前面会让 `pendingOf` 判定已结算，订阅消息就被永久跳过。

**`incense` 还要在 config.json 里开通云调用权限**（否则订阅消息发不出去）：

```json
"permissions": { "openapi": ["subscribeMessage.send"] }
```

上传后去公众平台 → 订阅消息 → 我的模板，确认「签到提醒」在列表里，模板 ID：
`RpS7PJgECfw7lAIdL2xsnh415rmWVengzaFm8Va_Ch4`（字段 `thing1` 活动名称、`time48` 结束时间）。
这个 ID 在前端 `utils/config.js` 和云函数 `incense/index.js` 各有一份，**换模板要同时改两处**。
`thing1` 是只读占位符（`.DATA` 不用写在代码里），代码里填 `data.thing1.value`；20 字上限，
`time48` 用 24 小时制 `YYYY-MM-DD HH:mm:ss`。**开发版/体验版测试收不到消息，是因为
`miniprogramState` 写死 `formal`** —— 现在授权时前端上报版本、`notifyDue` 按用户版本下发
（`developer`/`trial`/`formal`），用体验版扫码就能在服务通知里收到。

**排查「授权了但没收到推送」分两段测，别混在一起：**

1. **业务条件那一段** —— 云函数测试面板传 `{"action":"notifyDue"}`，看返回的 `why`：
   `settled` = 香已结算（没有可推的）、`outWindow` = 不在燃尽后 10 分钟窗口、
   `noRemind` = 没授权这一炷、`foreground` = 判在前台（页面自己响提示音）、
   `dup` = 已提醒过、`failed` = 下发失败。`scanned/sent` 都是 0 说明当前根本没有可推的香 ——
   这是正常状态，要测真实下发得点一炷香、切后台、等它燃尽。
2. **微信下发链路那一段** —— 测试面板传 `{"action":"testPush"}`，它会绕开「香是否燃尽」，
   直接给用户表里「授权过但还没下发」的用户打一条真实订阅消息。返回 `ok:true` 就去微信
   「服务通知」确认；`ok:false` 看 `[incense.notify]` 日志里的错误码。
   `candidates:0` 说明还没有用户授权过 —— 先真机点香并允许订阅。
   这条入口**不写 `notifiedStartAt`**（业务去重键），但会消耗一次性订阅额度，别反复点。
   真机从小程序端调用时只测调用者自己，不会骚扰其他用户。

**注意日志里的 `caller`**：开发者工具测试面板发起的调用是 `caller: Worker`，
即使带了定时器模板、打了 `[incense] 燃尽提醒完成`，也不是云端真定时器在跑。
真定时器要等它自己按分钟触发，或在日志里看非 Worker 来源的调用。

**真机没收到推送、但日志显示 `scanned:0` 时先跑只读诊断**：测试面板传
`{"action":"debugRemind"}`，它不写库、不下发，可反复跑。返回里：

- `seats[]`：今天所有房间的香（含 `past`），每条标注 `state` —— `in-window`（正处在
  燃尽后 3 秒~10 分钟的可推窗口）、`not-due`（还没烧完）、`out-window`（烧完超过 10 分钟）、
  `settled`（已结算，设计上不推）、`no-startAt`。`minAfterEnd` 是距燃尽过了多少秒。
- `users[]`：授权过提醒的用户，`remindStartAt` / `notifiedStartAt` / `miniprogramState`，
  用来和 seat 的 `startAt` 对账。`presence` 是**授权版本那一份**的前台状态，
  `presenceAll` 列出各版本（开发商用 developer、体验版 trial、正式版 formal），
  一眼能看出是不是模拟器把真机的状态盖了。
- `counts` / `hint`：直接告诉你卡在哪 —— 没有 `in-window` 的香（时机不对或已结算）、
  有窗口内的香但 `startAt` 对不上授权（点香时授权没落库）、还是匹配了但被
  授权版本的 `presence` / `notifiedStartAt` 挡掉。

`notifyDue` 返回的 `why` 是同一个口径的计数版：`settled` / `outWindow` / `noUser` /
`noRemind` / `dup` / `foreground`。`outWindow` 把「还没到点」和「烧完太久」算在一起，
单看它分不清，要看 `debugRemind` 的逐条 `state`。

**下发报 `-501001` / `-501007` 怎么读**：这两个是云调用的**包装码**，
真实原因在 `errMsg` 里。`testPush` 的返回值直接带 `lastErr`（含 `errCode/errMsg/message`），
不用翻日志。常见四种：

| `errMsg` 里的字样 | 原因 | 处理 |
|---|---|---|
| `Invalid wxCloudApiToken` / `missing wxCloudApiToken` | 云调用 token 失效（微信已知顽疾，测试面板/外部触发尤其容易中招） | 走下面的 HTTP 兜底通道 |
| `invalid wx openapi access_token` | 云调用 openapi 授权链路异常 | 云开发控制台 → 环境 → 云调用，确认 `subscribeMessage.send` 已授权；换过环境要重新授权 |
| `Unexpected token ... in JSON` | `wx-server-sdk` 版本浮动到有 bug 的补丁版 | `package.json` 里把 `~` 去掉、锁定确切版本，重新「云端安装依赖」 |
| `user refuse` / `has no quota` | 一次性订阅额度用完了 | 真机重新点香、重新授权；`testPush` 别反复点 |

**`Invalid wxCloudApiToken` 的兜底：HTTP 直连通道（推荐）**

云调用的 `wxCloudApiToken` 由云端容器注入，微信官方没有彻底修复令牌失效问题
（社区大量 `-501007` 案例，同一函数会间歇性失败）。所以 `sendRemind` 现在是双通道：
先走云调用；只有 token 类错误才自动切 HTTP —— 用 AppSecret 换 access_token，
直接打 `https://api.weixin.qq.com/cgi-bin/message/subscribe/send`，完全绕开云调用。
返回值 `tried[].via` 会告诉你是 `cloud` 还是 `http` 成功的。

配置步骤（一次性）：
1. 微信公众平台 → 开发 → 开发管理 → 开发设置 → 拿到 AppSecret（管理员扫码）。
2. 云开发控制台 → 云函数 → `incense` → 配置 → 环境变量，新增：
   - `WX_APPSECRET` = 上面拿到的 AppSecret
   - `WX_APPID` = `wx0df2faf6812e9352`（不填也有内置默认值）
3. **重新上传 `incense` 云函数**（环境变量要新容器才生效）。
4. 测试面板传 `{"action":"testPush","forceHttp":true}` 单独验证 HTTP 通道：
   `httpReady:true` 表示密钥已读到；`ok:true` 且 `tried[0].via === 'http'` 就是通了。
   去微信「服务通知」确认卡片到达。

注意：AppSecret 权限等同于小程序管理员，**只放云函数环境变量，不要写进代码或提交到仓库**。
如果小程序后台配置过「IP 白名单」，要把云函数出口 IP 加进去，否则换 token 会报 `40164`。
`access_token` 在容器里缓存到过期前 5 分钟，不会每次下发都重新换。

改完任何一项都要**重新上传云函数**（含依赖）再测。

**01:05 那趟是补漏，不是重复算。** 靠 `room.settled` 幂等：第一趟已经冻结的房间整间跳过，
第二趟只会捡第一趟因超时/异常漏掉的那几间。一趟挂掉就全场丢小札，这个代价比多跑一趟大得多。

**三个函数的超时也一起确认**（同一份 `config.json` 里的 `timeout`，单位秒）：

| 函数 | timeout | 为什么要改 |
|---|---|---|
| `room` | 20 | `join` 最坏路径 8~10 次串行 DB + 事务；默认 3 秒一超时，前端就静默降级成 mock（假房间） |
| `incense` | 60 | 定时 `sweep` 要扫两天全部房间、逐条结算，3 秒铁定跑不完 |
| `settle` | 60 | 一房 8 人并行写、多房串行，人多时 3 秒不够 |

控制台「函数配置」里也能看到实际生效的超时值，和 `config.json` 对不上就以控制台为准。

**`sweepStale` 的「时」字段必须是 `*`（别写 `6-23`）。** 它的跨天分支只在
「子时后 6 小时内」（00:00–05:59）成立，如果触发器自己就跳过了 0~5 点，
那段代码一辈子都不会被执行 —— 代码看着对、测试也能过，线上一次没跑过。

`sweepStale` 干的事：给「香烧完了、人再也没回来收」的那炷补入账。

- **今天**：`seats` 里只碰「已经过了租约」的记录（= 香尽后又熬过 15 分钟宽限），
  在座的活人一律不碰（他要看到自己那个「+100 清气」）；结算完把死席搬进 `past`。
- **子时后 6 小时内**：连昨天的房间一起扫，否则 23:58 燃尽、锁屏过夜的那一炷永远是 `burning`，
  而且再没人会读到昨天那间房。

**没有它，手机没电的人那 25 分钟就白烧了** —— 上线后这类投诉无法反驳。

两个细节：

- 微信的 cron 是 **7 位**（秒 分 时 日 月 周 年），比 Linux 的多一个「秒」和最前面的年。
  写 `5 0 * * *`（5 位）会保存不上。
- **时区错了也不影响正确性。** `settle` 里算的是 `dayKey(now - 24h)`，
  不是"今天"。所以哪怕触发器按 UTC 跑（08:05 +8），结算的仍然是「昨天」。
  这是故意的 —— 定时器时区是最容易配错、又最难发现的地方。

### 手动补跑

某天定时器挂了、或者要重算：控制台 → 云函数 → settle → 测试，入参：

```json
{ "action": "settleNow", "date": "2026-11-23" }
```

`date` 省略就是昨天。已经算过的房间带 `settled: true`，重复跑不会重复结算。

补结算单独补跑：控制台 → 云函数 → `incense` → 测试，入参 `{ "action": "sweep" }`。
返回 `{ date, rooms, settled }`，`settled` 是这次补了几炷。重复跑安全（幂等键是 `lastSettledStartAt`）。

### 归档旧房间（可选，几个月跑一次）

房间只被「当天」读过，过了子时就再没人碰它 —— 于是它们只是堆在库里。
攒到配额上限之前清一次就行，控制台 → `room` → 测试：

```json
{ "action": "purge", "before": "2026-09-01" }
```

先看返回（**默认就是预览，不会删**）：

```json
{ "ok": true, "dryRun": true, "matched": 120, "unsettled": 2, "willDelete": 50, "deleted": 0, "limited": true }
```

- `matched`：`before` 之前、已经结算的房间数（一次最多删 50，`limited: true` 说明还有下一批，再跑一次即可）；
- `unsettled`：**没结算**的房间数 —— 这些不会被删（删了那些人的小札就永远出不来），
  先 `settle{action:'settleNow', date:'...'}` 补跑，再回来归档；
- 确认数字对了，再带 `"dryRun": false` 真删。**删除没有回收站。**

只有控制台（没有 OPENID）能调，小程序端调只会拿到 `forbidden`。

---

## 6. 验收（照着点一遍，10 分钟）

| # | 操作 | 正常表现 | 出问题看哪 |
|---|---|---|---|
| 1 | 清缓存后进房间 | 8 席，名字头像稳定；顶栏「真人 1 · 道友 7」 | `room` 函数日志 |
| 2 | 杀掉小程序重进 | **座位不变**（还是同一席） | `users.slot` / `users.roomId` |
| 3 | 点一炷标准香 | 倒计时 25:00 开始走；席位显示「焚香中」 | `incense` 日志 |
| 4 | 趁烧着把手机时间往前调 1 小时 | 倒计时**不受影响**（权威 endAt 在服务端） | 这是设计，不是 bug |
| 5 | 锁屏等香烧完再回来 | 结算 +100，顶栏清气立涨 | `incense` 日志 |
| 6 | 立刻再调一次 finish（控制台） | 返回 `already: true`，清气不加第二遍 | 幂等键 `lastSettledStartAt` |
| 7 | 控制台手动调 `incense` 传 `{action:'finish', gain:999}` | 拿不到分（gain 由服务端算） | — |
| 8 | 连点 6 炷标准香（150 分钟） | 第 7 次返回「今日已经足够」 | `cap` |
| 9 | 22 点后烧一炷 | 榜上清气不涨，累计清气照涨 | `noRank` 在 start 时定 |
| 10 | 手动把 `users.day` 改到昨天，重进 | 自动翻篇：每日清零、累计保留、弹出小札 | `rolloverIfNeeded` |
| 11 | 两个账号同时进 | 同一间房、不同席位、互相看得见 | 事务占座 |
| 12 | 飞行模式下进房间 | 不崩、照常能进（走本地模拟） | `utils/api.js` 降级 |
| 13 | 点香后锁屏 30 分钟再回来 | **座位还在**（焚香中不按心跳判离开），收香照常 +100 | `room/lib.js` 的 `seatAlive` |
| 14 | 进房后什么都不点，锁屏 12 分钟再回来 | 重新入座（可能换席），**席位清气不清零** | `users.dailyQi` / `seats[].qi` |
| 15 | 控制台调 `incense` 传 `{action:'sweep'}` | 返回 `{dates, settled, voided}`；没人可补时是 0，不报错 | 今天扫死席+`past`，凌晨连昨天一起扫 |
| 16 | 把手机时间调到 23:40 再点标准香 | 提示「子时将近，这一炷烧不完，明日再点」，**不进入焚香中** | `incense.start` 的 `crossday` |
| 17 | 点香后立刻把手机时间调到次日 00:10，再点收香 | 那一炷算昨天：小札的炷数/分钟/清气补上，**今天的 150 分钟不被动** | 归属日看 `seat.endAt` |
| 18 | 把 `users.day` 改到昨天、清空 `roomId`，再点收香 | 自动翻篇后仍能找到昨天那间房（靠 `homeNo` 反推房号） | `incense.finish` 的三段候选房间 |
| 19 | 点香后锁屏走开，**当天不再回这间房**，45 分钟后控制台跑 `{action:'sweep'}` | `totalQi` 涨了，`seats` 里那条被搬进 `past`，快照里「真人 n」减 1 | 今天也扫死席（以前只扫 `past`，这炷永远不结） |
| 20 | 用**真机**（带 OPENID）调 `incense{action:'sweep'}` / `settle{action:'settleNow'}` | 返回 `{ok:false, reason:'forbidden'}`，房间**没有**被冻结 | 运维入口只认无 OPENID |
| 21 | 把某账号 `users.report.date` 改成三天前，再进房间 | **不弹**小札（以前会弹「你昨日坐了 25 分钟」） | `settle.report` 只认 `prevDay` |
| 22 | 控制台看 `settle` 的触发器列表 | 有 `dailySettle`（00:05）和 `dailySettleRetry`（01:05）两个 | 漏了就在控制台补 |
| 23 | 控制台看三个函数的超时时间 | `room` 20s、`incense` 60s、`settle` 60s | `config.json` 的 `timeout`；以控制台为准 |
| 24 | 一个账号静坐挂机，看 `rooms.seats[].lastSeenAt` | 大约每 5 分钟才变一次（不是每次轮询都写） | `room/index.js` 的 `HEARTBEAT_MS` |
| 25 | 让一个账号静坐 12 分钟被别人顶掉，**不做任何操作直接点香** | 点香成功，座位顺延到下一间；旧座那炷当场结算 | `incense` 日志里的 `重新入座被拒` |
| 26 | 控制台调 `room` 传 `{action:'purge', before:'2026-11-01'}` | 返回 `{dryRun:true, matched, unsettled, deleted:0}`，**一间都没删** | 默认只预览；真删要显式 `dryRun:false` |
| 27 | 把 `utils/env.js` 的环境 ID 改错，重进房间 | 能进（走本地模拟），但**弹一句**「云深不知处，先在本机静室」 | `api.onDegraded` → `room.js` 的 toast |
| 28 | 一个账号静坐，切走 11 分钟再回来（别人别动） | 自己的座位**还在原处**，标签「暂离」、人物变淡；没有变成一个道友 | `lib.materialize` 的 `away`；第 46 组 |
| 29 | 桌上有 7 个在场 + 1 个暂离，让第 9 个人进房 | 他**挤掉暂离那位**（最久没来的），房间仍是 8 席、不开新房；被挤的人回来顺延到下一间 | `room.claimSeat` 的三条选槽规则 |
| 30 | 点香后**直接杀掉小程序**，等 40 分钟再进来 | 弹「刚才那炷已入账　+100 清气」，且只弹一次；倒计时回到待点燃 | `user.pendingGain` → `room.join` 的 `notice`；第 26 组 |
| 31 | 点香后杀掉小程序，等 26 分钟（香已尽）再进来 | 直接落到「已燃尽」，弹「一炷清欢　+100 清气」（客户端补收香） | `room.js` 的 `_pendingFinish` |
| 32 | 一个人进一间房（其余 7 席是道友），烧到 100 分以上 | 自己头顶挂金叶，7 个道友**都没有徽章**；小札写「N 人同坐」，N = 当天这间房的真人数 | `lib.materialize` 只排真人（第 47 组 / `lib-test` M 组） |
| 33 | 空房进去站着看 8 个道友 1 分钟 | 7 个道友的头像/香型不重样、光环**明暗不一**、不是同时点香 | `npcPersona` 的 `mix32` 哈希雪崩（`lib-test` N 组） |
| 34 | **真机**（不是开发者工具）进房间 | 背景、香炉、线香、坐垫、头像全部显示；Console 没有 `[头像] 加载失败` | 图只在云存储里：`utils/asset.wxs` 的 `BASE` 前缀 + `images/` 里 10 个文件名要对得上 |
| 35 | 点香，盯着香头看 15 秒 | 烟是**冷青灰**（不是发黑的暖灰）；**底部收在香头、顶端明显张开**（不是一根等宽的线），左右倾摆而不是整体平移；任何时候都不断烟 | `room.wxss` 的 `.wisp` / `curlL` / `curlR`（`w0` 是常驻底烟；`transform-origin: bottom center` 是关键） |
| 36 | **真机**点左上「波形 + 声音」 | 1~2 秒内出声，波形跳起来、名字变成音轨名；**按钮和右上角微信胶囊完全不重叠**（左侧也留出了胶囊的横向范围） | `utils/sounds.js` 惰性建实例；`data.headerPadRight` 用 `getMenuButtonBoundingClientRect` 让位 |
| 37 | 点胶囊右侧细箭头 → 选「风」 | 底部升起选曲 popup；立刻换成风声（旧轨淡出，不叠着响），圆点标在「风」、粗框表示正在播；选完 popup 自动收起 | 箭头是 `.sound-more::after` 两条边线拼成（不用字符）；`toggleSoundPanel` 是开关；换轨用双实例交替、从不 stop（`sound-test` 第 4 组） |
| 38 | 播放中切到后台/锁屏再回来 | 声停了，胶囊**仍显示当前音轨名**（波形不跳 = 暂停），不自动续播 | `onHide` 里 `sound.pause()`；胶囊外观由 `has-track` 控制、动画才由 `playing` 控制。想锁屏继续听得换后台音频，见 `RULES.md` 6.13 |
| 39 | 只用一个账号进房（其余 7 席是道友） | 自己在**近排**（屏幕下方、人最大、离观看者最近 = 第一排），不是靠桌子的第三排；再进两个真人，三人按入座先后从近排往后填，道友顶到远排 | `utils/seats.orderSeats()` 把真人放数组末尾（i=6/7→近排），不改 slot；同样输入两轮 uid 序列一致（`poll-test` 第 7 组） |
| 40 | 在 A 设备点香，B 设备用同一账号进同一间房（或 B 停在房里等一轮轮询） | B 最多 12~20 秒后显示「焚香中」+ 倒计时，不再显示「静坐」；我的清气也跟着后端快照变 | `applySnapshot` 按 endAt 判断：后端 burning 而本地没烧就 `resumeIncense`，不再只在首次快照认；顶部钟/香杆由 render 同步（`poll-test` 第 8 组 A） |
| 41 | 刚点下香的一瞬间正好赶上轮询返回旧快照；刚收香后赶上旧 burning 快照 | 新点的香不被旧 idle 灭掉；已燃尽不被旧 burning 复活 | 同一处按时间点取权威值，status=done 视为「刚收香」屏蔽旧 burning（`poll-test` 第 8 组 B/C） |
| 42 | A 设备点一炷长香，屏幕还亮时就打开 B 设备（同一账号），在 B 上再点一次 | 立刻提示「香已在别处点着，接着烧就好」；倒计时接着 A 炷的剩余时间走，香杆不是满格，香型和是否入榜都没变；**云函数要重传**，否则 B 拿不到权威字段 | `incense.start` 命中 burning 时回 `resumed: true` + startAt/totalSec/endAt/type/noRank（`cloud-e2e` 第 6 组）；`beginIncense` 认 resumed 走 `resumeIncense` 并提示（`poll-test` 第 9 组） |
| 43 | 点一炷短香，同意订阅后锁屏走开；15 分钟后在微信「服务通知」看 | 收到一条「签到提醒」，活动名称「竹舍这一炷香燃尽了，起身活动一下」，点进去回房间页；**回小程序后不再响提示音**（同一炷只提醒一次） | `notifyDue` 按前台/后台分流 + `notifiedStartAt` 去重（`cloud-e2e` 第 48 组）；模板 ID 在 `config.js` 和云函数两处必须一致；体验版也能收到（按版本下发 `miniprogramState`） |
| 44 | 点一炷短香，**守在页面上**等 15 分钟 | 到点响一声提示音（传了 `audios/chime.mp3` 就是真声，没传则是合成「叮咚」），结算 toast「一炷清欢，茶也正好」；不重复响；关掉「燃尽提醒音」后静音 | 提示音预下载到本地再播（`sound-test` 第 O 组），在 `finishIncense()` 里按 endAt 去重播一次（`poll-test` 第 10 组）；早先的 setTimeout 会被收香清掉，已从根上改掉 |
| 45 | 8 个账号同一间房坐一天（中途有人退、有人换房），次日各自看小札 | 「N 人同坐」是**当天坐过这间房的真人总数**（不是 8、也不是午夜还在座的那几个人），且 N ≥ 自己的名次 | `settle` 扫 `seats ∪ past` 去重计数；00:02 已翻篇的人由结算补正 `report.seats`（`cloud-e2e` 第 52、53 组） |
| 46 | 点一炷香 → 切到微信聊天看一眼 → 回房间，反复两三次 | 只要香还在烧，屏幕**始终不会按系统时间息屏**（常亮每次都重新开）；香一燃尽、或只静坐不点香，就恢复正常息屏 | `room.armKeepScreenOn()` 按 `status==='burning' && endAt>now` 决定，`onShow` 重开、`onHide` 释放（`poll-test` 第 15 组）；后台播放是个人主体拿不到的能力，见 `RULES.md` 6.15 |

第 4、7、9、13 条是重点：这三个是「客户端说了不算」的地方，也是接后端唯一的意义。
第 13 条是这条线最容易做坏的一处 —— 它保证「点香后可以放下手机」不会反过来惩罚用户。
第 16 条同理：**跨子时的香必须拦在起点**，否则用户会坐满 25 分钟、拿到一句「已燃尽」、一分没有。
第 20 条别省：`settleNow` 一旦被普通账号调通，当天的房间会立刻 `settled: true`，
00:05 的正牌结算整间跳过，用户的小札永远停在中途那个数字上（没有重算入口）。
第 21 条是「别撒谎」：小札说的是昨日，隔了三天还弹，就是在撒谎。
第 23 条别省：默认超时 3 秒，`join` 一超时前端就静默降级成 mock —— 看起来能用，其实是假房间。
第 25 条要专门看一眼日志：`start` 是靠 `cloud.callFunction` 调 `room.join` 重新入座的。
如果日志里出现 `重新入座被拒：no-openid`，说明这条调用链没透传 OPENID，
那就得改成「`incense` 自己带一份占座逻辑」—— 这也是唯一一个只能在真机确认的点。
第 26 条只做预览就够：真删是不可逆的，等哪天库真的涨起来了再 `dryRun:false`（见第 5 节「归档旧房间」）。
第 27 条是「别让人以为自己在线上」：环境 ID 填错时房间照样能玩，但那 7 个人全是本地假人。

---

## 7. 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 控制台报 `-501000` / `collection not exists` | 集合没建，或名字写成 `Users` | 集合名全小写，`users` / `rooms` |
| `-502005 database collection not exists` | 同上 | 同上 |
| `-502003 permission denied` | 集合权限设成了「仅创建者可读写」 | 改「所有用户不可读写」，读写走云函数 |
| `OPENID` 为空，返回 `no-openid` | 云函数没在小程序环境调用（比如本地 node 直调） | 正常，云函数只在微信环境有 OPENID |
| 云函数超时 | 索引没建，`settle` 全表扫 | 建 `date + no` 复合索引 |
| 小札一直是空的 | 定时器没跑过 / 昨天没进过房间 | 控制台 `settleNow` 手动补；或看重进后 `report` 是否生成 |
| 进房间要等 1~2 秒 | 冷启动（云函数实例回收后第一次调用） | 正常。首屏靠 `localSnapshot()` 兜，云模式故意返回 null 以免闪一批假人 |
| 云函数报 `transaction` 相关错误 | `wx-server-sdk` 低于 2.3.0 | `package.json` 已是 `~2.6.3`，重新「云端安装依赖」 |
| 一打开就报「请在编辑器云函数根目录选择一个云环境」 | 工具本地没绑定环境（不在项目文件里） | 见上面第 1 节：右键 `cloudfunctions` → 选择云环境 |
| 页面能玩，但云开发控制台「调用次数」一直是 0 | 只有 `cloudfunctionRoot` 绑了环境，`ENV_ID` 不对或为空 → 静默降级到本地 | 核对 `utils/env.js` 的环境 ID，并在 Console 执行 `wx.cloud` 看是否已 init |

---

## 8. 成本（免费额度够不够）

云开发免费额度大致：**读 5 万/天、写 3 万/天、云函数调用 2 万/天**（以控制台实际为准）。

单用户一天的真实开销（按现在的代码算）：

| 行为 | 次数 | 读 | 写 |
|---|---|---|---|
| 进房间 | 1 | 2 | 2~3 |
| 待机轮询（20 秒一次，挂 5 分钟） | 15 | 30 | 0~1（心跳 5 分钟才落一次；事务里多读一次） |
| 焚香中轮询（12 秒一次，25 分钟） | 125 | 250 | 0（焚香中不写心跳） |
| 点香 + 收香 | 1 炷 | 3 | 4 |

**≈ 285 读 / 10 写 / 一天一人。** 免费额度能撑 ~175 人天/天，也就是
**每天 175 人各来一次** 或 **17 人各待 10 次**。MVP 阶段够用。

三个省额度的开关，按需开：

1. `env.POLL_MS`（有真人在烧）现在 12 秒。改 20 秒，这部分读砍 40%，
   代价是别人点香你要等 20 秒才看见 —— 再长就回到「看不见人动」的老问题。
2. `POLL_MS_IDLE` 现在 20 秒。**不建议再调回 60 秒**：全屋静坐时唯一会变的
   就是「有人进门」，一分钟的延迟在真机上体感就是页面卡死。
   真要省，宁可把 `POLL_MS` 拉到 20 秒（有人烧的时候至少还有本地倒计时在动）。
3. **`room.state` 平时只读**，只有「静坐且距上次心跳 ≥ 5 分钟」时才写一个字段
   （`seats.i.lastSeenAt`，点路径，不覆盖别人）；焚香中一次都不写 ——
   那段的租约挂在 `endAt` 上，心跳对判定没用。
   心跳那次写入走事务（多读一次）不是浪费：点路径的下标必须现取，否则数组一压缩
   就续到别人身上去了（`cloud-e2e` 第 42 组）。
   这条是省额度的大头，别为了「让 NPC 看起来更真实」把 NPC 改回写库。

存储这边不用管：房间按天堆，`room{action:'purge'}` 几个月清一次就行（见第 5 节）。

---

## 9. 回滚

| 想撤回什么 | 怎么做 |
|---|---|
| 回纯本地（不碰云） | `utils/env.js` 把 `ENV_ID` 清空，重新编译。数据留在云上不动 |
| 只关某个函数 | 控制台把它删掉 → 客户端调用失败 → 自动降级到本地 |
| 清掉测试数据 | 控制台删 `users` / `rooms` 集合里的 doc；`_id` 是 openid 和日期，好认 |

**注意**：`ENV_ID` 清空后，用户看到的是本地模拟的房间（另一批道友、另一份清气）。
这适合"云挂了先让页面能进"，不适合长期 —— 两套数据不互通。
