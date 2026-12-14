// 小红书适配器 —— 一个人 = 一本书(图包)；单篇笔记链接也归到这个人的图包里，不另开新书。
// 枚举：调试浏览器打开主页 / 笔记页，注入捕获器读页面自己发的 /api/sns/web/ 响应（x-s 签名与 cookie 都由浏览器负责），
// SSR 的 __INITIAL_STATE__ 作为兜底。小红书 SSR 里字段常被包成 { _value } / { value }，读之前统一 unwrap。
// 【硬规则】只收图文笔记（type=normal），视频笔记跳过；图片取 info_list 里 WB_DFT 那一档，退回 url_default / url_pre。
import { openPage, sleep } from '../jm/cdp.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PORT, pickTarget, closeTab, findOpenTab } from './tab.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGECACHE = path.join(HERE, 'cache-xhs-pages.json');
const IMGCACHE = path.join(HERE, 'cache-xhs-imgs.json');   // 每篇详情取到的图片列表(按 noteId)
const ALLCACHE = path.join(HERE, 'cache-xhs-all.json');     // 「全部」章节的完整图片序列(按篇 id 序列), 保证预览与下载页号完全一致
const CACHE_MS = 30 * 60 * 1000;

export const id = 'xhs';
export const label = '小红书';
export const home = 'https://www.xiaohongshu.com/';
export function match(url) { return /(^|\.|\/\/)(xiaohongshu\.com|xhslink\.com)\//i.test(String(url || "") + "/"); }

/* 主页用户 id：/user/profile/<24 位 hex> */
export function userOf(url) {
  const m = String(url || "").match(/\/user\/profile\/([0-9a-zA-Z]{10,})/);
  return m ? m[1] : "";
}
/* 笔记 id：/explore/<id>、/discovery/item/<id>，以及 ?noteId=<id> */
export function noteOf(url) {
  const s = String(url || "");
  const m = s.match(/\/(?:explore|discovery\/item|note)\/([0-9a-zA-Z]{16,})/);
  if (m) return m[1];
  const q = s.match(/[?&]noteId=([0-9a-zA-Z]{16,})/);
  return q ? q[1] : "";
}
/* 主页页签：fav=收藏 / like=喜欢 */
export function tabOf(url) {
  const m = String(url || "").match(/[?&]tab=([A-Za-z_]+)/);
  return m ? m[1] : "";
}
export function isCollectPage(url) {
  const t = tabOf(url);
  return /^(fav|fav_?list|like|collect)$/i.test(t) || /\/user\/profile\/[0-9a-zA-Z]+\/(fav|like)/i.test(String(url || ""));
}
const SAME_XHS = (a, b) => {
  const ia = noteOf(a), ib = noteOf(b);
  if (ia && ib) return ia === ib;
  const ua = userOf(a), ub = userOf(b);
  return !!ua && ua === ub;
};

const HOOK = [
  "(function(){"
  , "  if (window.__xhsHooked) return; window.__xhsHooked = 1;"
  , "  window.__xhsCap = [];"
  , "  var RE = /\/api\/sns\/web\//;"
  , "  function keep(u, j) { try { window.__xhsCap.push({ u: String(u), j: j }); if (window.__xhsCap.length > 400) window.__xhsCap.shift(); } catch (e) {} }"
  , "  var of = window.fetch;"
  , "  window.fetch = function () {"
  , "    var a = arguments[0]; var u = (a && a.url) || a;"
  , "    var pr = of.apply(this, arguments);"
  , "    try { if (RE.test(String(u))) pr.then(function (r) { try { r.clone().json().then(function (j) { keep(u, j); }); } catch (e) {} }); } catch (e) {}"
  , "    return pr;"
  , "  };"
  , "  var oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;"
  , "  XMLHttpRequest.prototype.open = function (m, u) { this.__u = u; return oo.apply(this, arguments); };"
  , "  XMLHttpRequest.prototype.send = function () {"
  , "    var self = this;"
  , "    this.addEventListener(\"load\", function () { try { if (RE.test(String(self.__u))) keep(self.__u, JSON.parse(self.responseText)); } catch (e) {} });"
  , "    return os.apply(this, arguments);"
  , "  };"
  , "})();"
].join('\n');

// 页面内取数：把捕获到的响应与 SSR 状态一起遍历，挑出图文笔记（去重）
const READ = [
  "(function(){"
  , "  var acc = window.__xhsAcc; if (!acc) { acc = window.__xhsAcc = { parsed: 0, ssr: 0, ssrN: 0, seen: {}, list: [] }; }"
  , "  function unwrap(v, d) {"
  , "    if (!v || d > 5) return v;"
  , "    if (typeof v !== \"object\" || Array.isArray(v)) return v;"
  , "    var ks = Object.keys(v);"
  , "    var hasV = Object.prototype.hasOwnProperty.call(v, \"_value\");"
  , "    var hasW = Object.prototype.hasOwnProperty.call(v, \"value\");"
  , "    if (hasV || (hasW && ks.length <= 3)) return unwrap(hasV ? v._value : v.value, d + 1);"
  , "    return v;"
  , "  }"
  , "  function imgsOf(nc) {"
  , "    var list = nc.image_list || nc.imageList || [];"
  , "    var us = [];"
  , "    for (var i = 0; i < list.length; i++) {"
  , "      var im = unwrap(list[i], 0) || {};"
  , "      var u = \"\";"
  , "      var info = im.info_list || im.infoList || [];"
  , "      for (var k = 0; k < info.length; k++) {"
  , "        var inf = unwrap(info[k], 0) || {};"
  , "        var scene = String(inf.image_scene || inf.imageScene || \"\");"
  , "        if (scene === \"WB_DFT\" || scene === \"CRD_WM_DFT\") { u = inf.url || u; break; }"
  , "      }"
  , "      if (!u) u = im.url_default || im.urlDefault || im.url_pre || im.urlPre || \"\";"
  , "      if (u) us.push(String(u));"
  , "    }"
  , "    return us;"
  , "  }"
  , "  function take(nc) {"
  , "    nc = unwrap(nc, 0);"
  , "    if (!nc || typeof nc !== \"object\") return;"
  , "    var nid = String(nc.note_id || nc.noteId || nc.id || \"\");"
  , "    var type = String(nc.type || \"\").toLowerCase();"
  , "    if (type === \"video\") return;"
  , "    var imgs = imgsOf(nc);"
  , "    if (!imgs.length) { var cv = unwrap(nc.cover, 0) || {}; var cu = cv.url_default || cv.urlDefault || cv.url_pre || cv.urlPre || ''; if (!cu) { var cinfo = cv.info_list || cv.infoList || []; for (var q1 = 0; q1 < cinfo.length; q1++) { var qi = unwrap(cinfo[q1], 0) || {}; if (qi.url) { cu = qi.url; break; } } } if (cu) imgs = [String(cu)]; }"
  , "    if (!nid) return;   // 没有 noteId 的卡片没法定位详情, 这一条才是真没用"
  , "    var key = nid;"
  , "    if (acc.seen[key]) return;"
  , "    acc.seen[key] = 1;"
  , "    var u = unwrap(nc.user, 0) || {};"
  , "    var tags = [];"
  , "    var tl = nc.tag_list || nc.tagList || [];"
  , "    for (var i2 = 0; i2 < tl.length; i2++) { var t2 = unwrap(tl[i2], 0) || {}; var nm = t2.name || t2.tag_name || t2.tagName || \"\"; if (nm) tags.push(String(nm)); }"
  , "    acc.list.push({ id: nid, xsec: String(nc.xsecToken || nc.xsec_token || \"\"), type: type || \"normal\", title: String(nc.display_title || nc.displayTitle || nc.title || \"\"), desc: String(nc.desc || \"\"), nick: String(u.nickname || u.nick_name || u.name || \"\"), uid: String(u.user_id || u.userId || \"\"), imgs: imgs, tags: tags, t: Number(nc.time || nc.last_update_time || nc.lastUpdateTime || 0) || 0 });"
  , "  }"
  , "  function walk(o, d) {"
  , "    o = unwrap(o, d);"
  , "    if (!o || d > 14) return;"
  , "    if (Array.isArray(o)) { for (var i = 0; i < o.length; i++) walk(o[i], d + 1); return; }"
  , "    if (typeof o !== \"object\") return;"
  , "    var nc = o.note_card || o.noteCard;"
  , "    if (nc) take(nc);"
  , "    if ((o.note_id || o.noteId) && (o.image_list || o.imageList)) take(o);"
  , "    for (var k in o) {"
  , "      if (k === \"note_card\" || k === \"noteCard\" || k === \"image_list\" || k === \"imageList\") continue;"
  , "      walk(o[k], d + 1);"
  , "    }"
  , "  }"
  , "  try { var capsAll = window.__xhsCap || []; var caps = capsAll.slice(acc.parsed); acc.parsed = capsAll.length; for (var i3 = 0; i3 < caps.length; i3++) { if (caps[i3]) walk(unwrap(caps[i3].j, 0), 0); } } catch (e) {}"
  , "  try { var st2 = unwrap(window.__INITIAL_STATE__, 0) || {}; var nref = unwrap((st2.user || {}).notes, 0); var groups0 = Array.isArray(nref) ? nref : []; var total0 = 0; for (var gx = 0; gx < groups0.length; gx++) { var ga = unwrap(groups0[gx], 0); total0 += Array.isArray(ga) ? ga.length : (ga ? 1 : 0); } if (!acc.ssr || total0 > (acc.ssrN || 0)) { acc.ssr = 1; acc.ssrN = total0; for (var gi = 0; gi < groups0.length; gi++) { var gg = unwrap(groups0[gi], 0); var arr = Array.isArray(gg) ? gg : [gg]; for (var ci = 0; ci < arr.length; ci++) { var it0 = unwrap(arr[ci], 0) || {}; var nc0 = unwrap(it0.noteCard || it0.note_card, 0) || it0; if (nc0 && (nc0.noteId || nc0.note_id || nc0.id)) take(nc0); } } } } catch (e) {}"
  , "  try { var st3 = unwrap(window.__INITIAL_STATE__, 0) || {}; var nmap = unwrap((st3.note || {}).noteDetailMap, 0) || {}; for (var k3 in nmap) { var ent3 = unwrap(nmap[k3], 0) || {}; var nt3 = unwrap(ent3.note || ent3, 0) || {}; if (nt3 && (nt3.noteId || nt3.note_id)) take(nt3); } } catch (e) {}"
  , "  var nick = \"\";"
  , "  try { var st = unwrap(window.__INITIAL_STATE__, 0) || {}; var up = unwrap(st.user && (st.user.userPageData || st.user.user_page_data), 0) || {}; var bi = unwrap(up.basic_info || up.basicInfo, 0) || {}; nick = String(bi.nickname || bi.nick_name || bi.name || \"\"); } catch (e) {}"
  , "  if (!nick) { try { var f0 = acc.list[0]; if (f0 && f0.nick) nick = String(f0.nick); } catch (e) {} }"
  , "  return JSON.stringify({ items: acc.list, nick: nick, title: String(document.title || \"\"), url: String(location.href), loginHint: /扫码登录|登录后查看消息|手机号登录/.test(String(document.body.innerText || \"\")), notFound: (/\\/404/.test(String(location.href)) || /error_code=300031|当前笔记暂时无法浏览/.test(String(location.href) + String(document.body.innerText || \"\"))), caps: (window.__xhsCap || []).length });"
  , "})()"
].join('\n');

const JUMP_BOTTOM = "window.scrollTo(0, document.documentElement.scrollHeight)";

function clean(s, n) {
  return String(s || "").replace(/https?:\/\/\S+/g, " ").replace(/[\\/:*?\"<>|#]/g, " ").replace(/\s+/g, " ").trim().slice(0, n || 24);
}
let CACHE_MEM = null;
const FAIL_CACHE = {};   // 失败也记 60 秒: 解析按钮会连续问三次(元数据/章节/预览), 不能每次都重开浏览器
function loadPageCache() { try { return JSON.parse(fs.readFileSync(PAGECACHE, 'utf8') || '{}'); } catch (e) { return {}; } }
function loadImgs() { try { return JSON.parse(fs.readFileSync(IMGCACHE, 'utf8') || '{}'); } catch (e) { return {}; } }
function imgsGet(id) {
  const h = loadImgs()[id];
  if (h && Date.now() - (h.at || 0) < 6 * 3600 * 1000 && h.imgs && h.imgs.length) return h.imgs;   // 单篇详情 6 小时: 笔记内容基本不变, 别半小时就重抓一遍
  return null;
}
function imgsSet(id, imgs) {
  if (!id || !imgs || !imgs.length) return;
  try { const all = loadImgs(); all[id] = { at: Date.now(), imgs: imgs }; fs.writeFileSync(IMGCACHE, JSON.stringify(all)); } catch (e) {}
}

function allGet(key) { try { const h = JSON.parse(fs.readFileSync(ALLCACHE, 'utf8') || '{}')[key]; if (h && Date.now() - (h.at || 0) < 6 * 3600 * 1000 && h.imgs && h.imgs.length) return h.imgs; } catch (e) {} return null; }   // 6 小时: 勾完页再慢慢下也不会错位
function allSet(key, imgs) { try { const all = JSON.parse(fs.readFileSync(ALLCACHE, 'utf8') || '{}'); all[key] = { at: Date.now(), imgs: imgs }; fs.writeFileSync(ALLCACHE, JSON.stringify(all)); } catch (e) {} }

function pageLoad(url) {
  const hit = loadPageCache()[url];
  if (hit && Date.now() - (hit.at || 0) < CACHE_MS) return hit.data;
  return null;
}
function pageSave(url, data) {
  try { const all = loadPageCache(); all[url] = { at: Date.now(), data: data }; fs.writeFileSync(PAGECACHE, JSON.stringify(all)); } catch (e) {}
}
export function clearCache(url) {
  try { const all = loadPageCache(); let hit = false; if (all[url]) { delete all[url]; hit = true; } if (hit) fs.writeFileSync(PAGECACHE, JSON.stringify(all)); } catch (e) {}
  CACHE_MEM = null;
}

/* 后台标签: Target.createTarget 带 background:true —— 不抢焦点, 窗口画面也不翻转。
   以前借空白标签或用户正开的标签去 navigate, 每篇详情都把页面切走一次, 看着晃眼。 */
/* 关一个 ws 并等它真的关掉。不等就 process.exit() 时，Windows 上会触发 libuv 的
   "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)" 直接 abort，已下完的图会被判失败。 */
function closeWs(ws) {
  return new Promise((res) => {
    let d = false;
    const fin = () => { if (d) return; d = true; res(true); };
    try {
      ws.onmessage = null;
      ws.onclose = fin;
      ws.onerror = fin;
      if (ws.readyState === 3) return fin();
      ws.close();
      const t = setTimeout(fin, 300); if (t.unref) t.unref();
    } catch (e) { fin(); }
  });
}
async function browserCall(method, params) {
  const v = await (await fetch('http://127.0.0.1:' + PORT + '/json/version', { signal: AbortSignal.timeout(3000) })).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  try {
    await new Promise((res, rej) => { ws.onopen = () => res(true); ws.onerror = () => rej(new Error('browser ws error')); });
    return await new Promise((res, rej) => {
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id === 1) { if (m.error) rej(new Error(JSON.stringify(m.error))); else res(m.result); }
      };
      ws.send(JSON.stringify({ id: 1, method: method, params: params || {} }));
    });
  } finally {
    // 等 ws 真正关掉再往下走: 直接 close 后立刻 process.exit() 会触发 libuv 的 UV_HANDLE_CLOSING 断言
    await closeWs(ws);
  }
}
async function newBackgroundTab(url) {
  try {
    const r = await browserCall('Target.createTarget', { url: url || 'about:blank', background: true });
    return (r && r.targetId) || '';
  } catch (e) { return ''; }
}
async function closeTargetById(tid) {
  if (!tid) return;
  try { await browserCall('Target.closeTarget', { targetId: tid }); } catch (e) {}
}
/* 链接里的分享令牌：小红书从 2024 年起，笔记页不带 xsec_token 一律跳 404（error_code=300031）。 */
const XSEC_RE = /[?&]xsec_token=([^&#\s]+)/;
export function xsecOf(url) { const m = String(url || '').match(XSEC_RE); return m ? decodeURIComponent(m[1]) : ''; }

/* 每条 CDP 调用都压一个超时：标签被关掉/页面跳转打断时，原来那条 promise 会永远不 settle，
   Node 事件循环一空就以「unsettled top-level await」退出（退出码 13），界面上什么都看不到。 */
const CDP_MS = 20000;
function withTimeout(p, ms, label) {
  return new Promise((res, rej) => {
    let done = false;
    const t = setTimeout(() => { if (done) return; done = true; rej(new Error(label + '超时(' + Math.round(ms / 1000) + '秒)')); }, ms);
    p.then((v) => { if (done) return; done = true; clearTimeout(t); res(v); },
           (e) => { if (done) return; done = true; clearTimeout(t); rej(e); });
  });
}
function guardPage(pg) {
  const rawSend = pg.send.bind(pg), rawEv = pg.ev.bind(pg);
  pg.send = (m, p) => withTimeout(rawSend(m, p), CDP_MS, '浏览器接口 ' + m);
  pg.ev = (e, t) => withTimeout(rawEv(e, t), CDP_MS, '页面取数');
  return pg;
}
async function withPage(fn, tabId) {
  const pg = guardPage(await openPage(PORT, tabId || null));
  try { return await fn(pg); } finally { try { await pg.close(); } catch (e) {} }
}
async function readPage(pg) {
  try { const s = String(await pg.ev(READ) || ''); return s ? JSON.parse(s) : null; } catch (e) { return null; }
}

/* 打开（或复用）页面并采样。rounds>0 = 只快速采样（App 点「解析」时用），0 = 尽量滚到底 */
async function grab(url, rounds) {
  const bad = FAIL_CACHE[url];
  if (bad && Date.now() - bad.at < 60000) throw new Error(bad.msg);
  if (CACHE_MEM && CACHE_MEM.url === url && Date.now() - CACHE_MEM.at < CACHE_MS) return CACHE_MEM.data;
  const disk = pageLoad(url);
  if (disk) { CACHE_MEM = { url: url, at: Date.now(), data: disk }; return disk; }
  const opened = await findOpenTab(url, SAME_XHS);
  const reused = !!opened;
  const mineTab = opened ? '' : await newBackgroundTab(url);
  const tabId = opened ? opened.id : mineTab;
  if (!tabId) throw new Error('没法开后台标签（浏览器没响应 Target.createTarget）');
  let got = null;
  try {
    got = await withPage(async (pg) => {
      await pg.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK }).catch(() => {});
      if (!reused) await pg.send('Page.navigate', { url: url }).catch(() => {});
      else {
        const now = await readPage(pg);
        if (now && now.items && now.items.length) return now;
        await pg.send('Page.reload', {}).catch(() => {});
      }
      let best = null, partial = null;
      let lastN = 0, stable = 0;
      for (let i = 0; i < 48; i++) {
        await sleep(250);
        const j = await readPage(pg);
        if (!j) continue;
        partial = j;
        const n = (j.items || []).length;
        if (n > lastN) { lastN = n; stable = 0; best = j; continue; }   // 还在出数据, 继续等
        if (n > 0) { stable++; if (stable >= 8) break; }               // 连续 2 秒没有新增 = 加载完了
        else if (i >= 7 && j.loginHint) { break; }                     // 停在登录墙: 别白等
      }
      if (!best) {
        const d = partial ? (' caps=' + (partial.caps || 0) + ' title=' + String(partial.title || '').slice(0, 40)) : '';
        const msg = (partial && partial.notFound)
          ? ('小红书把这条笔记跳到了 404（error_code 300031「当前笔记暂时无法浏览」）。两种可能：① 链接里缺 xsec_token —— 小红书现在必须带分享令牌才给看笔记页，请在浏览器里打开这条笔记 → 分享 → 复制链接，回来粘那个带 xsec_token 的地址（作者主页链接不受影响）；② 这条笔记已被删除或设成仅自己可见') + d
          : ('没读到小红书数据（先在调试浏览器登录小红书；笔记页还需确认这条笔记公开可见）' + d);
        FAIL_CACHE[url] = { at: Date.now(), msg: msg };
        throw new Error(msg);
      }
      if (!noteOf(url)) {
        const maxRounds = rounds > 0 ? 8 : 40;
        const idleLimit = rounds > 0 ? 4 : 8;
        let idle = 0, last = best.items.length;
        for (let r = 0; r < maxRounds; r++) {
          await pg.ev('window.scrollBy(0, 1800)').catch(() => {});
          let grew = false;
          for (let k = 0; k < 4; k++) {
            await sleep(400);
            const j = await readPage(pg);
            if (!j) continue;
            if ((j.items || []).length > last) { last = j.items.length; best = j; grew = true; break; }
          }
          if (grew) { idle = 0; continue; }
          if ((idle + 1) % 3 === 0) await pg.ev(JUMP_BOTTOM).catch(() => {});
          idle++;
          if (idle >= idleLimit) break;
        }
        const fin = await readPage(pg);
        if (fin && (fin.items || []).length >= best.items.length) best = fin;
      }
      return best;
    }, tabId);
  } finally {
    await closeTargetById(mineTab);
  }
  const urlXsec = xsecOf(url);
  if (urlXsec) for (const it of (got.items || [])) if (it && !it.xsec) it.xsec = urlXsec;
  CACHE_MEM = { url: url, at: Date.now(), data: got };
  pageSave(url, got);
  return got;
}

function wantRounds(url) {
  if (noteOf(url)) return 0;
  return String(process.env.FETCH_PROBE || '') === '1' ? 3 : 0;
}

export async function resolve(url) {
  const got = await grab(url, wantRounds(url));
  const collect = isCollectPage(url) || isCollectPage(got.url || '');
  const one = noteOf(url) || ((collect || userOf(url)) ? '' : noteOf(got.url || ''));
  let it = {};
  if (one) {
    // 严格按笔记 id 定位: 找不到就报错, 绝不回落到 items[0] ——
    // 那是浏览器里"当前显示的另一条笔记", 会把别人的标题和图片当成本篇。
    const hit = got.items.find((x) => x.id === one);
    if (!hit) throw new Error('页面里没找到这条笔记（id ' + one + '）：标签可能停在别的笔记上，或页面没加载完。');
    it = hit;
  } else it = got.items[0] || {};
  const nick = clean(it.nick || got.nick || '', 40);
  if (!nick && !one) throw new Error('没读出小红书昵称（页面可能没加载完，或需要登录）');
  let title = nick || clean(it.title, 40) || clean(it.desc, 40);
  if (!one && collect) title = nick ? (nick + '的收藏') : title;
  if (one) { const t = clean(it.title, 40) || clean(it.desc, 40); if (t && t !== nick) title = t; }
  const tags = [];
  for (const tg of (it.tags || [])) { const v = clean(tg, 24); if (v && tags.indexOf(v) < 0) tags.push(v); }
  return { title: title || '小红书', author: nick || '', desc: String(it.desc || ''), cover: (it.imgs && it.imgs[0]) || null, status: '小红书' + (nick ? ' / ' + nick : ''), tags: tags };
}

// 详情页 SSR: noteDetailMap[noteId].note.imageList —— 主页卡片只给封面, 整篇的图只能进详情页拿
const READ_DETAIL = [
  "(function(){"
  , "  function u(v,d){ if(!v||d>6) return v; if(typeof v!=='object'||Array.isArray(v)) return v; try{ if(Object.prototype.hasOwnProperty.call(v,'_value')) return u(v._value,d+1); if(Object.prototype.hasOwnProperty.call(v,'value')&&Object.keys(v).length<=3) return u(v.value,d+1);}catch(e){} return v; }"
  , "  function pick(im){ im = u(im,0)||{}; var list = im.info_list || im.infoList || []; for (var i=0;i<list.length;i++){ var inf=u(list[i],0)||{}; var scene=String(inf.image_scene||inf.imageScene||''); if (scene==='WB_DFT'||scene==='CRD_WM_DFT') { if (inf.url) return String(inf.url); } } return String(im.url_default||im.urlDefault||im.url_pre||im.urlPre||''); }"
  , "  var id = window.__xhsWant || '';"
  , "  var s = u(window.__INITIAL_STATE__,0) || {};"
  , "  var map = u(((s.note||{}).noteDetailMap),0) || {};"
  , "  var entry = id ? map[id] : null;"
  , "  if (!entry && !id) { var ks = Object.keys(map||{}); if (ks.length) entry = map[ks[0]]; }"
  , "  var note = u(entry && (entry.note || entry),0);"
  , "  if (!note) return JSON.stringify({ ok: false });"
  , "  var list = note.imageList || note.image_list || [];"
  , "  var imgs = [];"
  , "  for (var i=0;i<list.length;i++){ var uu = pick(list[i]); if (uu) imgs.push(uu); }"
  , "  var usr = u(note.user,0) || {};"
  , "  var tags = []; var tl = note.tagList || note.tag_list || []; for (var j=0;j<tl.length;j++){ var t=u(tl[j],0)||{}; var nm=t.name||t.tagName||''; if(nm) tags.push(String(nm)); }"
  , "  return JSON.stringify({ ok: true, id: String(note.noteId||note.note_id||id), title: String(note.title||note.displayTitle||''), desc: String(note.desc||''), imgs: imgs, nick: String(usr.nickname||usr.nick_name||''), uid: String(usr.userId||usr.user_id||''), tags: tags });"
  , "})()"
].join('\n');

function explorerOf(it) {
  const nid = String((it && it.id) || '');
  const xsec = String((it && it.xsec) || '');
  return 'https://www.xiaohongshu.com/explore/' + nid + (xsec ? ('?xsec_token=' + encodeURIComponent(xsec) + '&xsec_source=pc_user') : '');
}

// 批量取详情: 只借一个标签, 逐篇原地 navigate + 读 SSR。
// 每篇单独借标签会不停开关窗口, 一篇 1 秒变 3 秒, 还容易把用户正在看的页面顶掉。
async function detailMany(items) {
  const list = (items || []).filter((x) => x && x.id);
  if (!list.length) return [];
  const tabId = await newBackgroundTab(explorerOf(list[0]));
  if (!tabId) throw new Error('没法开后台标签（浏览器没响应 Target.createTarget）');
  const out = [];
  let pg = null;
  try {
    pg = await openPage(PORT, tabId);
    await pg.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK }).catch(() => {});
    for (const it of list) {
      const hitImgs = imgsGet(String(it.id));
      if (hitImgs) { out.push({ ok: true, id: String(it.id), imgs: hitImgs }); continue; }
      await pg.send('Page.navigate', { url: explorerOf(it) }).catch(() => {});
      await pg.ev('window.__xhsWant = ' + JSON.stringify(String(it.id))).catch(() => {});
      let got = false;
      for (let i = 0; i < 12; i++) {
        await sleep(250);
        let j = null;
        try { j = JSON.parse(String(await pg.ev(READ_DETAIL) || '') || '{}'); } catch (e) {}
        if (j && j.ok && j.imgs && j.imgs.length) { imgsSet(String(it.id), j.imgs); out.push(j); got = true; break; }
      }
      if (!got) out.push({ ok: false, id: String(it.id) });
    }
  } finally {
    try { if (pg) pg.close(); } catch (e) {}
    await closeTargetById(tabId);
  }
  return out;
}

