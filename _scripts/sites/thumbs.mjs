// 缩略图 worker: 主进程按行喂 {"url","referer","cookie"} 进来, 这里串行拉图写盘, 回 {"ok","key","ext","bytes"}
// 为什么要单独一个进程: NODE_USE_ENV_PROXY 必须在进程启动时就在环境里, 主进程起不来第二次
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { spawnSync, execFileSync } from 'node:child_process';

const SELF = fileURLToPath(import.meta.url);

/* ---------- 代理探测(自带实现, 不依赖本目录以外的文件) ----------
   理由同 fetch-book.mjs: 热更新只推 _scripts/sites/*.mjs, 不推 lib/, 所以这段必须自足。
   以前这里把 127.0.0.1:7890 写死, 用户端代理装在 7897 或没开代理时整片缩略图变 X。 */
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
function sysProxy() {   // Windows 系统代理; PAC 拿不到端口, 不解析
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
    const pp0 = pxParts(prefer);
    if (pp0 && await portAlive(pp0.host, pp0.port, 900)) return prefer;
    note('[代理] 配置的 ' + prefer + ' 连不上（本机该端口没有服务在监听）');
  } else if (wantDirect) return '';
  const pp = prefer ? pxParts(prefer) : { host: '127.0.0.1', port: 0 };
  const host = (pp && loopbackPx(pp.host)) ? pp.host : '127.0.0.1';
  if (!pp || loopbackPx(pp.host)) {
    for (const port of PROXY_PORTS) {
      if (pp && Number(pp.port) === Number(port)) continue;
      if (!(await portAlive(host, port, 500))) continue;
      const u = 'http://' + host + ':' + port;
      note('[代理] 自动选中 ' + u + '（按常见端口探测到）');
      return u;
    }
  }
  const sy = sysProxy();
  if (sy && (!prefer || normPx(sy) !== prefer)) {
    const sp = pxParts(sy);
    if (sp && await portAlive(sp.host, sp.port, 900)) { note('[代理] 改用系统代理 ' + sy); return sy; }
  }
  note('[代理] 没找到可用代理，本次走直连');
  return '';
}
if (process.env.JM_PROXY_READY !== '1') {
  // 以前这里把 7890 写死: 用户端代理装在 7897 / 或没开代理时, 缩略图整片变 X。用同一套探活逻辑。
  const rawPx = Object.prototype.hasOwnProperty.call(process.env, 'MANGA_PROXY') ? String(process.env.MANGA_PROXY || '') : 'http://127.0.0.1:7890';
  const px = await pickProxy(rawPx, (s) => console.error(s));
  console.error('[代理] 本次使用 ' + (px || '直连'));
  const env2 = { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', JM_PROXY_READY: '1' };
  if (px) { env2.HTTPS_PROXY = px; env2.HTTP_PROXY = px; env2.NODE_USE_ENV_PROXY = '1'; env2.MANGA_PROXY = px; }
  else { delete env2.HTTPS_PROXY; delete env2.HTTP_PROXY; delete env2.NODE_USE_ENV_PROXY; env2.MANGA_PROXY = 'off'; }
  const r0 = spawnSync(process.execPath, [SELF], { stdio: 'inherit', env: env2 });
  process.exit(r0.status || 0);
}
const LIB = path.resolve(SELF, '..', '..', '..');
const DIR = path.join(LIB, '_thumbs', 'preview');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const key = (u) => crypto.createHash('sha1').update(String(u)).digest('hex').slice(0, 24);
const extOf = (u, ct) => {
  const m = String(u).split('?')[0].match(/\.(jpe?g|png|webp|gif)$/i);
  if (m) return m[1].toLowerCase().replace('jpeg', 'jpg');
  if (/png/i.test(ct || '')) return 'png';
  if (/gif/i.test(ct || '')) return 'gif';
  if (/webp/i.test(ct || '')) return 'webp';
  return 'jpg';
};
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const cookieCache = {};
function cookieFor(referer) {
  try {
    const host = new URL(referer).host.replace(/^www\./, '');
    if (host in cookieCache) return cookieCache[host];
    let ck = '';
    try { ck = fs.readFileSync(path.join(LIB, '_scripts', 'sites', 'cookies', host + '.txt'), 'utf8').trim(); } catch (e) {}
    cookieCache[host] = ck;
    return ck;
  } catch (e) { return ''; }
}
async function one(job) {
  const url = String(job.url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, id: job.id, msg: '不是 http(s) 地址' };
  const referer = String(job.referer || '') || (/(t|i)\d*\.nhentai\.net/.test(url) ? 'https://nhentai.net/' : '');
  const k = key(url);
  for (const e of ['webp', 'jpg', 'png', 'gif']) {
    const f = path.join(DIR, k + '.' + e);
    try { if (fs.existsSync(f) && fs.statSync(f).size > 60) return { ok: true, id: job.id, key: k, ext: e, bytes: fs.statSync(f).size, cached: true }; } catch (e2) {}
  }
  const ck = cookieFor(referer || url);
  const headers = { 'User-Agent': UA, 'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' };
  if (referer) headers.Referer = referer;
  if (ck) headers.Cookie = ck;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(url, { headers, redirect: 'follow', signal: ctl.signal });
    if (!r.ok) return { ok: false, id: job.id, msg: 'HTTP ' + r.status };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 60) return { ok: false, id: job.id, msg: '响应太小(' + buf.length + ')' };
    const ext = extOf(url, r.headers.get('content-type'));
    fs.mkdirSync(DIR, { recursive: true });
    const dst = path.join(DIR, k + '.' + ext);
    fs.writeFileSync(dst + '.part', buf);
    fs.renameSync(dst + '.part', dst);
    return { ok: true, id: job.id, key: k, ext: ext, bytes: buf.length };
  } catch (e) {
    return { ok: false, id: job.id, msg: String((e && e.message) || e).slice(0, 120) };
  } finally { clearTimeout(timer); }
}
let pending = 0, stdinClosed = false;
const maybeExit = () => { if (stdinClosed && pending === 0) process.exit(0); };
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const s = String(line).trim();
  if (!s) return;
  let job = {};
  try { job = JSON.parse(s); } catch (e) { return; }
  if (job.ping) { say({ ok: true, id: job.id, pong: true }); return; }
  pending++;
  one(job).then(say).catch((e) => say({ ok: false, id: job && job.id, msg: String((e && e.message) || e).slice(0, 120) }))
    .finally(() => { pending--; maybeExit(); });
});
process.stdin.on('close', () => { stdinClosed = true; maybeExit(); });
say({ ok: true, ready: true });
