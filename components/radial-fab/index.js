/**
 * 悬浮扇形快捷导航（Radial Floating Action Menu）
 * ------------------------------------------------------------------
 * 两种形态，由 items 数量自动决定：
 *  ① 只有一个入口：不展开，主按钮本身就是这个入口（图标 + 名字），点一下直达。
 *  ② 多个入口：主按钮是 + 号，点开后子按钮沿扇形弹出，再点子按钮跳转。
 *
 * 图标用内联 base64 PNG（小程序真机比 SVG/字体图标兼容），按 icon 字段映射：
 *   'home' 竹舍 / 'user' 我的；也兼容旧配置里的 '舍' / '我'。
 * 深色版给浅底的子按钮，浅色版给深棕底的主按钮。
 *
 * 坐标用三角函数算（见 calcItems）：小程序 WXSS 里没有三角函数，
 * 所以在 JS 里把每个子按钮的 x/y 算成 rpx 字符串，内联进 style。
 */

const ICONS = {
  home: {
    dark: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAACHUlEQVR42u2ZSyhEURjHh8lzobDzWMispsZjYcFCyVIslM1QqFlaSRI7omxIs7GgKckGkYWSsBFJTNnIkCIWyEbeQ+N/6kzdTt/cO48796Gz+C1m7rnnfL/u/b7zuI5hr8thZxxSQApYV6AULIJN0GA3gRpwCyKcD+C1i0AreFMEr2QUZFhZYBD8xAg+yjLIs5pANpgjgn0FV8T/h6DEKgJFYIcI8gZUg2KV61VmC7jAJRHcEa9Cyic0H+MJtZgl0AyeiaBWVN7xIfArtGc5M2C0gA98EcGPxVFl2mJUqVmQlW4BJ5gkBv8EXQn0UyvME1G2QWG6BPLBBjHoA2hM4imWgWOivwtQqbdAOQgSg52DihTyiOXKGtHvE2jSS6AO3BGDbIECHcpwJhgn+mc51puqQDt4Jzr3J5NwGnTzXBLHmuCSCQuMECWPcZrGFexUjOXHOs/BuARywILKWuYsjQJ+lXFPeOJrCkxrLMbMEojwQqIpsCvctA++TRIQYwnzuUhVoIM3ZDcsgVxh1jVSoB70K+KZiTeJ2bvmVvw2U4CKJ+GJzGyBlGdiKWAXAbbB8WjgVpnFTRVY1ajhSkJ8q2kZAVcCwUfxWUnAk4RAn5UF2D4hILBnJ4EA0aZHCkgBKSAFpMC/EGAnygcCQeK0TmwTEtpcE23ujRAwEt0EHk0ScOsl0AleDAw8TG3gUz2dzuRfWozAKb/USwGD+AOlXfCTVxXjeQAAAABJRU5ErkJggg==',
    light: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAACG0lEQVR42u2ZSyhEURjHh8lzobDzWMispsZjYcFCyVIslA0KNUsrScqOKBuSjQVNSTaILJSEjUhiykaGFLFANpM30/ifOlO30zf3zuM+dRa/xcw995zv173fdx7XFfkOu5yMSwpIAfsKlIIlsAUanCZQA+5AlPMBOp0i0AreFMErGQUZdhYYAr9xgo+xAvLsJpAN5olgX8E18f8RKLGLQBHYJYK8BdWgWOV6ldUCHnBFBHfMq5DyCS3EeUItVgk0gxciqFWVd3wYRIT2LGcGzRbwgy8i+LEEqkxbnCo1B7KMFnCDSWLwT9CdRD+1wjwRYwcUGiWQDzaJQR9BYwpPsQycEP1dgkq9BcpBkBjsAlSkkUcsV9aJfp9Bk14CdeCeGGQbFOhQhjPBONE/y7G+dAXawTvR+WwqCadBD88lcawJLpm0wAhR8hhnBq5gp+IsPzZ4DiYkkAMWVdYy5wYKzKqMe8oTX1NgWmMxZpVAlBcSTYE94aYD8G2RgBjLD5+LVAU6eEN2wzLIFWZdMwXqwYAinplEk5i9a17FbysFqHiSnsisFkh7JpYCThFgGxyfBl6VWdxSgTWNGq4kxLeathHwJBF8DL+dBHwpCPTbWYDtEwIC+04SCBBteqWAFJACUkAK/AsBdqJ8KBAkTuvENiGhzQ3R5sEMATPRTeDJIgGvXgJdIGxi4D/UBj7d0+lM/qXFDNzyS70UMIk/nn9qocXLDosAAAAASUVORK5CYII='
  },
  user: {
    dark: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAACuklEQVR42u2ZQUgUURjHF9ooEDxsF0UJBMW9REUQ5kGEDpYQgtDFJCgQ9iAYkZBdOgneKhBZsASD0OimdIjoVIcuSyQme0g9WO5BOiQkW1n6H/iEx5+3OzP7ZuaNMoffaed77/vNvvfNN29SDwZaU4eZVCKQCCQCicCRE+gAk2AJbIMdsArmQD9Ix1WgGSyCPRe+gM64CZwDmx6SP+APGIyLQHOF5P+BNVAEZc3vf0FPHAQWNXd3AjQo19SBIbBF134H9TYFOjTJ91a5vgVsUMx9mwKTlMyEh5grFLNsU2CJ1nyDx7gVkjhlS2BbSWLNR9wMCVywJbCjJFH0EZcngYu2BFaVJMpSbbzEvSeB07YE5iiRIQ8xWbCrxJRsbuJ+EtiSUlnp+pPgA8U8sSmQlt5GTWhDSqXuznPyZRfhSJ7EnfIA41ZhRapNXtb8ruaae3Fp5galt9nzQT5u7XSP9DZuiZeDuPNhvdDUS2+zrEm8JBu2Je5vZBnQDUbBC/AKjIOrJvU+bIEmMAYK0hNVW0Lr4DE4HweBRjANfvvcwAe8NemDTAVugZ81Jq7ilNdH4ERUAsfB0wrJON3pPMiBLnl4tUmzdgNMgW8VYj/6aMdrFnCSX9BM7rwTD3ts5o6Ba7JfeJyvsp9CE9Dd+Wc1vtc6Inc0L/yffXS1Kb9rntfuSACVxFlqP2js2aAFGjUbdiTAen4J/KLxe4MUmNYsm6AfgDdpjqIsM2OBJqrzm6ZnOVV4TRLXgxAYo0GHQzxtPgP+K3O9CUKgQHW+LkQBh3d0/JgxEchQbzMfwZl/jv7xPhOBbhosF4FAluZ8aCJwmwbrikAgTUXjuYnAXRLIRvTpqKTMuWAiMEoCbREJfFLmfGkiwBvqbEQCl+VBVnD7190GalfOP9flYOrQfaVsBQMmR+DJd+KjLLAPkMYZ28bjFeUAAAAASUVORK5CYII=',
    light: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAACuklEQVR42u2ZQUgUURjHF9ooEDxsF0UJBKW9REUQ5kGEDqYQgdClJCgQ9iAYkZCnToG3CiQWrEBBVLopHSI61aHLEonJHlIPlnuQDi0km2n2H/iEx5+3OzP7ZuaNMoffaed77/vNvvfNN29Sezvl1GEmlQgkAolAInDkBDrBBFgCZbANVsEsGADpuAq0gkWw78JX0BU3gfNg00PyB+yAwbgItFZJfg+sgSKoaH7/C3rjILCoubvjoEm5pgEMgS269gdotCnQqUm+v8b1bWCDYh7aFJigZMY9xFylmGWbAku05ps8xq2QxClbAmUliTUfca9I4KItgW0liaKPuDwJXLIlsKokUZFq4yXuAwmctiUwS4kMeYjJgl0lpmRzEw+QwJaUymrXnwQfKeaZTYG09DZqQhtSKnV3npOvuAhH8iTukgcYtworUm3ysuZ3Ndc8iEszNyi9zb4P8nFrp3ult3FLvBLEnQ/rhaZReptlTeIl2bBtcX8jy4AeMApmwGvwGPSZ1PuwBVrAGChIT1RrCa2Dp+BCHASawST443MDH/DOpA8yFbgDftWZuIpTXp+AE1EJHAcvqiTjdKdzIAe65eHVIc3aLfAcfK8S+8lHO163gJP8gmZy55142GMzdwxck/3C43yT/RSagO7Ov6zzvdYRuad54f/io6tN+V3zvHZHAqgkzlL7SWNPBS3QrNmwIwHW88vgN43fH6TApGbZBP0AvE1zFGWZGQu0UJ3fND3LqcEbkrgRhMAYDToc4mnzWfBPmettEAIFqvMNIQo4vKfjx4yJQIZ6m7kIzvxz9I9fNxHoocFyEQhkac5HJgJ3abDuCATSVDSmTQTuk0A2ok9HJWXOBROBURLoiEjgszLnvIkAb6hzEQlckQdZwe1fdxvojHL+uS4HU4fuK2U7uGlyBJ58Jz7KAv8BieiT2l2DTAAAAAAASUVORK5CYII='
  }
}