async function detailOf(noteId, xsec) {
  const got = await detailMany([{ id: noteId, xsec: xsec }]);
  return got[0] || null;
}
export async function chapters(url) {
  const got = await grab(url, wantRounds(url));
  const collect = isCollectPage(url) || isCollectPage(got.url || '');
  const one = noteOf(url) || (collect ? '' : noteOf(got.url || ''));
  let list = got.items.slice();
  if (one) {
    const hit = list.filter((x) => x.id === one);
    if (!hit.length) throw new Error('这条小红书笔记没读出图片（可能已删除、仅粉丝可见，或这是视频笔记）');
    list = hit;
  } else if (!collect) {
    const uid = userOf(url) || '';
    const own = uid ? list.filter((x) => !x.uid || x.uid === uid) : list;
    if (own.length) list = own;
  }
  if (!list.length) throw new Error('这个号里没找到图文笔记（小红书视频笔记不收）');
  list.sort((a, b) => (b.t || 0) - (a.t || 0));
  const chaps = list.map((x, i) => ({
    id: x.id,
    title: clean(x.title, 24) || clean(x.desc, 24) || ('n' + x.id),
    cover: (x.imgs && x.imgs[0]) || '',
    url: explorerOf(x),   // 带上 xsec_token: 裸 /explore/<id> 会被小红书跳到 404
    extra: (x.imgs && x.imgs.length > 1) ? (x.imgs.length + ' 图') : '进详情取图',
    index: i + 1, order: i + 1,
    _xhs: { id: x.id, xsec: x.xsec || '', imgs: x.imgs || [], needsDetail: !(x.imgs && x.imgs.length > 1) },
  }));
  if (!one && chaps.length > 1) {
    chaps.unshift({
      id: 'ALL', title: '【全部】' + chaps.length + ' 篇', cover: (chaps[0] && chaps[0].cover) || '',
      url: url, extra: chaps.length + ' 篇', index: 0, order: 0,
      _xhs: { all: list.map((x) => ({ id: x.id, xsec: x.xsec || '' })) },
    });
  }
  return chaps;
}

