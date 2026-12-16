// 书架的零碎工具: 卡片标签折叠 / 网格几何 / 滚动辅助 / 拖拽收尾 / 筛选角标 / 封面取色
//
// 从 core.js 的 IIFE 闭包里搬出来的(渐进式重构 · 书架域第 3 批)。
// 这 9 个函数共同点: **除了一份只读缓存(Color_CACHE)什么都不依赖** —— 是最没有
// 争议的一批。它们散落在 core 各处, 但语义上都属于"书架渲染要用的小工具"。
//
// 全部 export: core 里有些是当值传给 initShelfRender 的({ thumbOf: thumbOf }),
// 不是被调用, 少导一个就是运行时 undefined。

import { pageList } from '../shared/chapter.js';
import { hint } from '../shared/ui.js';
import { S, elGrid } from '../app/state.js';
import { manualOrder, saveManualOrder } from '../shared/storage.js';

/* 待恢复的滚动位置：renderShelf 走 document.startViewTransition，DOM 是异步重建的，
   在它之前恢复等于没恢复（清空一归零就白设了）。所以只登记目标值，
   由 renderShelfNow() 重建完调 applyPendingScroll() 落地。 */

/* 滚动位置不能只记像素：重绘后卡片高度会变（图片/标签陆续加载），
   scrollTop 数值没动，但那个像素位置对应的已经是另一张卡片了 —— 看着就是"跳"。
   所以记的是「第几张卡片 + 卡片内的偏移」，恢复时按卡片重新定位。 */
let pendingScroll = null;

function anchorOf() {
  try {
    var g = document.getElementById("grid");
    if (!g) return null;
    var top = g.scrollTop;
    var cards = g.children;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c.offsetTop + c.offsetHeight > top) {
        return { i: i, off: top - c.offsetTop, top: top };
      }
    }
  } catch (e) {}
  return null;
}

export function keepScroll(fn) {
  pendingScroll = anchorOf();
  try { fn(); } catch (e) {}
  setTimeout(applyPendingScroll, 300);   // 兜底
}

export function applyPendingScroll() {
  var a2 = pendingScroll;
  if (!a2) return;
  pendingScroll = null;
  var set = function () {
    try {
      var g = document.getElementById("grid");
      if (!g) return;
      var c = g.children[a2.i];
      var target = c ? (c.offsetTop + a2.off) : a2.top;
      g.scrollTop = target;
    } catch (e) {}
  };
  set();
  requestAnimationFrame(set);
  setTimeout(set, 80);
  setTimeout(set, 260);
  setTimeout(set, 600);   // 等图片/标签把高度撑回去后再校一次
}

export function clampTags(tw) {
  if (!tw || tw.dataset.clamped) return;
  var kids = Array.prototype.slice.call(tw.children);
  if (!kids.length) return;
  var top0 = kids[0].offsetTop;
  var rowH = kids[0].offsetHeight + 4;
  for (var i = 1; i < kids.length; i++) {
    if (kids[i].offsetTop > top0) { rowH = kids[i].offsetTop - top0; break; }
  }
  var limit = top0 + rowH * 2;
  var hidden = [];
  for (var j = 0; j < kids.length; j++) {
    if (kids[j].offsetTop > limit) hidden.push(kids[j]);
  }
  tw.dataset.clamped = "1";
  if (!hidden.length) return;
  hidden.forEach(function (k) { k.style.display = "none"; });
  var more = document.createElement("span");
  more.className = "ctag moretag";
  more.textContent = "+" + hidden.length;
  more.title = "展开全部 " + hidden.length + " 个标签";
  more._hidden = hidden;
  more._open = false;
  more.onclick = function (ev) {
    ev.stopPropagation();
    this._open = !this._open;
    if (this._open) { this._hidden.forEach(function (k) { k.style.display = ""; }); this.textContent = "−收"; }
    else { this._hidden.forEach(function (k) { k.style.display = "none"; }); this.textContent = "+" + this._hidden.length; }
  };
  tw.appendChild(more);
}
export function scrollers() {   // 书架可能滚在 body 上, 也可能滚在 #grid/#shelf 里: 全都试一遍
  var out = [];
  var se = document.scrollingElement; if (se) out.push(se);
  if (elGrid) out.push(elGrid);
  var sh = document.getElementById("shelf"); if (sh) out.push(sh);
  return out;
}
export function finishReorder(el, target, items, gname) {
  // 直接从 DOM 位置算 from/to, 不依赖 items 数组(多次拖动后 items 可能过期)
  var parent = el.parentNode;
  if (!parent || target.parentNode !== parent) return;
  var children = Array.prototype.filter.call(parent.children, function (c) { return c.classList.contains("card") && !c.classList.contains("acard"); });
  var from = children.indexOf(el);
  var to = children.indexOf(target);
  if (from < 0 || to < 0 || from === to) return;
  // 移动 DOM 元素
  if (to > from) parent.insertBefore(el, target.nextSibling);
  else parent.insertBefore(el, target);
  // 同步 items 数组(供下次计算用), 并存到 localStorage
  var moved = items.splice(from, 1)[0];
  items.splice(to, 0, moved);
  var ord = manualOrder();
  for (var i = 0; i < items.length; i++) ord[items[i].dir] = i + 1;
  saveManualOrder(ord);
  hint("已保存顺序：" + gname);
}
/* 封面取色：不再在 img.onload 里同步做 canvas 像素扫描。
   缓存命中立即套色；未命中先入队，等浏览器空闲时按小批量计算，避免滚动书架时抢主线程。
   结果同时写入 localStorage，下次启动无需重新取色。 */
