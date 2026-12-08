// 跨站搜索: node _scripts\sites\search.mjs --keyword "琉璃龙龙" [--sites zaimanhua,komiic] [--lib "<书库根>"]
// 输出 @@RESULT@@{...}: 按"同一个作品"聚合, 每组列出各站结果; 顺带标记是否已在库中
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadTables, matchWT, loadAliasCache } from '../tags.mjs';
import { ADAPTERS } from './index.mjs';
// 网络错误说人话: fetch 只给 "fetch failed", 真正原因(ECONNREFUSED 127.0.0.1:7890)藏在 err.cause 里。
// 内联而不是 import lib/proxy.mjs: 本文件属于 sites/(可热更), 依赖 lib/ 会在热更后 ERR_MODULE_NOT_FOUND。
function netErr(e) {
  if (!e) return '未知错误';
  let s = String((e && e.message) || e);
  const c = e && e.cause;
  const code = String((c && c.code) || '');
  if (c) {
    const addr = String(c.address || c.hostname || ''), port = String(c.port || '');
    const where = addr && port ? addr + ':' + port : addr;
    const detail = [code, where].filter(Boolean).join(' ');
    if (detail && s.indexOf(code || where) < 0) s += '（' + detail + '）';
  }
  if (/ECONNREFUSED/i.test(s + ' ' + code)) s += ' — 代理端口没服务在监听，检查「设置 → 代理」';
  else if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT/i.test(s + ' ' + code)) s += ' — 连不上该站，可能需要在「设置 → 代理」配好代理';
  else if (!c && /fetch failed/i.test(s)) s += ' — 连不上该站，检查代理设置';
  return s;
}
const SELF = fileURLToPath(import.meta.url);
/* 代理重建: 跨站搜索里 Pixiv / nhentai / E-Hentai 都在墙外, 必须走代理;
   而 Node 的 NODE_USE_ENV_PROXY 只在进程启动时读一次, 所以这里像 fetch-book 那样重启自己一次。
   之前没有这段: 主进程只传了 MANGA_PROXY, 没传 HTTP(S)_PROXY / NODE_USE_ENV_PROXY,
   结果是墙外三个站全部直连, 8 秒竞速一过就报「超时」—— 看起来像站点慢, 其实是根本没走代理。
   内联而非 import ../lib/proxy.mjs: 本文件在 sites/(可热更), 依赖 lib/ 会在热更后 ERR_MODULE_NOT_FOUND。 */
const PROXY_PORTS = [7890, 7891, 7897, 7892, 1080, 10808, 20171, 33210, 8889, 6152];
const isDirectPx = (raw) => { const s = String(raw == null ? '' : raw).trim().toLowerCase(); return !s || s === 'off' || s === 'none' || s === 'direct'; };
const normPx = (raw) => { const s = String(raw == null ? '' : raw).trim(); if (!s) return ''; return /^[a-z0-9+.\-]+:\/\//i.test(s) ? s : 'http://' + s; };
const loopbackPx = (h) => /^(127\.\d+\.\d+\.\d+|localhost|::1|0\.0\.0\.0)$/i.test(String(h || ''));
function portAlive(host, port, ms) {
  return new Promise((res) => {
    let s = null;
    const done = (v) => { try { if (s) s.destroy(); } catch (e) {} res(v); };
    try { s = net.connect({ host: host, port: Number(port) }); } catch (e) { return res(false); }
    s.setTimeout(ms || 900, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}
function pxParts(u0) {
  try {
    const u = new URL(normPx(u0));
    const p = String(u.protocol || '').toLowerCase();
    return { host: u.hostname || '127.0.0.1', port: Number(u.port) || (p === 'https:' ? 443 : (/^socks/.test(p) ? 1080 : 80)) };
  } catch (e) { return null; }
}
function sysProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = String(out || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!m) return '';
    let v = m[1].trim();
    if (v.indexOf('=') >= 0) { const map = {}; v.split(';').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) map[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim(); }); v = map.https || map.http || ''; }
    return v ? normPx(v) : '';
  } catch (e) { return ''; }
}
async function pickProxy(preferRaw, log) {
  const note = typeof log === 'function' ? log : () => {};
  const wantDirect = isDirectPx(preferRaw);
  const prefer = wantDirect ? '' : normPx(preferRaw);
  if (prefer) {
    const p0 = pxParts(prefer);
    if (p0 && await portAlive(p0.host, p0.port, 900)) return prefer;
    note('[代理] 配置的 ' + prefer + ' 连不上（本机该端口没有服务在监听）');
  } else if (wantDirect) return '';
  const pp = prefer ? pxParts(prefer) : { host: '127.0.0.1', port: 0 };
  const host = (pp && loopbackPx(pp.host)) ? pp.host : '127.0.0.1';
  if (!pp || loopbackPx(pp.host)) {
    for (const port of PROXY_PORTS) {
      if (pp && Number(pp.port) === Number(port)) continue;
      if (!(await portAlive(host, port, 500))) continue;
      note('[代理] 自动选中 http://' + host + ':' + port);
      return 'http://' + host + ':' + port;
    }
  }
  const sy = sysProxy();
  if (sy && (!prefer || normPx(sy) !== prefer)) {
    const sp = pxParts(sy);
    if (sp && await portAlive(sp.host, sp.port, 900)) { note('[代理] 改用系统代理 ' + sy); return sy; }
  }
  note('[代理] 没找到可用代理，本次走直连（墙外站点会失败）');
  return '';
}