// 兼容旧配置里的单字图标
const ALIAS = { '舍': 'home', '我': 'user' }

function iconSrc(name, tone) {
  const key = ICONS[name] ? name : (ALIAS[name] || '')
  return key ? ICONS[key][tone] : ''
}

Component({
  properties: {
    // [{ key, label, icon, url }] —— key 用来判当前页高亮，url 是跳转路径
    // icon: 'home' | 'user'（也兼容 '舍' | '我'）
    items: { type: Array, value: [] },
    current: { type: String, value: '' }
  },

  data: {
    open: false,
    single: false,       // 只有一个入口：主按钮即入口，不展开
    nodes: [],           // 算好坐标的子按钮，模板只渲染这一份
    mainIcon: '',        // 单入口时主按钮的浅色图标
    mainGlyph: ''        // 没配图标时退回显示的文字
  },

  observers: {
    'items': function (items) {
      this.build(items || [])
    }
  },

  lifetimes: {
    attached() {
      this.build(this.data.items || [])
    }
  },

  methods: {
    /** 按入口数算半径与角度，生成每个子按钮的位置样式 */
    build(items) {
      const n = items.length
      const single = n === 1
      const radius = n >= 4 ? 230 : 200          // rpx
      // 1 个：正上方；2 个：0/90；3 个：0/45/90；4 个：0/30/60/90（单位：度）
      const angles = n <= 1 ? [0] : n === 2 ? [0, 90] : n === 3 ? [0, 45, 90] : [0, 30, 60, 90]
      const nodes = items.slice(0, 4).map((it, i) => {
        const deg = angles[i] || 0
        const rad = deg * Math.PI / 180
        const x = Math.round(Math.sin(rad) * radius)
        const y = Math.round(Math.cos(rad) * radius)
        return {
          key: it.key,
          label: it.label || '',
          icon: it.icon || '',
          iconSrc: iconSrc(it.icon, 'dark'),   // 子按钮是浅底，用深色图标
          url: it.url || '',
          x: String(-x),   // 取负后转字符串：sin(0)=0 时得到 '0' 而不是 '-0'
          y: String(-y),
          // 交错延迟：展开从 0° 往 90° 依次；收起反向
          delayOpen: i * 35,
          delayClose: (Math.min(n, 4) - 1 - i) * 20
        }
      })
      const first = items[0] || {}
      this.setData({
        nodes,
        single,
        open: false,
        mainIcon: single ? iconSrc(first.icon, 'light') : '',  // 主按钮深底，用浅色图标
        mainGlyph: single && !iconSrc(first.icon, 'light') ? (first.icon || '') : ''
      })
    },

    /** 主按钮：单入口直接进；多入口才展开/收起 */
    onMainTap() {
      if (this.data.single) {
        try { wx.vibrateShort({ type: 'light' }) } catch (e) {}
        this.onPick({ currentTarget: { dataset: { i: 0 } } })
        return
      }
      this.toggle()
    },

    toggle() {
      const open = !this.data.open
      if (open) {
        try { wx.vibrateShort({ type: 'light' }) } catch (e) {}
      }
      this.setData({ open })
      this.triggerEvent('change', { open })
    },

    close() {
      if (!this.data.open) return
      this.setData({ open: false })
      this.triggerEvent('change', { open: false })
    },

    /** 点子按钮：先收起，当前页不跳转，其他页用 reLaunch 避免页面栈溢出 */
    onPick(e) {
      const i = Number(e.currentTarget.dataset.i)
      const node = this.data.nodes[i]
      if (!node) return
      const same = node.key === this.data.current
      this.close()
      if (same || !node.url) return
      wx.reLaunch({ url: node.url })
    },

    // 遮罩上的空函数：挡住触摸穿透，不让底层页面跟着滑
    noop() {}
  }
})