const COLOR_STORE_KEY = 'mangalib::cardColors:v1';
let colorStore = null, colorStoreDirty = false, colorStoreTimer = null;
function loadColorStore() {
  if (colorStore) return colorStore;
  try { colorStore = JSON.parse(localStorage.getItem(COLOR_STORE_KEY) || '{}') || {}; } catch (e) { colorStore = {}; }
  return colorStore;
}
function saveColorStoreSoon() {
  colorStoreDirty = true;
  if (colorStoreTimer) return;
  colorStoreTimer = setTimeout(function () {
    colorStoreTimer = null;
    if (!colorStoreDirty || !colorStore) return;
    colorStoreDirty = false;
    try {
      var keys = Object.keys(colorStore);
      if (keys.length > 1800) {
        var trimmed = {};
        for (var i = keys.length - 1500; i < keys.length; i++) trimmed[keys[i]] = colorStore[keys[i]];
        colorStore = trimmed;
      }
      localStorage.setItem(COLOR_STORE_KEY, JSON.stringify(colorStore));
    } catch (e) {}
  }, 900);
}
function applyCardColor(cardEl, pair) {
  if (!cardEl || !pair) return;
  cardEl.style.setProperty('--c1', pair[0]);
  cardEl.style.setProperty('--c2', pair[1]);
}
function computeCardColor(img) {
  try {
    var canvas = document.createElement('canvas');
    var w = canvas.width = 40, h = canvas.height = 60;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    var data = ctx.getImageData(0, 0, w, h).data;
    var NB = 24;
    var bw = new Float64Array(NB), brr = new Float64Array(NB), bgg = new Float64Array(NB), bbb = new Float64Array(NB);
    var anyW = 0, tR = 0, tG = 0, tB = 0, tW = 0;
    for (var i = 0; i < data.length; i += 4) {
      var r = data[i], g = data[i + 1], b = data[i + 2];
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b), ch = mx - mn;
      var lum = 0.299 * r + 0.587 * g + 0.114 * b;
      var wgt = ch * (1 - Math.abs(lum - 128) / 220);
      if (wgt < 1) wgt = 1;
      tR += r * wgt; tG += g * wgt; tB += b * wgt; tW += wgt;
      if (ch < 25 || lum < 25) continue;
      var hh;
      if (mx === r) hh = ((g - b) / ch) % 6; else if (mx === g) hh = (b - r) / ch + 2; else hh = (r - g) / ch + 4;
      hh *= 60; if (hh < 0) hh += 360;
      var kk0 = Math.floor(hh / 15) % NB;
      bw[kk0] += wgt; brr[kk0] += r * wgt; bgg[kk0] += g * wgt; bbb[kk0] += b * wgt;
      anyW += wgt;
    }
    var dR, dG, dB;
    if (anyW > 0) {
      var best = 0;
      for (var k2 = 1; k2 < NB; k2++) if (bw[k2] > bw[best]) best = k2;
      var near = [best, (best + 1) % NB, (best + NB - 1) % NB];
      var sR = 0, sG = 0, sB = 0, sW = 0;
      for (var u = 0; u < 3; u++) { var ku = near[u]; sR += brr[ku]; sG += bgg[ku]; sB += bbb[ku]; sW += bw[ku]; }
      if (sW > 0) { dR = sR / sW; dG = sG / sW; dB = sB / sW; }
    }
    if (dR === undefined) {
      dR = tW ? tR / tW : 139; dG = tW ? tG / tW : 92; dB = tW ? tB / tW : 246;
    }
    var base = 'rgb(' + Math.round(dR) + ',' + Math.round(dG) + ',' + Math.round(dB) + ')';
    var c1 = 'oklch(from ' + base + ' clamp(0.55, l, 0.72) calc(c * 1.4) h / .62)';
    var c2 = 'oklch(from ' + base + ' clamp(0.68, l, 0.84) calc(c * 1.55) h / .58)';
    return [c1, c2];
  } catch (e) { return null; }
}
const colorQueue = [];
let colorPumpScheduled = false;
function pumpColorQueue(deadline) {
  colorPumpScheduled = false;
  var limit = 4;
  while (colorQueue.length && limit-- > 0) {
    if (deadline && !deadline.didTimeout && typeof deadline.timeRemaining === 'function' && deadline.timeRemaining() < 3) break;
    var job = colorQueue.shift();
    if (!job || !job.img || !job.img.complete || !job.img.naturalWidth) continue;
    if (!COLOR_CACHE[job.src]) {
      var pair = computeCardColor(job.img);
      if (pair) {
        COLOR_CACHE[job.src] = pair;
        var store = loadColorStore();
        if (!store[job.src]) { store[job.src] = pair; saveColorStoreSoon(); }
      }
    }
    applyCardColor(job.cardEl, COLOR_CACHE[job.src]);
  }
  if (colorQueue.length) scheduleColorPump();
}
function scheduleColorPump() {
  if (colorPumpScheduled) return;
  colorPumpScheduled = true;
  var run = function (deadline) { pumpColorQueue(deadline || { didTimeout: true, timeRemaining: function () { return 8; } }); };
  if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 1200 });
  else setTimeout(run, 60);
}
export function extractCardColor(img, cardEl) {
  if (!img || !cardEl) return;
  var src = img.src;
  if (!src) return;
  var pair = COLOR_CACHE[src] || loadColorStore()[src];
  if (pair) {
    COLOR_CACHE[src] = pair;
    applyCardColor(cardEl, pair);
    return;
  }
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
  colorQueue.push({ img: img, cardEl: cardEl, src: src });
  scheduleColorPump();
}
export function copyText(s) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(s).then(function () { hint("已复制"); }, function () { hint("复制失败"); });
  } else hint("复制失败");
}
export function gridCellW(root) {
  try {
    var c = root && root.querySelector("div");
    var w = c ? Math.round(c.getBoundingClientRect().width) : 0;
    if (w > 80 && w < 400) return w;
  } catch (e) {}
  return 200;
}
export function thumbOf(c, ch, pi) {
  try { var pl = pageList(c, ch); return pl[Math.min(pi, pl.length - 1)] || null; } catch (e) { return null; }
}
export function updateFilterBadge() {
  var n = (S.authors ? S.authors.length : 0) + (S.ratings ? S.ratings.length : 0) + (S.plats ? S.plats.length : 0) + (S.works ? S.works.length : 0) + (S.stars ? 1 : 0);
  var badge = document.getElementById("btn-filter-badge");
  if (badge) {
    badge.textContent = n ? (" " + n) : "";
    badge.className = "fbadge" + (n ? "" : " clean");
  }
}