export async function images(chapter) {
  const x = chapter && chapter._xhs;
  if (!x) throw new Error('这条笔记没有图片数据');
  const wrap = (arr) => arr.map((u) => ({ url: u, headers: { Referer: 'https://www.xiaohongshu.com/' } }));
  if (x.all && x.all.length) {
    const key = String(chapter.url || '') + '|' + x.all.length;   // 用「主页地址 + 篇数」当指纹: 顺序抖动不影响命中, 增删作品时才失效
    const hitAll = allGet(key);
    if (hitAll) return wrap(hitAll);
    const got = await detailMany(x.all);
    const bad = got.filter((g) => !g || !g.ok || !g.imgs || !g.imgs.length);
    if (bad.length) {
      throw new Error('有 ' + bad.length + ' 篇详情没取到图（' + bad.slice(0, 2).map((b) => (b && b.id) || '?').join('、') + '）：可能被小红书限流了。已取到的图片都在缓存里，在下载面板勾「重新获取链接内容」再试，只会补缺的那几篇');
    }
    const out = [];
    const seen = {};
    for (const d of got) for (const u of d.imgs) { if (!u || seen[u]) continue; seen[u] = 1; out.push(u); }
    if (!out.length) throw new Error('没取到图片（详情页可能需要登录）');
    allSet(key, out);
    return wrap(out);
  }
  if (!x.needsDetail && x.imgs && x.imgs.length) return wrap(x.imgs);
  const d = await detailOf(x.id, x.xsec);
  if (d && d.imgs && d.imgs.length) return wrap(d.imgs);
  if (x.imgs && x.imgs.length) return wrap(x.imgs);
  throw new Error('这条笔记没取到图片（详情页可能需要登录）');
}
