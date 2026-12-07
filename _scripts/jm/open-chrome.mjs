
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanProfileCache } from './profile-cache.mjs';
import { requireBrowser } from '../lib/browser.mjs';

// 不再写死安装位置: 装在 %LOCALAPPDATA% / D 盘 / 32 位 都能找到; 找不到就明确报错退出
const CHROME = requireBrowser('chrome', '调试浏览器(禁漫/推特/抖音枚举)');
// 代理: 主进程传 MANGA_PROXY 下来; 独立跑时沿用旧的 7890
const rawPx = Object.prototype.hasOwnProperty.call(process.env, 'MANGA_PROXY') ? String(process.env.MANGA_PROXY || '') : 'http://127.0.0.1:7890';
const PX_URL = (!rawPx || rawPx === 'off' || rawPx === 'none' || rawPx === 'direct') ? '' : (/^https?:\/\//i.test(rawPx) ? rawPx : 'http://' + rawPx);
const WORK = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.resolve(WORK, '..', '..');
const CACHE = path.join(LIB, '_cache');   // 登录态与临时产物统一放项目根的 _cache/(不再散在 _scripts/jm 里)
const PROFILE = path.join(CACHE, 'chrome-profile');
const PORT = 9333;
const ARGV = process.argv.slice(2);
const argOf = (k, dv) => { const i = ARGV.indexOf('--' + k); return i >= 0 ? ARGV[i + 1] : dv; };
// 默认还是禁漫(给一键下载用); 传 --url <别的站> 就只是"后台开个浏览器/开个标签", 不走禁漫那套进门流程
const START = argOf('url') || process.env.JM_START_URL || 'https://18comic.vip/';
const isJM = /18comic/i.test(START);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// Node 24 在 fetch 的 keep-alive 连接还没关干净时直接 process.exit, 会踩 libuv 断言:
// Assertion failed: !(handle->flags & UV_HANDLE_CLOSING) (win/async.c:94), 进程以 0xC0000409 崩掉。
// 退出前先让事件循环把连接收尾, 再真正 exit。
const quit = async (code) => { await sleep(400); process.exit(code); };
fs.mkdirSync(PROFILE, { recursive: true });

/* 代理探活：只有真能连上才把 --proxy-server 交给浏览器。
   反例(用户反馈 2026-12-07)：设置里留着默认 7890，但代理软件换了端口、或者用 TUN 模式不监听本地端口，
   浏览器被强行指到 7890 之后连百度都打不开；而手动开的浏览器走系统代理 / TUN，一切正常。
   连不上就不写这个参数，让浏览器跟随系统代理(与用户手动能开的路径一致)。 */
async function proxyAlive(pxUrl) {
  let u = null;
  try { u = new URL(pxUrl); } catch (e) { return false; }
  const host = u.hostname || '127.0.0.1';
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  return await new Promise((resolve) => {
    const s = net.connect({ host: host, port: port });
    const done = (v) => { try { s.destroy(); } catch (e) {} resolve(v); };
    s.setTimeout(900, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

function logLaunch(obj) {
  // 远程诊断靠这个文件: 用户反馈"点开的浏览器打不开网页"时, 先看这次启动到底用了哪条代理
  try {
    fs.mkdirSync(path.join(LIB, '_logs'), { recursive: true });
    fs.appendFileSync(path.join(LIB, '_logs', 'browser-launch.log'),
      '[' + new Date().toISOString() + '] chrome ' + JSON.stringify(obj) + '\n');
  } catch (e) {}
}

async function pickProxy() {
  if (!PX_URL) { console.log('[代理] 直连(未配置代理)'); logLaunch({ proxy: 'direct', source: 'none' }); return ''; }
  if (await proxyAlive(PX_URL)) { console.log('[代理] ' + PX_URL); logLaunch({ proxy: PX_URL, reachable: true }); return PX_URL; }
  console.log('[代理] ' + PX_URL + ' 连不上(端口没监听/代理软件没开)，改用系统代理启动浏览器');
  logLaunch({ proxy: PX_URL, reachable: false, fallback: 'system' });
  return '';
}

async function version() { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version', { signal: AbortSignal.timeout(1500) }); return await r.json(); } catch { return null; } }
let v = await version();
if (!v) {
  cleanProfileCache(PROFILE, { limitMB: 400 });   // 超过 400MB 先清一次缓存(只删缓存, 不动登录态)
  const PX = await pickProxy();
  spawn(CHROME, [
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    '--disk-cache-size=209715200',
    ...(PX ? ['--proxy-server=' + PX, '--proxy-bypass-list=127.0.0.1;localhost'] : []),
    '--no-first-run', '--no-default-browser-check',
    '--window-size=1300,950', '--window-position=60,40', '--lang=zh-CN',
    START
  ], { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 60 && !(await version()); i++) await sleep(500);
}
v = await version();
console.log('chrome=' + (v ? v.Browser : 'NOT-UP') + ' port=' + PORT);
const pageKey = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '');
if (!isJM) {   // 非禁漫: 直接停在目标页, 不碰禁漫首页, 也不做 18 岁/弹窗/登录预处理
  // 冷启动时窗口的第一页本来就 spawn 成了 START, 先找它并前置;
  // 找不到(浏览器早就开着、停在别的页)才新开一个标签。
  // 以前这里无条件 /json/new, 冷启动会多留一个同 URL 标签。
  let hit = null;
  try {
    const lr = await fetch('http://127.0.0.1:' + PORT + '/json/list', { signal: AbortSignal.timeout(2500) });
    const list = lr.ok ? await lr.json() : [];
    hit = (list || []).find((t) => t.type === 'page' && pageKey(t.url) === pageKey(START)) || null;
  } catch (e) {}
  if (hit) {
    try { await fetch('http://127.0.0.1:' + PORT + '/json/activate/' + hit.id); } catch (e) {}
    console.log('已打开(复用首标签): ' + START);
    await quit(0);
  }
  const enc = encodeURIComponent(START);
  let t = null;
  try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + enc, { method: 'PUT' }); if (r.ok) t = await r.json(); } catch (e) {}
  if (!t) { try { const r2 = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + enc, { signal: AbortSignal.timeout(4000) }); if (r2.ok) t = await r2.json(); } catch (e) {} }
  console.log('新标签: ' + (t ? String(t.url).slice(0, 70) : '(没开成)'));
  if (t && t.id) { try { await fetch('http://127.0.0.1:' + PORT + '/json/activate/' + t.id); console.log('已前置窗口'); } catch (e) {} }
  console.log('已打开: ' + START);
  await quit(0);
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map();
    ws.onopen = () => resolve({
      send(method, params) { return new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params: params || {} })); }); },
      close() { try { ws.close(); } catch {} }
    });
    ws.onerror = () => reject(new Error('ws error'));
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } };
  });
}
const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
const page = list.find(t => t.type === 'page' && !t.url.startsWith('devtools://')) || list.find(t => t.type === 'page');
const cdp = await connect(page.webSocketDebuggerUrl);
await cdp.send('Network.enable');
await cdp.send('Page.enable');
await cdp.send('Page.navigate', { url: START });
const ev = async (e) => { const r = await cdp.send('Runtime.evaluate', { expression: e, returnByValue: true }); return r.result && r.result.value; };
let title = '';
for (let i = 0; i < 30; i++) {
  await sleep(2000);
  title = String(await ev('document.title') || '');
  console.log(i + ' title=' + title + ' href=' + String(await ev('location.href')));
  if (title && !/Just a moment|请稍候|Checking|Attention Required/i.test(title)) break;
}
await cdp.send('Page.bringToFront');
const html = String(await ev('document.documentElement.outerHTML') || '');
fs.mkdirSync(CACHE, { recursive: true });
fs.writeFileSync(path.join(CACHE, 'home.html'), html, 'utf8');
console.log('title=' + title + ' len=' + html.length + ' 已登录=' + (/退出|登出/i.test(html)));
console.log('loginHref=' + JSON.stringify((html.match(/href="[^"]*login[^"]*"/i) || [])[0] || 'none'));
// 顺手把弹窗关掉、过 18 岁、并尝试用浏览器已保存的账号登录
try {
  const mod = await import('./cdp.mjs');
  await mod.preparePage({ ev: ev, send: (m, p2) => cdp.send(m, p2) }, { log: (x) => console.log(x) });
} catch (e2) { console.log('[页面] 预处理跳过: ' + String(e2.message).slice(0, 60)); }
cdp.close();
