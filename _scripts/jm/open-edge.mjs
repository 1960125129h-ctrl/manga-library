
// 用 Edge 跑调试会话(禁漫登录态在 Edge 里)
// 关键: Edge 136+ 在"默认用户数据目录"下会静默忽略 --remote-debugging-port,
// 所以这里把 Edge 的登录态(profile)复制一份到 _scripts\jm\edge-profile, 用副本启动。
// 复制需要 Edge 没在运行(否则 Cookies 被独占锁)。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requireBrowser } from '../lib/browser.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.JM_PORT || '9334', 10);
const ARGV = process.argv.slice(2);
const argOf = (k, dv) => { const i = ARGV.indexOf('--' + k); return i >= 0 ? ARGV[i + 1] : dv; };
// 默认还是禁漫首页(一键下载用); 传 --url <别的站> 就直接开那一页, 不走禁漫的 18 岁/登录预处理
const START = argOf('url') || 'https://18comic.vip/';
const isJM = /18comic|jmcomic/i.test(START);
// 不再写死安装位置(Edge 现在也会装到 Program Files / %LOCALAPPDATA%); 找不到就明确报错退出
const EDGE = requireBrowser('edge', 'Edge 调试会话(禁漫登录态)');
// 代理: 与 open-chrome.mjs 一致，用主进程传下来的 MANGA_PROXY(设置里可改)。
// 以前这里写死 http://127.0.0.1:7890，用户在设置里换了端口或关掉代理，这个 Edge 实例仍然被强塞 7890，
// 结果窗口里连百度都打不开，而手动打开的 Edge 走系统代理一切正常(用户反馈 2026-12-07)。
const rawPx = Object.prototype.hasOwnProperty.call(process.env, 'MANGA_PROXY') ? String(process.env.MANGA_PROXY || '') : 'http://127.0.0.1:7890';
const PX_URL = (!rawPx || rawPx === 'off' || rawPx === 'none' || rawPx === 'direct') ? '' : (/^https?:\/\//i.test(rawPx) ? rawPx : 'http://' + rawPx);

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
const SRC = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data');
const DST = path.join(HERE, '..', '..', '_cache', 'edge-profile');   // 与 chrome-profile 一起放项目根的 _cache/
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// 同 open-chrome.mjs: Node 24 的 fetch 连接没关干净就 exit 会踩 libuv 断言(0xC0000409)
const quit = async (code) => { await sleep(400); process.exit(code); };

function activeProfile() {
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(SRC, 'Local State'), 'utf8'));
    return (ls.profile && ls.profile.last_used) || 'Default';
  } catch (e) { return 'Default'; }
}
async function portUp() { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version', { signal: AbortSignal.timeout(1200) }); return r.ok; } catch (e) { return false; } }

if (await portUp()) { console.log('[edge] 调试端口 ' + PORT + ' 已经在跑'); await quit(0); }

const prof = activeProfile();
fs.mkdirSync(path.join(DST, prof, 'Network'), { recursive: true });
const files = [
  ['Local State', 'Local State'],
  [prof + '\\Preferences', prof + '\\Preferences'],
  [prof + '\\Secure Preferences', prof + '\\Secure Preferences'],
  [prof + '\\Network\\Cookies', prof + '\\Network\\Cookies'],
];
let copied = 0, locked = '';
for (const [a, b] of files) {
  const s = path.join(SRC, a), d = path.join(DST, b);
  try { if (fs.existsSync(s)) { fs.copyFileSync(s, d); copied++; } } catch (e) { if (String(e.message).indexOf('EBUSY') >= 0 || String(e.message).indexOf('busy') >= 0) locked = a; }
}
// 以前的写法是"复制不到就 quit(2)"，但 Edge 平时就开着，Cookies 一定被锁 ——
// 结果用户点站名永远打不开，且错误只打在 stdout（main.js 用 stdio:'ignore' 全丢了）。
// 现在改成：能复制就复制，复制不到就用上次的副本继续启动，最差是"未登录但页面能开"。
const log = [];
if (locked) {
  log.push('登录态文件被占用(Edge 正在运行): ' + locked);
  const hasOldCookies = (() => { try { return fs.existsSync(path.join(DST, prof, 'Network', 'Cookies')); } catch (e) { return false; } })();
  log.push(hasOldCookies ? '改用上次同步的登录态副本' : '没有可用登录态，本次以未登录状态打开');
  console.log('[edge] ' + log[log.length - 1]);
}
console.log('[edge] 已从 Edge 的 ' + prof + ' 复制登录态(' + copied + ' 个文件)');

// 先定代理(探活不通过就退回系统代理)，再写启动日志 —— 日志里要记的是最终用了哪条
let PX = PX_URL;
if (PX && !(await proxyAlive(PX))) {
  console.log('[edge] 代理 ' + PX + ' 连不上(端口没监听/代理软件没开)，改用系统代理启动');
  PX = '';
} else {
  console.log('[edge] 代理 ' + (PX || '直连(未配置)'));
}
const LOGF = path.join(HERE, '..', '..', '_logs', 'edge-launch.log');
try { fs.mkdirSync(path.dirname(LOGF), { recursive: true }); fs.appendFileSync(LOGF, '[' + new Date().toISOString() + '] ' + JSON.stringify({ port: PORT, prof, copied, locked: !!locked, proxy: PX || 'system', notes: log }) + '\n'); } catch (e) {}
const { cleanProfileCache } = await import('./profile-cache.mjs');
cleanProfileCache(DST, { limitMB: 400 });   // 超过 400MB 先清一次缓存(只删缓存, 不动登录态)
spawn(EDGE, [
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + DST,
  '--disk-cache-size=209715200',
  '--profile-directory=' + prof,
  ...(PX ? ['--proxy-server=' + PX, '--proxy-bypass-list=127.0.0.1;localhost'] : []),
  '--no-first-run', '--no-default-browser-check',
  '--window-size=1300,950', '--lang=zh-CN',
  START
], { detached: true, stdio: 'ignore' }).unref();

for (let i = 0; i < 60 && !(await portUp()); i++) await sleep(500);
const up = await portUp();
console.log('[edge] 调试端口 ' + PORT + ': ' + (up ? '已就绪' : '没起来(检查 Edge 路径/杀软拦截)'));
if (isJM) {
  // 顺手: 关弹窗 / 过 18 岁 / 尝试用已保存账号登录
  try {
    const { openPage, preparePage } = await import('./cdp.mjs');
    const pg = await openPage(PORT);
    await new Promise((r) => setTimeout(r, 1500));
    await preparePage(pg, { log: (x) => console.log(x) });
    pg.close();
  } catch (e2) { console.log('[edge] 页面预处理跳过: ' + String(e2.message).slice(0, 60)); }
} else {
  console.log('[edge] 已打开: ' + START);
}
await quit(up ? 0 : 1);