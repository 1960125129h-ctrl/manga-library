// 登录态公共能力: 每个站点的 cookie 存一个文件, 适配器按域名取用
// 文件位置: _scripts/sites/cookies/<host>.txt   (由 node _scripts\jm\site-login.mjs <站点> 抓取)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'cookies');
export function hostOf(url) {
  try { return new URL(String(url)).host.replace(/^www\./, ''); } catch (e) { return String(url || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''); }
}
export function cookieFile(host) { return path.join(DIR, host + '.txt'); }
export function cookiesFor(host) {
  try { return fs.readFileSync(cookieFile(host), 'utf8').trim(); } catch (e) { return ''; }
}
export function cookieHeader(host) {
  const ck = cookiesFor(host);
  return ck ? { Cookie: ck } : {};
}
export function saveCookies(host, str) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(cookieFile(host), String(str || ''), 'utf8');
  return cookieFile(host);
}
export function hasLogin(host) {   // 粗略判断: 有 token/session 之类的 cookie 就算登录了
  const ck = cookiesFor(host);
  return /(token|session|auth|passport|remember|login|member|user|uid|key)/i.test(ck);
}

/* 本机还没有该站登录态时, 自动去正在运行的调试浏览器里取一次。
   起因(用户反馈): 界面引导「点开浏览器登录」, 用户登录完、窗口也不关, 却仍报「需要登录」——
   因为登录态只存在浏览器的 profile 里, 没有任何环节把它写进 cookies 文件。
   浏览器没开、或那个窗口里其实没登录, 就静默返回原值, 不影响原来的流程。 */
async function grabFromDebugBrowser(host) {
  let openPage = null;
  try { ({ openPage } = await import('../jm/cdp.mjs')); } catch (e) { return ''; }
  for (const port of [9333, 9334]) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(1200) }); if (!r.ok) continue; } catch (e) { continue; }
    let p = null;
    try {
      p = await openPage(port);
      try { await p.send('Network.enable'); } catch (e) {}
      const ck = await p.send('Network.getCookies', { urls: ['https://' + host + '/', 'http://' + host + '/'] });
      const list = (ck && ck.cookies) || [];
      const str = list.map((c) => c.name + '=' + c.value).join('; ');
      if (str) return str;
    } catch (e) {
      // 这个端口不可用: 不是 CDP、没有页面目标、或者刚被关掉 —— 换下一个
    } finally { try { if (p) p.close(); } catch (e) {} }
  }
  return '';
}
export async function ensureCookies(host, opts) {
  const o = opts || {};
  const cur = cookiesFor(host);
  if (/(token|session|auth|passport|remember|login|member|user|uid)/i.test(cur)) return cur;   // 已有登录态, 不折腾
  const str = await grabFromDebugBrowser(host);
  if (!str) return cur;
  try { saveCookies(host, str); } catch (e) {}
  if (typeof o.log === 'function') o.log('[登录态] 已从调试浏览器取到 ' + host + ' 的 cookie（' + str.split('; ').length + ' 条）');
  return str;
}
export function cookieNames(host) {
  return cookiesFor(host).split(/;\s*/).map((c) => c.split('=')[0]).filter(Boolean);
}
