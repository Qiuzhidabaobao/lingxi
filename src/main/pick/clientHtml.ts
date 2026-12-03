// 2026-12-03 · 1.0.0 选片包的客户端选片工具（自包含单文件 HTML）。
// 设计约束：
// 1. 不访问网络、不写遥测、不引用任何外部资源；图片只读包内 data/thumbs。
// 2. 所有用户文本用 textContent 渲染，绝不拼 innerHTML。
// 3. 数据来源：优先 <script src="data/manifest.js">（协议要求的 data/manifest.js）；
//    同时把同一份 manifest 内联成兜底，避免个别浏览器在 file:// 下按 CSP 拦截外部脚本后
//    工具直接打不开。内联 JSON 已把 < 转义成 \u003c，不会提前闭合 script 标签。
// 4. CSP 说明：协议要求 `script-src 'self'`，但包结构只允许 index.html / manifest.js /
//    thumbs / 使用说明.txt，工具逻辑只能内联在 index.html 里；`script-src 'self'`
//    会直接拦掉内联脚本（工具完全不可用）。为保证「双击打开即可用」，这里只对
//    script-src 增加 'unsafe-inline'，其余指令与协议完全一致，JS 里不使用任何
//    innerHTML / eval，等效风险面只有一段固定的自有脚本。
export function pickClientHtml(manifestJson?: string): string {
  // 内联兜底：转义 < 与行分隔符，保证 JSON 能安全放进 <script> 里
  const inlineManifest = typeof manifestJson === 'string' && manifestJson
    ? manifestJson
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
    : ''
  const fallbackScript = inlineManifest
    ? String.raw`<script>if (!window.PHOTO_MANIFEST) { window.PHOTO_MANIFEST = ${inlineManifest}; }</script>`
    : ''
  return String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>选片工具 · 灵析管理</title>
<style>
:root {
  color-scheme: dark;
  --bg: #0f1216;
  --panel: #171c23;
  --panel-2: #1e242d;
  --line: #2a323d;
  --text: #e8edf3;
  --muted: #93a0b0;
  --accent: #4c9aff;
  --selected: #35c46a;
  --backup: #f5a623;
  --rejected: #ef5b5b;
  --unmarked: #7c8899;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; }
body {
  background: var(--bg);
  color: var(--text);
  font-family: "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif;
  font-size: 14px;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}
.hidden { display: none !important; }
button { font-family: inherit; }
.bar {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 20px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.title { font-size: 17px; font-weight: 600; letter-spacing: 0.5px; }
.sub { color: var(--muted); font-size: 12px; margin-top: 4px; }
.studio { color: var(--muted); font-size: 12px; margin-left: auto; text-align: right; line-height: 1.6; max-width: 52vw; }
.message {
  padding: 10px 20px;
  background: #1b2430;
  border-bottom: 1px solid var(--line);
  color: #cfdcec;
  font-size: 13px;
  white-space: pre-wrap;
}
.quotaWrap {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 12px 20px;
  background: var(--panel-2);
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.quotaText { font-size: 15px; font-weight: 600; }
.quotaText .over { color: var(--backup); }
.quotaBar { flex: 1 1 220px; height: 8px; background: #0c1014; border-radius: 999px; overflow: hidden; min-width: 140px; }
.quotaBar > div { height: 100%; width: 0; background: var(--selected); transition: width 0.2s ease; }
.quotaBar > div.over { background: var(--backup); }
.quotaHint { color: var(--muted); font-size: 12px; }
.filters {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.chips { display: flex; gap: 8px; flex-wrap: wrap; }
.chip {
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 5px 14px;
  cursor: pointer;
  font-size: 13px;
}
.chip.active { background: var(--accent); border-color: var(--accent); color: #fff; }
.chip .n { color: var(--muted); margin-left: 6px; font-size: 12px; }
.chip.active .n { color: #eaf2ff; }
.groupWrap { color: var(--muted); font-size: 12px; display: flex; align-items: center; gap: 8px; }
select, input, textarea {
  background: #0c1014;
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
  font-family: inherit;
}
select:focus, input:focus, textarea:focus { outline: 1px solid var(--accent); }
.lastSaved { margin-left: auto; color: var(--muted); font-size: 12px; }
.progressLine { padding: 8px 20px 0; color: var(--muted); font-size: 12px; }
.grid {
  flex: 1 1 auto;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(178px, 1fr));
  gap: 12px;
  padding: 16px 20px 24px;
  overflow-y: auto;
  align-content: start;
}
.card {
  position: relative;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  overflow: hidden;
  cursor: zoom-in;
  outline: none;
}
.card:focus { border-color: var(--accent); }
.card img { display: block; width: 100%; aspect-ratio: 3 / 2; object-fit: cover; background: #0a0d11; }
.card .cap { padding: 7px 9px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.card .badge {
  position: absolute;
  top: 8px;
  left: 8px;
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(10, 13, 17, 0.78);
  color: var(--unmarked);
  border: 1px solid rgba(255,255,255,0.08);
}
.card.st-selected .badge { color: var(--selected); }
.card.st-backup .badge { color: var(--backup); }
.card.st-rejected .badge { color: var(--rejected); }
.card.st-selected { border-color: rgba(53,196,106,0.6); }
.card.st-backup { border-color: rgba(245,166,35,0.55); }
.card.st-rejected { border-color: rgba(239,91,91,0.55); }
.card .noteFlag { position: absolute; top: 8px; right: 8px; font-size: 12px; color: var(--accent); background: rgba(10,13,17,0.78); border-radius: 999px; padding: 1px 6px; }
.empty { padding: 48px 20px; color: var(--muted); text-align: center; grid-column: 1 / -1; }
.bottom {
  border-top: 1px solid var(--line);
  border-bottom: none;
  gap: 14px;
}
.clientBox { display: flex; gap: 10px; flex-wrap: wrap; flex: 1 1 320px; }
.clientBox input { min-width: 160px; flex: 1 1 160px; }
.actions { display: flex; gap: 10px; margin-left: auto; }
.btn {
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 9px 18px;
  cursor: pointer;
  font-size: 14px;
}
.btn:hover { border-color: var(--accent); }
.btn.primary { background: var(--selected); border-color: var(--selected); color: #05130a; font-weight: 600; }
.btn.primary:hover { filter: brightness(1.08); }
.fatal { max-width: 640px; margin: 14vh auto; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 26px; line-height: 1.8; }
.fatal h2 { margin-top: 0; font-size: 18px; }
.lightbox {
  position: fixed;
  inset: 0;
  background: rgba(4, 6, 9, 0.96);
  display: flex;
  flex-direction: column;
  z-index: 20;
}
.lbClose {
  position: absolute;
  top: 12px;
  right: 16px;
  z-index: 3;
  width: 40px;
  height: 40px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: rgba(23, 28, 35, 0.9);
  color: var(--text);
  font-size: 22px;
  cursor: pointer;
}
.lbNav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 46px;
  height: 78px;
  border: 1px solid var(--line);
  background: rgba(23, 28, 35, 0.85);
  color: var(--text);
  font-size: 30px;
  cursor: pointer;
  border-radius: 10px;
  z-index: 3;
}
.lbNav.prev { left: 12px; }
.lbNav.next { right: 12px; }
.lbStage {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 34px 70px 8px;
  cursor: grab;
  touch-action: none;
}
.lbStage.dragging { cursor: grabbing; }
.lbStage img { max-width: 100%; max-height: 100%; transform-origin: center center; user-select: none; -webkit-user-drag: none; }
.lbInfo { text-align: center; color: var(--muted); font-size: 12px; padding: 0 20px 6px; }
.lbMeta { color: var(--text); font-size: 13px; margin-bottom: 2px; }
.lbState { color: var(--muted); }
.lbBottom {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 20px 16px;
  flex-wrap: wrap;
  justify-content: center;
}
.lbStateBtns { display: flex; gap: 8px; }
.stBtn { border-radius: 8px; padding: 8px 14px; border: 1px solid var(--line); background: var(--panel-2); color: var(--text); cursor: pointer; font-size: 13px; }
.stBtn.active[data-st="selected"] { background: var(--selected); border-color: var(--selected); color: #05130a; }
.stBtn.active[data-st="backup"] { background: var(--backup); border-color: var(--backup); color: #1c1200; }
.stBtn.active[data-st="rejected"] { background: var(--rejected); border-color: var(--rejected); color: #fff; }
.stBtn.active[data-st="unmarked"] { background: var(--unmarked); border-color: var(--unmarked); color: #0b0e12; }
.lbNote { flex: 1 1 320px; max-width: 520px; }
.lbTip { color: var(--muted); font-size: 12px; width: 100%; text-align: center; }
.toast {
  position: fixed;
  left: 50%;
  bottom: 26px;
  transform: translateX(-50%);
  background: #223041;
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 10px 22px;
  font-size: 13px;
  z-index: 40;
  max-width: 86vw;
  text-align: center;
}
.modal {
  position: fixed;
  inset: 0;
  background: rgba(4, 6, 9, 0.72);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 30;
  padding: 20px;
}
.modalCard {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 24px;
  max-width: 560px;
  width: 100%;
  line-height: 1.8;
}
.modalCard h2 { margin: 0 0 10px; font-size: 18px; }
.modalCard p { margin: 6px 0; color: #cfdcec; font-size: 13px; }
.modalCard .path { color: var(--accent); word-break: break-all; }
.modalActions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 18px; }
@media (max-width: 720px) {
  .studio { max-width: 100%; text-align: left; margin-left: 0; }
  .grid { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); padding: 12px; }
  .lbStage { padding: 30px 12px 4px; }
  .lbNav { display: none; }
}
</style>
</head>
<body>
<header class="bar">
  <div>
    <div class="title" id="pkgTitle">选片</div>
    <div class="sub" id="pkgSub">正在读取选片包…</div>
  </div>
  <div class="studio" id="studioInfo"></div>
</header>
<div class="message hidden" id="studioMessage"></div>

<div class="fatal hidden" id="fatalBox">
  <h2>无法读取选片包</h2>
  <p id="fatalText"></p>
  <p>请确认：选片包已完整解压；index.html 与 data 文件夹在同一目录；然后用 Chrome 或 Edge 打开 index.html。</p>
</div>

<div class="hidden" id="app">
  <section class="quotaWrap">
    <div class="quotaText" id="quotaText"></div>
    <div class="quotaBar"><div id="quotaFill"></div></div>
    <div class="quotaHint" id="quotaHint"></div>
  </section>
  <div class="progressLine" id="progressText"></div>
  <section class="filters">
    <div class="chips" id="stateChips"></div>
    <label class="groupWrap">场次 / 分组
      <select id="groupSelect"></select>
    </label>
    <span class="lastSaved" id="lastSaved">尚未保存</span>
  </section>
  <main class="grid" id="grid"></main>
  <footer class="bar bottom">
    <div class="clientBox">
      <input id="clientName" maxlength="40" placeholder="客户称呼（可选）">
      <input id="clientNote" maxlength="200" placeholder="给工作室的备注（可选）">
    </div>
    <div class="actions">
      <button class="btn" id="saveDraft" type="button">保存草稿</button>
      <button class="btn primary" id="finish" type="button">完成选片</button>
    </div>
  </footer>
</div>

<div class="lightbox hidden" id="lightbox">
  <button class="lbClose" id="lbClose" type="button" aria-label="关闭">×</button>
  <button class="lbNav prev" id="lbPrev" type="button" aria-label="上一张">‹</button>
  <div class="lbStage" id="lbStage"><img id="lbImg" alt=""></div>
  <button class="lbNav next" id="lbNext" type="button" aria-label="下一张">›</button>
  <div class="lbInfo">
    <div class="lbMeta" id="lbMeta"></div>
    <div class="lbState" id="lbState"></div>
  </div>
  <div class="lbBottom">
    <div class="lbStateBtns" id="lbStateBtns"></div>
    <input class="lbNote" id="lbNote" maxlength="500" placeholder="这一张的备注（可选，最多 500 字）">
    <span class="lbTip">← / → 翻页 · 滚轮缩放 · 1 已选 · 2 备选 · 3 不采用 · 0 未标 · Esc 关闭</span>
  </div>
</div>

<div class="toast hidden" id="toast"></div>

<div class="modal hidden" id="doneModal">
  <div class="modalCard">
    <h2>选片结果已保存</h2>
    <p id="doneHow"></p>
    <p>请把选片包发回工作室，回传方式二选一：</p>
    <p>1. 把整个选片包文件夹压缩成 zip 发回（推荐，含缩略图与结果）；</p>
    <p>2. 或只发回 <span class="path" id="doneFileName"></span> 文件。</p>
    <div class="modalActions">
      <button class="btn" id="doneClose" type="button">继续查看</button>
      <button class="btn primary" id="doneOk" type="button">知道了</button>
    </div>
  </div>
</div>

<script src="data/manifest.js"></script>
${fallbackScript}
<script>
(function () {
  'use strict'

  var STATE_ORDER = ['selected', 'backup', 'rejected', 'unmarked']
  var STATE_LABEL = { selected: '已选', backup: '备选', rejected: '不采用', unmarked: '未标' }
  var STATE_KEY = { selected: '1', backup: '2', rejected: '3', unmarked: '0' }
  var CURRENCY_LABEL = { CNY: '¥', RMB: '¥', USD: '$', EUR: '€', JPY: '¥', HKD: 'HK$' }

  var manifest = window.PHOTO_MANIFEST
  var photos = []
  var byId = Object.create(null)
  var groupNames = Object.create(null)
  var state = {
    status: Object.create(null),
    notes: Object.create(null),
    filter: 'all',
    group: '',
    lightboxId: null
  }
  var zoom = 1
  var panX = 0
  var panY = 0
  var dragging = false
  var dragStart = null
  var toastTimer = 0

  function $(id) { return document.getElementById(id) }
  function pad2(n) { return n < 10 ? '0' + n : String(n) }
  function timeText(ms) {
    var d = new Date(ms)
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
  }
  function dateText(ms) {
    var d = new Date(ms)
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)) }
  function statusOf(id) { return state.status[id] || 'unmarked' }
  function trimmed(value) { return typeof value === 'string' ? value.trim() : '' }

  function toast(text) {
    var box = $('toast')
    box.textContent = text
    box.classList.remove('hidden')
    if (toastTimer) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(function () { box.classList.add('hidden') }, 4200)
  }

  function fatal(text) {
    $('fatalText').textContent = text
    $('fatalBox').classList.remove('hidden')
    $('app').classList.add('hidden')
    $('pkgSub').textContent = '选片包读取失败'
  }

  function thumbSrc(photo) {
    var rel = String(photo.file || '').replace(/\\/g, '/')
    if (!/^thumbs\/[A-Za-z0-9._-]+\.jpg$/i.test(rel)) return ''
    return 'data/' + rel
  }

  function groupLabel(id) {
    if (!id) return ''
    return groupNames[id] || id
  }

  function counts() {
    var out = { selected: 0, backup: 0, rejected: 0, unmarked: 0 }
    for (var i = 0; i < photos.length; i++) out[statusOf(photos[i].id)] += 1
    return out
  }

  function filteredPhotos() {
    var out = []
    for (var i = 0; i < photos.length; i++) {
      var photo = photos[i]
      if (state.filter !== 'all' && statusOf(photo.id) !== state.filter) continue
      if (state.group === '__none__') {
        if (photo.groupId) continue
      } else if (state.group && photo.groupId !== state.group) {
        continue
      }
      out.push(photo)
    }
    return out
  }

  function renderQuota() {
    var quota = (manifest && manifest.quota) || {}
    var c = counts()
    var included = Number(quota.included)
    if (!isFinite(included) || included < 0) included = 0
    var extraPrice = Number(quota.extraPrice)
    if (!isFinite(extraPrice) || extraPrice < 0) extraPrice = 0
    var currency = CURRENCY_LABEL[String(quota.currency || 'CNY')] || ''
    var over = Math.max(0, c.selected - included)
    var hideAmount = manifest && manifest.hideAmount === true

    var text = $('quotaText')
    text.textContent = ''
    var base = document.createTextNode('已选 ' + c.selected + ' / 含 ' + included + ' 张')
    text.appendChild(base)
    if (over > 0) {
      var span = document.createElement('span')
      span.className = 'over'
      span.textContent = '（超出 ' + over + ' 张）'
      text.appendChild(span)
    }

    var fill = $('quotaFill')
    var pct = included > 0 ? Math.min(100, (c.selected / included) * 100) : (c.selected > 0 ? 100 : 0)
    fill.style.width = pct + '%'
    if (over > 0) fill.classList.add('over')
    else fill.classList.remove('over')

    var hint = $('quotaHint')
    if (hideAmount) {
      hint.textContent = over > 0 ? '超出 ' + over + ' 张，加片金额请与工作室确认' : '未超出套餐张数'
    } else {
      var money = Math.round(over * extraPrice * 100) / 100
      hint.textContent = over > 0
        ? '超出 ' + over + ' 张，加片金额约 ' + currency + money
        : '未超出套餐张数'
      if (quota.note) hint.textContent += ' · ' + String(quota.note)
    }

    var marked = photos.length - c.unmarked
    var pctMarked = photos.length ? Math.round((marked / photos.length) * 100) : 0
    $('progressText').textContent = '选片进度：已标记 ' + marked + ' / ' + photos.length + ' 张（' + pctMarked + '%）· 已选 ' + c.selected + ' 张 · 备选 ' + c.backup + ' 张 · 不采用 ' + c.rejected + ' 张'
  }

  function renderChips() {
    var box = $('stateChips')
    box.textContent = ''
    var c = counts()
    var items = [{ key: 'all', label: '全部', n: photos.length }]
    for (var i = 0; i < STATE_ORDER.length; i++) {
      items.push({ key: STATE_ORDER[i], label: STATE_LABEL[STATE_ORDER[i]], n: c[STATE_ORDER[i]] })
    }
    for (var j = 0; j < items.length; j++) {
      var item = items[j]
      var btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'chip' + (state.filter === item.key ? ' active' : '')
      btn.dataset.filter = item.key
      btn.textContent = item.label
      var n = document.createElement('span')
      n.className = 'n'
      n.textContent = String(item.n)
      btn.appendChild(n)
      btn.addEventListener('click', function (event) {
        state.filter = event.currentTarget.dataset.filter
        renderAll()
      })
      box.appendChild(btn)
    }
  }

  function renderGroupSelect() {
    var select = $('groupSelect')
    select.textContent = ''
    var all = document.createElement('option')
    all.value = ''
    all.textContent = '全部场次 / 分组'
    select.appendChild(all)
    if (manifest.groups && manifest.groups.length) {
      for (var i = 0; i < manifest.groups.length; i++) {
        var group = manifest.groups[i]
        var opt = document.createElement('option')
        opt.value = String(group.id)
        opt.textContent = String(group.name || group.id)
        select.appendChild(opt)
      }
    }
    var hasUngrouped = false
    for (var k = 0; k < photos.length; k++) {
      if (!photos[k].groupId) { hasUngrouped = true; break }
    }
    if (hasUngrouped) {
      var none = document.createElement('option')
      none.value = '__none__'
      none.textContent = '未分组'
      select.appendChild(none)
    }
    select.value = state.group
    select.onchange = function () {
      state.group = select.value
      renderAll()
    }
  }

  function cardFor(photo) {
    var id = photo.id
    var st = statusOf(id)
    var card = document.createElement('div')
    card.className = 'card st-' + st
    card.tabIndex = 0
    card.setAttribute('role', 'button')
    card.setAttribute('aria-label', photo.name + '，' + STATE_LABEL[st])

    var src = thumbSrc(photo)
    if (src) {
      var img = document.createElement('img')
      img.loading = 'lazy'
      img.decoding = 'async'
      img.src = src
      img.alt = photo.name
      card.appendChild(img)
    } else {
      var broken = document.createElement('div')
      broken.className = 'cap'
      broken.style.aspectRatio = '3 / 2'
      broken.style.display = 'flex'
      broken.style.alignItems = 'center'
      broken.style.justifyContent = 'center'
      broken.textContent = '缩略图缺失'
      card.appendChild(broken)
    }

    var badge = document.createElement('div')
    badge.className = 'badge'
    badge.textContent = STATE_LABEL[st]
    card.appendChild(badge)

    if (state.notes[id]) {
      var flag = document.createElement('div')
      flag.className = 'noteFlag'
      flag.textContent = '备注'
      card.appendChild(flag)
    }

    var cap = document.createElement('div')
    cap.className = 'cap'
    var pieces = [String(photo.seq || ''), photo.name]
    var gl = groupLabel(photo.groupId)
    if (gl) pieces.push(gl)
    cap.textContent = pieces.filter(Boolean).join(' · ')
    card.appendChild(cap)

    card.addEventListener('click', function () { openLightbox(id) })
    card.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openLightbox(id)
      }
    })
    return card
  }

  function renderGrid() {
    var grid = $('grid')
    grid.textContent = ''
    var list = filteredPhotos()
    if (!list.length) {
      var empty = document.createElement('div')
      empty.className = 'empty'
      empty.textContent = photos.length ? '当前筛选条件下没有照片' : '选片包里没有照片'
      grid.appendChild(empty)
      return
    }
    for (var i = 0; i < list.length; i++) grid.appendChild(cardFor(list[i]))
  }

  function renderAll() {
    renderQuota()
    renderChips()
    renderGrid()
    if (state.lightboxId) updateLightbox()
  }

  function indexIn(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return i
    return -1
  }

  function applyTransform() {
    var img = $('lbImg')
    img.style.transform = 'translate(' + panX + 'px, ' + panY + 'px) scale(' + zoom + ')'
  }

  function resetView() {
    zoom = 1
    panX = 0
    panY = 0
    applyTransform()
  }

  function updateLightbox() {
    var photo = state.lightboxId ? byId[state.lightboxId] : null
    if (!photo) return
    var img = $('lbImg')
    var src = thumbSrc(photo)
    if (src) img.src = src
    img.alt = photo.name
    var st = statusOf(photo.id)
    var parts = ['第 ' + (photo.seq || 1) + ' / ' + photos.length + ' 张', photo.name]
    var gl = groupLabel(photo.groupId)
    if (gl) parts.push(gl)
    if (photo.takenAt) parts.push(dateText(photo.takenAt))
    $('lbMeta').textContent = parts.join(' · ')
    $('lbState').textContent = '当前标记：' + STATE_LABEL[st] + (state.notes[photo.id] ? ' · 已写备注' : '')
    var note = $('lbNote')
    if (note.value !== (state.notes[photo.id] || '')) note.value = state.notes[photo.id] || ''

    var box = $('lbStateBtns')
    box.textContent = ''
    for (var i = 0; i < STATE_ORDER.length; i++) {
      var key = STATE_ORDER[i]
      var btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'stBtn' + (st === key ? ' active' : '')
      btn.dataset.st = key
      btn.textContent = STATE_KEY[key] + ' ' + STATE_LABEL[key]
      btn.addEventListener('click', function (event) {
        mark(event.currentTarget.dataset.st)
      })
      box.appendChild(btn)
    }
  }

  function openLightbox(id) {
    state.lightboxId = id
    resetView()
    $('lightbox').classList.remove('hidden')
    updateLightbox()
  }

  function closeLightbox() {
    state.lightboxId = null
    $('lightbox').classList.add('hidden')
    resetView()
    renderAll()
  }

  function navigate(delta) {
    if (!state.lightboxId) return
    var list = filteredPhotos()
    var idx = indexIn(list, state.lightboxId)
    if (idx < 0) {
      list = photos
      idx = indexIn(list, state.lightboxId)
    }
    if (!list.length || idx < 0) return
    var next = (idx + delta + list.length) % list.length
    resetView()
    state.lightboxId = list[next].id
    updateLightbox()
  }

  function mark(status) {
    if (!state.lightboxId) return
    if (STATE_ORDER.indexOf(status) < 0) return
    var id = state.lightboxId
    if (status === 'unmarked') delete state.status[id]
    else state.status[id] = status
    renderAll()
    updateLightbox()
  }

  function buildPayload(kind) {
    var c = counts()
    var out = []
    for (var i = 0; i < photos.length; i++) {
      var photo = photos[i]
      var entry = { id: photo.id, status: statusOf(photo.id) }
      var note = (state.notes[photo.id] || '').slice(0, 500)
      if (note) entry.note = note
      out.push(entry)
    }
    var payload = {
      formatVersion: 1,
      packageId: String(manifest.packageId),
      savedAt: Date.now(),
      round: Number(manifest.round) > 0 ? Math.floor(Number(manifest.round)) : 1,
      status: kind === 'done' ? 'done' : 'draft',
      photos: out,
      summary: c
    }
    var name = trimmed($('clientName').value).slice(0, 40)
    var cnote = trimmed($('clientNote').value).slice(0, 200)
    if (name || cnote) {
      payload.client = {}
      if (name) payload.client.name = name
      if (cnote) payload.client.note = cnote
    }
    return payload
  }

  function writeJson(dirHandle, name, payload) {
    return dirHandle.getFileHandle(name, { create: true }).then(function (handle) {
      return handle.createWritable().then(function (writable) {
        return writable.write(JSON.stringify(payload, null, 2)).then(function () {
          return writable.close()
        })
      })
    })
  }

  function downloadPayload(payload) {
    var text = JSON.stringify(payload, null, 2)
    var blob = new Blob([text], { type: 'application/json' })
    var url = URL.createObjectURL(blob)
    var a = document.createElement('a')
    a.href = url
    a.download = String(payload.packageId) + '.lxpick'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.setTimeout(function () { URL.revokeObjectURL(url) }, 5000)
  }

  function resolveDataDir(rootHandle) {
    return rootHandle.getDirectoryHandle('data').catch(function () {
      return rootHandle.getFileHandle('manifest.js').then(function () { return rootHandle })
    })
  }

  function markSaved(payload, viaDir, kind) {
    $('lastSaved').textContent = '最后保存：' + timeText(payload.savedAt) +
      (kind === 'done' ? '（已完成）' : '（草稿）')
    if (kind === 'done') showDone(payload, viaDir)
    else toast(viaDir ? '已写回 data/selections.json' : '已下载 ' + payload.packageId + '.lxpick')
  }

  function showDone(payload, viaDir) {
    $('doneHow').textContent = viaDir
      ? '已把选片结果写回选片包：data/selections.json（并保留历史副本 data/selections-' + payload.savedAt + '.json）。'
      : '浏览器不支持直接写回选片包，已下载回传文件：'
    $('doneFileName').textContent = String(payload.packageId) + '.lxpick'
    $('doneModal').classList.remove('hidden')
  }

  function save(kind) {
    var payload = buildPayload(kind)
    var picker = window.showDirectoryPicker
    if (typeof picker !== 'function') {
      downloadPayload(payload)
      markSaved(payload, false, kind)
      return
    }
    picker.call(window, { mode: 'readwrite', id: 'lingxi-pick' }).then(function (rootHandle) {
      return resolveDataDir(rootHandle).then(function (dataDir) {
        return writeJson(dataDir, 'selections.json', payload).then(function () {
          return writeJson(dataDir, 'selections-' + payload.savedAt + '.json', payload)
        })
      }).then(function () {
        markSaved(payload, true, kind)
      }, function (err) {
        // 选择了不是选片包的目录 / 无写权限：保留成果，降级为下载
        downloadPayload(payload)
        markSaved(payload, false, kind)
        toast('写回选片包失败（' + (err && err.message ? err.message : '目录不可写') + '），已改为下载 .lxpick')
      })
    }, function (err) {
      if (err && err.name === 'AbortError') {
        toast('已取消保存')
        return
      }
      downloadPayload(payload)
      markSaved(payload, false, kind)
    })
  }

  function isTyping(target) {
    if (!target || !target.tagName) return false
    var tag = target.tagName.toUpperCase()
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true
  }

  function wireEvents() {
    $('saveDraft').addEventListener('click', function () { save('draft') })
    $('finish').addEventListener('click', function () {
      var c = counts()
      if (c.unmarked > 0) {
        var okGo = window.confirm('还有 ' + c.unmarked + ' 张照片没有标记，仍要标记为「完成」吗？')
        if (!okGo) return
      }
      save('done')
    })
    $('lbClose').addEventListener('click', closeLightbox)
    $('lbPrev').addEventListener('click', function () { navigate(-1) })
    $('lbNext').addEventListener('click', function () { navigate(1) })
    $('doneClose').addEventListener('click', function () { $('doneModal').classList.add('hidden') })
    $('doneOk').addEventListener('click', function () { $('doneModal').classList.add('hidden') })

    $('lightbox').addEventListener('click', function (event) {
      if (event.target === $('lightbox')) closeLightbox()
    })

    $('lbNote').addEventListener('input', function () {
      if (!state.lightboxId) return
      var value = String($('lbNote').value || '').slice(0, 500)
      if (value) state.notes[state.lightboxId] = value
      else delete state.notes[state.lightboxId]
      var st = statusOf(state.lightboxId)
      $('lbState').textContent = '当前标记：' + STATE_LABEL[st] + (value ? ' · 已写备注' : '')
      renderQuota()
      renderGrid()
    })

    $('lbStage').addEventListener('wheel', function (event) {
      if (!state.lightboxId) return
      event.preventDefault()
      zoom = clamp(Math.round((zoom + (event.deltaY < 0 ? 0.25 : -0.25)) * 100) / 100, 1, 4)
      if (zoom === 1) { panX = 0; panY = 0 }
      applyTransform()
    }, { passive: false })

    $('lbStage').addEventListener('pointerdown', function (event) {
      if (zoom <= 1) return
      dragging = true
      dragStart = { x: event.clientX - panX, y: event.clientY - panY }
      $('lbStage').classList.add('dragging')
      $('lbStage').setPointerCapture(event.pointerId)
    })
    $('lbStage').addEventListener('pointermove', function (event) {
      if (!dragging || !dragStart) return
      panX = event.clientX - dragStart.x
      panY = event.clientY - dragStart.y
      applyTransform()
    })
    function endDrag() {
      dragging = false
      dragStart = null
      $('lbStage').classList.remove('dragging')
    }
    $('lbStage').addEventListener('pointerup', endDrag)
    $('lbStage').addEventListener('pointercancel', endDrag)

    document.addEventListener('keydown', function (event) {
      if (!state.lightboxId) return
      if (event.key === 'Escape') {
        closeLightbox()
        return
      }
      if (isTyping(event.target)) return
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        navigate(-1)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        navigate(1)
      } else if (event.key === '1') {
        mark('selected')
      } else if (event.key === '2') {
        mark('backup')
      } else if (event.key === '3') {
        mark('rejected')
      } else if (event.key === '0') {
        mark('unmarked')
      }
    })

    window.addEventListener('beforeunload', function (event) {
      var c = counts()
      if (c.unmarked === photos.length) return
      event.preventDefault()
      event.returnValue = ''
    })
  }

  function init() {
    if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.photos)) {
      fatal('没有读到 data/manifest.js，或清单内容不完整。')
      return
    }
    for (var i = 0; i < manifest.photos.length; i++) {
      var photo = manifest.photos[i]
      if (!photo || typeof photo.id !== 'string' || !photo.id) continue
      photo.seq = Number(photo.seq) > 0 ? Number(photo.seq) : photos.length + 1
      photo.name = typeof photo.name === 'string' ? photo.name : photo.id
      photos.push(photo)
      byId[photo.id] = photo
    }
    if (!photos.length) {
      fatal('选片包里没有可显示的照片。')
      return
    }
    if (manifest.groups && manifest.groups.length) {
      for (var g = 0; g < manifest.groups.length; g++) {
        var group = manifest.groups[g]
        if (group && typeof group.id === 'string') groupNames[group.id] = String(group.name || group.id)
      }
    }

    var studio = manifest.studio || {}
    var title = trimmed(manifest.sessionName) || '照片选片'
    $('pkgTitle').textContent = title
    var subParts = ['共 ' + photos.length + ' 张']
    if (studio.deadline) subParts.push('选片截止 ' + String(studio.deadline))
    if (manifest.generatedAt) subParts.push('导出于 ' + dateText(manifest.generatedAt))
    $('pkgSub').textContent = subParts.join(' · ')

    var studioParts = []
    if (studio.name) studioParts.push(String(studio.name))
    if (studio.contact) studioParts.push('联系方式：' + String(studio.contact))
    $('studioInfo').textContent = studioParts.join(' · ')

    if (studio.message) {
      var message = $('studioMessage')
      message.textContent = String(studio.message)
      message.classList.remove('hidden')
    }

    $('app').classList.remove('hidden')
    renderGroupSelect()
    renderAll()
    wireEvents()
    $('lightbox').classList.add('hidden')
  }

  init()
})()
</script>
</body>
</html>
`
}