if (process.env.JM_PROXY_READY !== '1') {
  const rawPx = Object.prototype.hasOwnProperty.call(process.env, 'MANGA_PROXY') ? String(process.env.MANGA_PROXY || '') : 'http://127.0.0.1:7890';
  const px = await pickProxy(rawPx, (s) => console.log(s));
  console.log('[代理] 本次使用 ' + (px || '直连'));
  const env2 = { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', JM_PROXY_READY: '1' };
  if (px) { env2.HTTP_PROXY = px; env2.HTTPS_PROXY = px; env2.NODE_USE_ENV_PROXY = '1'; env2.MANGA_PROXY = px; }
  else { delete env2.HTTP_PROXY; delete env2.HTTPS_PROXY; delete env2.NODE_USE_ENV_PROXY; env2.MANGA_PROXY = 'off'; }
  const r0 = spawnSync(process.execPath, [SELF, ...process.argv.slice(2)], { stdio: 'inherit', env: env2 });
  process.exit(r0.status || 0);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : (d || ''); };
const KEY = String(arg('keyword')).trim();
const LIB = arg('lib') ? path.resolve(arg('lib')) : path.resolve(HERE, '..', '..');
const only = String(arg('sites')).split(/[,，\s]+/).filter(Boolean);
if (!KEY) { console.log('用法: node search.mjs --keyword "关键词" [--sites zaimanhua,komiic]'); process.exit(1); }

const T2S = { '龍': '龙', '龍': '龙', '樂': '乐', '國': '国', '學': '学', '會': '会', '體': '体', '實': '实', '員': '员', '話': '话', '書': '书', '網': '网', '電': '电', '視': '视', '覺': '觉', '點': '点', '裝': '装', '樣': '样', '關': '关', '無': '无', '與': '与', '為': '为', '東': '东', '銀': '银', '魂': '魂', '傳': '传', '戰': '战', '記': '记', '頭': '头', '條': '条', '經': '经', '過': '过', '開': '开', '閉': '闭', '間': '间', '陽': '阳', '陰': '阴', '風': '风', '雲': '云', '飛': '飞', '馬': '马', '鳥': '鸟', '魚': '鱼', '黑': '黑', '紅': '红', '綠': '绿', '藍': '蓝', '黃': '黄', '髮': '发', '女': '女', '男': '男' };
function s2s(t) { let o = ''; for (const c of String(t || '')) o += (T2S[c] || c); return o; }
function norm(t) {
  return s2s(String(t || '').toLowerCase())
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ')
    .replace(/[\s\-_·・:：!！?？'"“”‘’,，.。/、|+]+/g, '')
    .replace(/第\d+[话話卷]/g, '');
}
function grams(t) { const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; }
function sim(a, b) {
  const A = grams(norm(a)), B = grams(norm(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach((x) => { if (B.has(x)) inter++; });
  return inter / (A.size + B.size - inter);
}
const tables = loadTables(LIB);
const alias = loadAliasCache(path.resolve(HERE, '..'));
// 别名扩展: 关键词能对上表里的作品/角色时, 把它的别名一起搜(中/日/英文都能命中)
function expand(kw) {
  const out = [kw];
  const hit = matchWT(kw, tables, alias);
  const names = [];
  for (const w of tables.作品) if (w.名 === hit.work) { names.push(w.名); (w.别名 || []).forEach((x) => names.push(x)); (alias[w.名] || []).forEach((x) => names.push(x)); }
  for (const c of tables.角色) if (c.名 === hit.char) { names.push(c.名); (c.别名 || []).forEach((x) => names.push(x)); }
  for (const n of names) if (n && out.indexOf(n) < 0 && n.length >= 2) out.push(n);
  return out.slice(0, 4);
}
const KEYS = expand(KEY);

const sites = ADAPTERS.filter((a) => typeof a.search === 'function' && (!only.length || only.indexOf(a.id) >= 0));
const errors = [], items = [];
await Promise.all(sites.map(async (a) => {
  for (const kw of KEYS) {
    try {
      const r = await Promise.race([
        a.search(kw, 1),
        new Promise((_, rej) => setTimeout(() => rej(new Error('超时')), 8000)),
      ]);
      for (const it of (r || [])) {
        const t = String(it.title || '');
        const rel = Math.max(sim(KEY, t), s2s(norm(t)).indexOf(s2s(norm(KEY))) >= 0 ? 0.9 : 0);
        if (rel >= 0.2 || t.indexOf(KEY) >= 0) items.push(Object.assign({ site: a.id, label: a.label, kw: kw, rel: Math.round(rel * 100) / 100 }, it));   // 站点的搜索很糊, 本地按相关度筛一道
      }
      if (r && r.length) break;   // 这个关键词有结果就不用再试别名
    } catch (e) { errors.push(a.label + '(「' + kw + '」): ' + netErr(e).slice(0, 120)); }
  }
}));

// 已在库中?
const libNames = [];
try { const j = JSON.parse(fs.readFileSync(path.join(LIB, 'library.json'), 'utf8')); for (const k of Object.keys(j.comics || {})) libNames.push(k.replace(/^漫画\//, '')); } catch (e) {}
function inLib(title) {
  const a = norm(title);
  if (!a) return false;
  for (const n of libNames) {
    const b = norm(n);
    if (!b) continue;
    if (b === a) return true;
    if (a.length >= 6 && b.indexOf(a) >= 0) return true;
    if (b.length >= 6 && a.indexOf(b) >= 0) return true;
    if (sim(name0(n), name0(title)) >= 0.8) return true;   // 繁简/顺序差异兜底
  }
  return false;
}
function name0(x) { return s2s(String(x || '')); }

// 聚合: 先按规范作品名, 再按标题相似度
const groups = [];
for (const it of items) {
  const wk = matchWT(it.title, tables, alias).work || '';
  let g = null;
  for (const gg of groups) {
    if (wk && gg.work && gg.work === wk) { g = gg; break; }
    if (wk && gg.work === wk) { g = gg; break; }
    if (!wk && !gg.work && sim(gg.items[0].title, it.title) >= 0.6) { g = gg; break; }
  }
  if (!g) { g = { work: wk, items: [] }; groups.push(g); }
  if (!g.work && wk) g.work = wk;
  it.inLib = inLib(it.title);
  if (!g.items.some((x) => x.url === it.url)) g.items.push(it);
}
groups.sort((a, b) => (b.items.length - a.items.length) || String(a.items[0].title).localeCompare(String(b.items[0].title), 'zh'));
const out = {
  ok: true, keyword: KEY, used: KEYS, sites: sites.map((a) => a.id), labels: sites.map((a) => a.label),
  total: items.length, groups: groups.slice(0, 40), errors: errors.slice(0, 6),
};
for (const g of out.groups) g.name = g.work || g.items[0].title;
console.log('搜「' + KEY + '」(实际用: ' + KEYS.join(' / ') + ') → ' + items.length + ' 条, 归成 ' + groups.length + ' 组');
if (errors.length) console.log('  有站点报错: ' + errors.join(' ; '));
console.log('@@RESULT@@' + JSON.stringify(out));