// ---- 由 core 注入 ----
let COLOR_CACHE;

export function initShelfUtil(ctx) {
  COLOR_CACHE = ctx.COLOR_CACHE
}

/* 滚到某一本书所在的位置（书架里按 data-dir 找）。
   用途：点作者/标签筛选后清空返回时，回到当初点的那本书，
   而不是直接回到书架首行。 */
/* 滚到某一本书所在的位置。
   注意不能"现在"就滚：调用方前面的 renderShelf() 走的是 view transition，
   DOM 是异步重建的，那一刻卡片还没生成。所以这里只登记目标，
   由 renderShelfNow() 重建完调 applyPendingJump() 落地。 */
let pendingJumpDir = null;

export function jumpToCard(dir) {
  if (!dir) return false;
  try {
    var g = document.getElementById("grid");
    if (!g) return false;
    var sel = (window.CSS && CSS.escape) ? CSS.escape(dir) : String(dir).replace(/"/g, '\\"');
    var card = g.querySelector('[data-dir="' + sel + '"]');
    if (!card) return false;
    // 卡片还没被布局（高度 0 / 不在文档流里）就别设，等下次重试
    if (!card.offsetHeight || !card.isConnected) return false;
    var target = Math.max(0, card.offsetTop - 16);
    g.scrollTop = target;
    // 只有真正到位（或被 clamp 到最大值）才算完成，避免调用方一直重试累积偏差
    return Math.abs(g.scrollTop - target) <= 4 || g.scrollTop >= g.scrollHeight - g.clientHeight - 4;
  } catch (e) { return false; }
}

export function applyPendingJump() {
  var dir = pendingJumpDir;
  if (!dir) return;
  var tryOnce = function () {
    try {
      var g = document.getElementById("grid");
      if (!g) return false;
      var sel = (window.CSS && CSS.escape) ? CSS.escape(dir) : String(dir).replace(/"/g, '\\"');
      var card = g.querySelector('[data-dir="' + sel + '"]');
      if (!card) return false;
      g.scrollTop = Math.max(0, card.offsetTop - 16);
      return true;
    } catch (e) { return false; }
  };
  if (tryOnce()) { pendingJumpDir = null; return; }
  // 还没渲染出来：多试几次（含图片/标签撑高之后）
  [50, 150, 300, 600].forEach(function (ms) {
    setTimeout(function () { if (pendingJumpDir === dir && tryOnce()) pendingJumpDir = null; }, ms);
  });
}
