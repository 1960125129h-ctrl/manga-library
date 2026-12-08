/* 代理探测: 给所有需要联网的子进程挑一个「真的有人在监听」的代理。
   起因(用户反馈): 默认硬编码 127.0.0.1:7890, 用户机器上代理软件装在 7897(Clash Verge 默认)、
   或者根本没开代理, 于是每个 fetch 立刻 ECONNREFUSED, 日志里只有一句 "fetch failed",
   下载进程直接以退出码 1 崩掉, 连原因都看不出来。
   做法: 先探配置里的端口(900ms), 不通就在常见端口里找第一个通的, 再退到系统代理, 最后才直连。 */
import net from 'node:net';
import { execFileSync } from 'node:child_process';

// 与 _scripts/jm/jmcomic_dl.py 的 PROXY_PORTS 对齐, 后面几个是其它常见客户端的默认端口
export const CANDIDATE_PORTS = [7890, 7891, 7897, 7892, 1080, 10808, 20171, 33210, 8889, 6152];

export function isDirect(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  return !s || s === 'off' || s === 'none' || s === 'direct';
}

export function normalizeProxy(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  return /^[a-z0-9+.\-]+:\/\//i.test(s) ? s : 'http://' + s;
}

export function isLoopback(host) {
  return /^(127\.\d+\.\d+\.\d+|localhost|::1|0\.0\.0\.0)$/i.test(String(host || ''));
}

export function portOpen(host, port, timeoutMs) {
  return new Promise(function (resolve) {
    let sock = null;
    const done = function (v) { try { if (sock) sock.destroy(); } catch (e) {} resolve(v); };
    try { sock = net.connect({ host: host, port: Number(port) }); } catch (e) { return resolve(false); }
    sock.setTimeout(timeoutMs || 900, function () { done(false); });
    sock.once('connect', function () { done(true); });
    sock.once('error', function () { done(false); });
  });
}

export function proxyParts(pxUrl) {
  try {
    const u = new URL(normalizeProxy(pxUrl));
    const proto = String(u.protocol || '').toLowerCase();
    const defPort = proto === 'https:' ? 443 : (/^socks/.test(proto) ? 1080 : 80);
    return { host: u.hostname || '127.0.0.1', port: Number(u.port) || defPort };
  } catch (e) { return null; }
}

export async function proxyAlive(pxUrl) {
  const p = proxyParts(pxUrl);
  if (!p) return false;
  return await portOpen(p.host, p.port, 900);
}

/* Windows 系统代理(HKCU Internet Settings)。
   PAC 自动配置脚本这里不解析 —— 拿不到具体端口就没法探活, 强行用反而会把请求送进黑洞。 */
export function systemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const q = execFileSync('reg', ['query', key, '/v', 'ProxyServer'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = String(q || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!m) return '';
    let v = m[1].trim();
    if (v.indexOf('=') >= 0) {   // 形如 http=127.0.0.1:7897;https=127.0.0.1:7897
      const map = {};
      v.split(';').forEach(function (kv) { const i = kv.indexOf('='); if (i > 0) map[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim(); });
      v = map.https || map.http || '';
    }
    return v ? normalizeProxy(v) : '';
  } catch (e) { return ''; }
}

/* 挑代理。返回 { url, source, note }, url 为空串表示直连。
   prefer: 配置/环境变量给的地址, 没给时按旧的 7890 当默认值。
   log: 一行一条的中文说明, 调用方决定打到 stdout 还是日志文件。 */
let LAST_PICK = null;
export function proxyInfo() { return LAST_PICK; }
function remembered(r) { LAST_PICK = r; return r; }

export async function resolveProxy(opts) {
  const o = opts || {};
  const log = typeof o.log === 'function' ? o.log : function () {};
  const ports = Array.isArray(o.ports) && o.ports.length ? o.ports : CANDIDATE_PORTS;
  const hasPrefer = o.prefer !== undefined && o.prefer !== null;
  const raw = hasPrefer ? String(o.prefer) : 'http://127.0.0.1:7890';
  const wantDirect = isDirect(raw);
  const prefer = wantDirect ? '' : normalizeProxy(raw);

  if (prefer) {
    if (await proxyAlive(prefer)) return remembered({ url: prefer, source: 'config', note: '' });
    log('[代理] 配置的 ' + prefer + ' 连不上（本机该端口没有服务在监听）');
  } else if (wantDirect) {
    return remembered({ url: '', source: 'direct', note: '配置为直连' });
  }

  const pp = prefer ? proxyParts(prefer) : { host: '127.0.0.1', port: 0 };
  const scanHost = (pp && pp.host && isLoopback(pp.host)) ? pp.host : '127.0.0.1';
  if (!pp || isLoopback(pp.host)) {
    for (let i = 0; i < ports.length; i++) {
      const port = Number(ports[i]);
      if (!port) continue;
      if (pp && Number(pp.port) === port) continue;   // 同一个端口刚探过, 不再重复
      if (!(await portOpen(scanHost, port, 500))) continue;
      const url = 'http://' + scanHost + ':' + port;
      log('[代理] 自动选中 ' + url + '（' + (prefer ? '配置的端口没开' : '未配置代理') + '，按常见端口探测到）');
      return remembered({ url: url, source: 'auto', note: 'auto:' + port });
    }
  }

  const sys = systemProxy();
  if (sys && (!prefer || normalizeProxy(sys) !== prefer)) {
    if (await proxyAlive(sys)) { log('[代理] 改用系统代理 ' + sys); return remembered({ url: sys, source: 'system', note: sys }); }
    log('[代理] 系统代理 ' + sys + ' 也连不上');
  }

  log('[代理] 没找到可用代理，本次走直连（需要代理的站点会失败；可在「设置 → 代理」里填端口，例如 7897）');
  return remembered({ url: '', source: 'direct', note: '' });
}

/* 把 fetch 的 "fetch failed" 翻译成人能看懂的一句。
   Node 的 fetch 把真正的原因藏在 err.cause 里(ECONNREFUSED 127.0.0.1:7890),
   只看 err.message 永远只有四个单词, 用户端根本没法自救。 */
export function netErrText(e) {
  if (!e) return '未知错误';
  let s = String((e && e.message) || e);
  const c = e && e.cause;
  if (c) {
    const code = String(c.code || '');
    const addr = String(c.address || c.hostname || '');
    const port = String(c.port || '');
    const where = addr && port ? (addr + ':' + port) : (addr || '');
    const detail = [code, where].filter(Boolean).join(' ');
    if (detail && s.indexOf(code || where) < 0) s += '（' + detail + '）';
  }
  if (/ECONNREFUSED/i.test(s + ' ' + String((c && c.code) || ''))) {
    s += ' — 代理端口没有服务在监听：请打开代理软件，或到「设置 → 代理」改成实际端口（比如 7897），或填 off 走直连';
  } else if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT/i.test(s + ' ' + String((c && c.code) || ''))) {
    s += ' — 网络连不上这个站点：可能需要在「设置 → 代理」里配好代理';
  }
  // 有些适配器(pixiv)把错误重新包装成一句 'pixiv 网络失败: fetch failed'，cause 就丢了。
  // 这时候退回本次实际用的代理状态，至少让用户知道该去改哪里。
  if (!c && /fetch failed/i.test(s)) {
    const info = proxyInfo();
    if (info && info.source === 'direct') s += '（本次没有可用代理，走的是直连；请在「设置 → 代理」里填好端口，或先打开代理软件）';
    else if (info && info.url) s += '（本次用的是代理 ' + info.url + '，代理转发失败或目标站点不通）';
  }
  return s;
}
