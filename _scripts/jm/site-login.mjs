#!/usr/bin/env node
/**
 * 通用登录态抓取: 把某个站点在调试浏览器里的 cookie 存下来, 给适配器用。
 * 用法:
 *   node _scripts\jm\site-login.mjs https://www.manhuagui.com/          # 直接抓(自动挑有登录态的那个调试浏览器)
 *   node _scripts\jm\site-login.mjs manhuagui.com --wait               # 没登录就先打开页面等你登录(最多 5 分钟)
 *   node _scripts\jm\site-login.mjs komiic.cc --edge                    # 强制用 Edge(9334)
 *   node _scripts\jm\site-login.mjs komiic.cc --chrome                  # 强制用 Chrome(9333)
 * 存到: _scripts\sites\cookies\<域名>.txt   (适配器通过 sites/cookies.mjs 自动读取)
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openPage, sleep } from './cdp.mjs';
import { hostOf, saveCookies, hasLogin } from '../sites/cookies.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const raw = argv.filter((a) => a.indexOf('--') !== 0)[0] || '';
if (!raw) { console.error('用法: node _scripts\\jm\\site-login.mjs <站点域名或链接> [--wait] [--edge]'); process.exit(1); }
const useEdge = argv.includes('--edge');
const useChrome = argv.includes('--chrome');
const WAIT = argv.includes('--wait');
/* 端口自动选择(用户反馈: 在 Edge 里登录后直接跑本脚本, 默认只找 Chrome 的 9333, 抓到的却是空 cookie,
   最后下载那边报「需要登录」。现在: 显式 --edge/--chrome 优先; 否则挑唯一活着的; 两个都活着时挑已经有登录态的那个。) */
const PORTS = [9333, 9334];
const nameOf = (pt) => (pt === 9334 ? 'Edge' : 'Chrome');
const LOGIN_RE = /(token|session|auth|passport|remember|login|member|user|uid|key)/i;
let PORT = useEdge ? 9334 : (useChrome ? 9333 : 0);
const url = /^https?:\/\//i.test(raw) ? raw : ('https://' + raw.replace(/^\/+/, '') + '/');
const host = hostOf(url);

async function up(pt) { try { const r = await fetch('http://127.0.0.1:' + pt + '/json/version', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch (e) { return false; } }
async function startBrowser(pt) {
  spawnSync(process.execPath, [path.join(HERE, pt === 9334 ? 'open-edge.mjs' : 'open-chrome.mjs'), '--url', url], { stdio: 'inherit', env: { ...process.env, JM_PORT: String(pt) } });
  for (let i = 0; i < 60 && !(await up(pt)); i++) await sleep(500);
  return await up(pt);
}
// 只读这个调试浏览器里该站点的 cookie, 不导航、不关标签(close 只断 ws)
async function peek(pt) {
  try {
    const p0 = await openPage(pt);
    let ck = null;
    try { ck = await p0.send('Network.getCookies', { urls: [url] }); } finally { try { p0.close(); } catch (e) {} }
    const list = (ck && ck.cookies) || [];
    return { list: list, str: list.map((c) => c.name + '=' + c.value).join('; ') };
  } catch (e) { return { list: [], str: '' }; }
}

if (!PORT) {
  const alive = [];
  for (const pt of PORTS) if (await up(pt)) alive.push(pt);
  if (alive.length === 1) {
    PORT = alive[0];
    console.log('调试浏览器: ' + nameOf(PORT) + '(端口 ' + PORT + ')');
  } else if (alive.length > 1) {
    let best = alive[0], bestScore = -1;
    const detail = [];
    for (const pt of alive) {
      const k = await peek(pt);
      const hasLogin = LOGIN_RE.test(k.str);
      detail.push(nameOf(pt) + ' ' + k.list.length + ' 条' + (hasLogin ? '(含登录态)' : ''));
      const score = (hasLogin ? 100000 : 0) + k.list.length;
      if (score > bestScore) { bestScore = score; best = pt; }
    }
    PORT = best;
    console.log('两个调试浏览器都开着(' + detail.join(' / ') + '), 选用 ' + nameOf(PORT) + '(端口 ' + PORT + ')');
  } else {
    PORT = 9333;
    console.log('调试浏览器(Chrome, 端口 9333)没开, 正在启动 ...');
    if (!(await startBrowser(PORT))) { console.error('浏览器没起来, 中止'); process.exit(1); }
  }
} else if (!(await up(PORT))) {
  console.log('调试浏览器(' + nameOf(PORT) + ', 端口 ' + PORT + ')没开, 正在启动 ...');
  if (!(await startBrowser(PORT))) { console.error('浏览器没起来, 中止'); process.exit(1); }
}

const p = await openPage(PORT);
try { await p.send('Page.navigate', { url: url }); } catch (e) {}
await sleep(3500);

async function grab() {
  const ck = await p.send('Network.getCookies', { urls: [url] });
  const list = ck.cookies || [];
  const str = list.map((c) => c.name + '=' + c.value).join('; ');
  return { list: list, str: str };
}

let g = await grab();
if (WAIT && g.str.indexOf('=') < 0) console.log('页面还没有 cookie, 等你在浏览器里登录 ...');
if (WAIT) {
  const t0 = Date.now();
  while (Date.now() - t0 < 5 * 60 * 1000) {
    if (hasLoginStr(g.str)) break;
    await sleep(5000);
    const g2 = await grab();
    if (g2.str.length > g.str.length) { g = g2; console.log('  cookie 有更新(' + g2.list.length + ' 条), 继续等或按 Ctrl+C 结束 ...'); }
    if (hasLoginStr(g.str)) break;
  }
}
function hasLoginStr(str) { return /(token|session|auth|passport|remember|login|member|user|uid|key)/i.test(str); }

const file = saveCookies(host, g.str);
console.log('站点: ' + host + ' | cookie ' + g.list.length + ' 条, ' + g.str.length + ' 字节');
console.log('cookie 名: ' + g.list.map((c) => c.name).slice(0, 10).join(', '));
console.log('存放: ' + path.relative(path.resolve(HERE, '..', '..'), file));
console.log(hasLoginStr(g.str) ? '登录态: 看着像已登录 ✓' : '登录态: 没看到 token/session 类 cookie —— 若这本要登录才能看, 请先在浏览器里登录再重跑一次');
process.exit(0);
