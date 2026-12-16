'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Tray, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { cpSync } = require('node:fs');
const { pathToFileURL, fileURLToPath } = require('node:url');

// 打包版把配置/缓存/进度放在「程序目录\data」里: 整个文件夹拷走就能带走设置。
// 两条约束:
//   ① 卸载时这个 data 目录要保留(安装脚本 installer.nsh 里显式排除了它), 漫画数据更是一个字节都不碰;
//   ② 装在 Program Files 这类不可写位置时自动回落到 %APPDATA%\\shuku-app, 免得启动就崩。
try {
  if (app.isPackaged && !process.env.MANGA_USERDATA) {
    const exeDir = path.dirname(app.getPath('exe'));
    const local = path.join(exeDir, 'data');
    let ok = false;
    try {
      fs.mkdirSync(local, { recursive: true });
      fs.accessSync(local, fs.constants ? fs.constants.W_OK : 2);
      ok = true;
    } catch (e) { ok = false; }
    const pkgProfile = ok ? local : path.join(app.getPath('appData'), 'shuku-app');
    try { fs.mkdirSync(pkgProfile, { recursive: true }); } catch (e) {}
    app.setPath('userData', pkgProfile);
  }
} catch (e) {}

// 验收/多开隔离: MANGA_USERDATA 指向独立目录时, userData 跟着走(单实例锁也在里面)
// 不设这个变量时行为完全不变
try {
  const ud = process.env.MANGA_USERDATA;
  if (ud) { fs.mkdirSync(ud, { recursive: true }); app.setPath('userData', ud); }
} catch (e) {}

// 书库根默认值: 开发版=项目目录; 打包版=我的文档\漫画书库
// (打包版 __dirname 在 asar 里, 上一级是安装目录的 resources —— 那里通常不可写, 不能当默认书库)
const DEFAULT_LIB = (function () {
  if (!app.isPackaged) return path.resolve(__dirname, '..');
  try { return path.join(app.getPath('documents'), '漫画书库'); } catch (e) {}
  try { return path.join(app.getPath('userData'), 'library'); } catch (e) {}
  return path.resolve(__dirname, '..');
})();

function cfgFile() { return path.join(app.getPath('userData'), 'config.json'); }
function readCfg() { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return {}; } }   // 容忍被记事本改成带 BOM 的文件
function writeCfg(c) { try { fs.mkdirSync(path.dirname(cfgFile()), { recursive: true }); fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2), 'utf8'); } catch (e) {} }

let LIB = readCfg().libraryRoot || DEFAULT_LIB;

/* ---------- 环境解析: 代理 / 真实 Node / 打包版资源同步 ---------- */

// 代理: 配置里没写就沿用旧的 127.0.0.1:7890; 写 off 或空串 = 直连
function cfgProxyRaw() {
  let v = 'http://127.0.0.1:7890';
  try { const c = readCfg(); if (Object.prototype.hasOwnProperty.call(c, 'proxy')) v = c.proxy; } catch (e) {}
  return String(v == null ? '' : v).trim();
}
function proxyUrl() {   // 配置值 → 规范化地址; 空串 = 直连
  const s = cfgProxyRaw();
  if (!s || s === 'off' || s === 'none' || s === 'direct') return '';
  return /^https?:\/\//i.test(s) ? s : 'http://' + s;
}
let PROXY_ACTIVE = null;   // 探活之后真正在用的地址; '' = 直连; null = 还没探过
let PROXY_SRC = 'direct';
function proxyEnv() {
  const p = (PROXY_ACTIVE === null) ? proxyUrl() : PROXY_ACTIVE;
  if (!p) return { MANGA_PROXY: 'off' };
  return { HTTP_PROXY: p, HTTPS_PROXY: p, NODE_USE_ENV_PROXY: '1', MANGA_PROXY: p };
}
// 只有探过的值才让子进程跳过探测; 没探过就别贴 JM_PROXY_READY, 让 fetch-book 自己再探一遍
function proxyEnvReady() {
  const e = proxyEnv();
  if (PROXY_ACTIVE !== null) e.JM_PROXY_READY = '1';
  return e;
}
/* 读配置里的代理 + 探活, 结果写进 PROXY_ACTIVE / process.env.MANGA_PROXY。
   启动时跑一次, 设置面板保存代理后再跑一次 —— 以前只在启动时探一次,
   用户后开代理或改端口都得重启应用才生效(用户反馈: 改了没用)。 */
async function applyProxy(kind) {
  const k = kind || '代理';
  let r = null;
  try {
    const m = await import(pathToFileURL(path.join(LIB, '_scripts', 'lib', 'proxy.mjs')).href);
    r = await m.resolveProxy({ prefer: proxyUrl(), log: function (s) { logLine('代理', s); } });
  } catch (e) {
    r = { url: proxyUrl(), source: proxyUrl() ? 'config' : 'direct' };   // 探测模块缺失/异常: 按配置直接用, 别把下载全掐了
    logLine('代理', '[代理] 探测异常, 按配置使用: ' + ((e && e.message) || e));
  }
  PROXY_ACTIVE = String((r && r.url) || '');
  PROXY_SRC = String((r && r.source) || 'direct');
  process.env.MANGA_PROXY = PROXY_ACTIVE || 'off';
  logLine(k === '启动' ? '启动' : '设置', '[代理] 实际使用 ' + (PROXY_ACTIVE || '直连') + '（来源 ' + PROXY_SRC + '）');
  return { ok: true, url: PROXY_ACTIVE, source: PROXY_SRC, cfg: cfgProxyRaw() };
}
/* 上次没探到代理、但配置里确实写了地址(不是 off): 下载前再探一次。
   这就是用户实际踩到的场景 —— 先开书库、后开代理, 老代码整场锁死在直连,
   只能重启应用。现在下一次下载自己会重探, 30 秒内不重复扫端口。 */
let PROXY_LAST_TRY = 0;
async function refreshProxyIfStale() {
  if (PROXY_ACTIVE !== '' || !proxyUrl()) return;
  if (Date.now() - PROXY_LAST_TRY < 30000) return;
  PROXY_LAST_TRY = Date.now();
  try { await applyProxy('下载'); } catch (e) {}
}

// 真实 Node(>=24): 随包 node.exe 优先, 其次 PATH。
// 不能用 Electron 内置 Node 顶替 —— 那是 22, 不认 NODE_USE_ENV_PROXY, 走代理的站会静默失败。
function resolveNodeBin() {
  const cands = [];
  try { if (process.env.MANGA_NODE) cands.push(process.env.MANGA_NODE); } catch (e) {}
  cands.push(path.join(LIB, '_scripts', 'tools', 'node', 'node.exe'));
  try { if (process.resourcesPath) cands.push(path.join(process.resourcesPath, '_scripts', 'tools', 'node', 'node.exe')); } catch (e) {}
  for (const c of cands) { try { if (c && fs.existsSync(c)) return c; } catch (e) {} }
  return 'node';
}

/* 打包版资源同步
   书库目录里的 src/(界面) 和 _scripts/(下载器) 是外壳的附属品: 外壳换版本, 它们必须跟着换。
   以前是"目标不存在才拷", 于是装第二版之后外壳新、界面和脚本永远是首发那版, 且毫无报错。
   现在用资源签名当版本戳: 签名变了覆盖一遍; 用户数据(漫画/进度/收藏/cookies)一个不动。 */
function resSignature() {
  const RES = process.resourcesPath;
  const keys = ['src/index.html', 'src/main.js', 'service-worker.js', 'manifest.webmanifest',
    '_scripts/build-library.mjs', '_scripts/sites/fetch-book.mjs'];
  const parts = [String(app.getVersion())];   // 版本一变就整体重同步
  for (const k of keys) {
    try { const st = fs.statSync(path.join(RES, k)); parts.push(k + ':' + st.size + ':' + Math.floor(st.mtimeMs)); }
    catch (e) { parts.push(k + ':-'); }
  }
  // 只改一个站点适配器时, 上面那几个 key 的 mtime 不会变 -> 签名不变 -> 用户拿不到新版。
  // 所以把 sites/ 与 jm/ 下的脚本按「文件名:大小」也纳入签名。
  for (const dir of ['_scripts/sites', '_scripts/jm']) {
    try {
      const list = fs.readdirSync(path.join(RES, dir)).filter(function (f) { return /\.(mjs|js|py)$/i.test(f); }).sort();
      for (const f of list) {
        try { const st = fs.statSync(path.join(RES, dir, f)); parts.push(dir + '/' + f + ':' + st.size); } catch (e) {}
      }
    } catch (e) {}
  }
  try { return require('node:crypto').createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12); }
  catch (e) { return String(app.getVersion()); }
}
// 书库目录不能选在程序自己的安装目录里(也不能把安装目录包进去):
// 否则首启会把 ~300MB 的 src/_scripts 灌进安装目录, 卸载时又清不掉, 看着就像"卸载不干净"
function badLibraryTarget(p) {
  try {
    const appDir = path.dirname(app.getPath('exe'));
    const a = path.resolve(p).toLowerCase();
    const b = path.resolve(appDir).toLowerCase();
    const within = function (x, y) { return x === y || x.indexOf(y + path.sep) === 0; };
    return within(a, b) || within(b, a);
  } catch (e) { return false; }
}
function copyTree(src, dst, opts) {
  const o = opts || {};
  if (!fs.existsSync(src)) return false;
  if (o.skipIfExists && fs.existsSync(dst)) return false;
  try { fs.mkdirSync(path.dirname(dst), { recursive: true }); } catch (e) {}
  cpSync(src, dst, { recursive: true, force: true, errorOnExist: false, filter: o.filter });
  return true;
}
function copyScripts(src, dst) {   // 覆盖脚本, 但跳过 tools/(几百 MB) 与 node_modules
  if (!fs.existsSync(src)) return false;
  try { fs.mkdirSync(dst, { recursive: true }); } catch (e) {}
  cpSync(src, dst, {
    recursive: true, force: true, errorOnExist: false,
    filter: function (s) {
      const rel = path.relative(src, s);
      if (!rel) return true;
      const segs = rel.split(path.sep);
      return segs.indexOf('tools') < 0 && segs.indexOf('node_modules') < 0;
    }
  });
  return true;
}
function syncLibraryResources(force) {
  if (!app.isPackaged) return false;
  const RES = process.resourcesPath;
  const stampFile = path.join(LIB, '.pkg-version');
  const sig = resSignature();
  let old = '';
  try { old = fs.readFileSync(stampFile, 'utf8').trim(); } catch (e) {}
  if (!old) { try { old = String(readCfg().resSig || ''); } catch (e) {} }   // 书库目录不可写时的兜底
  if (!force && old === sig) return false;
  try { fs.mkdirSync(LIB, { recursive: true }); } catch (e) {}
  const put = function (rel, opts) {
    try {
      const s = path.join(RES, rel), d = path.join(LIB, rel);
      if (opts && opts.onlyIfMissing && fs.existsSync(d)) return;
      if (rel === '_scripts') copyScripts(s, d);
      else copyTree(s, d, opts);
    } catch (e) { logLine('启动', '[资源] ' + rel + ' 同步失败: ' + ((e && e.message) || e)); }
  };
  ['src', 'icons', 'manifest.webmanifest', 'service-worker.js'].forEach(function (r) { put(r); });
  ['library.json', '角色作品表.json', '外部目录.json'].forEach(function (r) { put(r, { onlyIfMissing: true }); });
  put('_scripts');
  copyTree(path.join(RES, '_scripts', 'tools'), path.join(LIB, '_scripts', 'tools'), { skipIfExists: true });
  try { fs.writeFileSync(stampFile, sig, 'utf8'); } catch (e) {}
  try { writeCfg(Object.assign({}, readCfg(), { resSig: sig })); } catch (e) {}
  logLine('启动', '[资源] 已同步到 ' + LIB + ' (sig=' + sig + ')');
  return true;
}

// 渲染层入口与书库数据: 都不再由 build-library 生成内联 HTML, 改成运行时装配
const rendererPath = () => path.join(LIB, 'src', 'index.html');
const manifestPath = () => path.join(LIB, '_manifest.json');
let win = null;
// 单实例: 第二次启动不再开新窗口, 只把已有窗口拉到前面
// (顺便治好一个真问题: 多开会各自抢 9445 调试端口, 导致自动化连到僵尸实例)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (e, argv) => {
    try { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } } catch (e) {}
    // 第二次启动往往就是"又双击了一个压缩包": 把文件交给已在跑的实例, 不再开新窗口
    const f = pickArchiveArg(argv);
    if (f) openArchive(f);
  });
}
let libWatcher = null;
let NODE_BIN = 'node';   // 启动时由 resolveNodeBin() 换成真实 Node(>=24): 随包 node.exe 优先, 其次 PATH
let jmRunning = false;    // 禁漫任务在跑时不让自动刷新把日志冲掉
let dlActive = false;     // 通用下载(fetch-book)任务在跑时不让自动刷新: 与任务生命周期绑定, 不固定 30 分钟
let pendingReload = false;
let rescanInProgress = false;
let reloadTimer = null;
let watchMuteUntil = 0;   // 这段时间内书库.html 被重建也不刷新窗口(自己触发的重建: 删章节等, 免得把用户踢回书架)

/* 书库.html 被重建(更新书库/外部脚本)时自动刷新窗口, 不用手动 F5 */
function watchLibrary() {
  try { if (libWatcher) { libWatcher.close(); libWatcher = null; } } catch (e) {}
  try {
    let t = null;
    libWatcher = fs.watch(LIB, (ev, fn) => {
      if (String(fn) !== '_manifest.json') return;
      if (rescanInProgress || Date.now() < watchMuteUntil) return;            // 显式重建期间由收尾逻辑统一刷新一次
      if (jmRunning || dlActive) { pendingReload = true; return; }   // 任务进行中: 先不发刷新, 免得日志被冲掉
      clearTimeout(t);
      t = setTimeout(() => { try { reload(); } catch (e) {} }, 500);
    });
  } catch (e) {}
}

/* 删章节/删图/重命名后: 异步增量重建。
   原来的实现每本书起一个 node 子进程；短时间改多本书时会重复付脚本加载/启动成本。
   现在把 80ms 内请求的书合并成一次 --only 调用（用 | 分隔），同一本书自动去重。 */
const rebuildBatch = { dirs: new Set(), waiters: new Map(), running: false, timer: null };
function rebuildBooksOnce(dirs) {
  try {
    const script = path.join(LIB, '_scripts', 'build-library.mjs');
    if (!fs.existsSync(script)) return Promise.resolve(false);
    const { spawn } = require('node:child_process');
    watchMuteUntil = Date.now() + 30000;   // 重建期间别让监听把页面刷掉
    return new Promise((res) => {
      const a2 = [script, '--lib', LIB, '--only', dirs.join('|'), '--offline'];
      if (wantSizes()) a2.push('--sizes');
      const p2 = spawn(process.execPath, a2, { cwd: LIB, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      let done = false;
      const finish = (ok) => { if (done) return; done = true; res(ok); };
      p2.on('error', () => finish(false));
      p2.on('exit', (code) => finish(code === 0));
    });
  } catch (e) { return Promise.resolve(false); }
}
function runRebuildBatch() {
  rebuildBatch.timer = null;
  if (rebuildBatch.running || !rebuildBatch.dirs.size) return;
  rebuildBatch.running = true;
  const dirs = Array.from(rebuildBatch.dirs);
  rebuildBatch.dirs.clear();
  const waiters = rebuildBatch.waiters;
  rebuildBatch.waiters = new Map();
  rebuildBooksOnce(dirs).then((ok) => {
    for (const list of waiters.values()) for (const w of list) w(ok);
  }, () => {
    for (const list of waiters.values()) for (const w of list) w(false);
  }).finally(() => {
    rebuildBatch.running = false;
    if (rebuildBatch.dirs.size && !rebuildBatch.timer) {
      rebuildBatch.timer = setTimeout(runRebuildBatch, 80);
    }
  });
}
function rebuildBook(dir) {
  const key = String(dir);
  return new Promise((resolve) => {
    let list = rebuildBatch.waiters.get(key);
    if (!list) { list = []; rebuildBatch.waiters.set(key, list); }
    list.push(resolve);
    rebuildBatch.dirs.add(key);
    if (rebuildBatch.running) return;   // 当前批次结束后会补跑新增的书
    if (!rebuildBatch.timer) rebuildBatch.timer = setTimeout(runRebuildBatch, 80);
  });
}

/* ---------- 文件关联: 双击压缩包用本应用打开 ----------
   Windows 把文件路径当参数传给进程(可能带引号, 也可能混着 Electron 自己的开关)。
   做法: 解压成 漫画/<文件名>/全本/, 再重建这本的书库数据。 */

const ARCHIVE_RE = /\.(cbz|zip)$/i;
const IMG_RE = /\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i;

// 从命令行里挑出真正的压缩包路径(忽略开关和自己的脚本路径)
function pickArchiveArg(argv) {
  const list = Array.isArray(argv) ? argv.slice(1) : [];
  for (const a of list) {
    if (!a || a.charAt(0) === '-') continue;
    if (!ARCHIVE_RE.test(a)) continue;
    try { if (fs.existsSync(a) && fs.statSync(a).isFile()) return a; } catch (e) {}
  }
  return null;
}

// 书库只认"话目录里直接的图", 所以有些包里图放在子目录时要把它们提上来
function flattenChapter(dir) {
  const found = [];
  const walk = (d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const q = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 6) walk(q, depth + 1); }
      else if (IMG_RE.test(e.name)) found.push(q);
    }
  };
  walk(dir, 0);
  const nested = found.filter((q) => path.dirname(q) !== dir);
  if (!nested.length) return 0;   // 本来就是一层的: 一个都不动, 不打扰原来的文件名
  // 有嵌套 -> 整批按自然序重排。只重编嵌套那几张会把页序弄乱
  // (平铺的保留原名 001.jpg, 嵌套的重编成 00001.jpg, 混起来排序就错了)。
  found.sort((a, b) => a.localeCompare(b, 'zh', { numeric: true, sensitivity: 'base' }));
  // 两阶段改名: 先全部挪到临时名, 再落到目标名。
  // 否则"甲的新名字 == 乙的旧名字"时会互相占位, rename 被静默跳过(工程记录里中过)。
  const staged = [];
  found.forEach((src, i) => {
    const tmp = path.join(dir, '__fx' + String(i).padStart(5, '0') + path.extname(src).toLowerCase());
    try { fs.renameSync(src, tmp); staged.push(tmp); } catch (e) {}
  });
  let n = 0;
  for (const tmp of staged) {
    n++;
    try { fs.renameSync(tmp, path.join(dir, String(n).padStart(5, '0') + path.extname(tmp).toLowerCase())); } catch (e) {}
  }
  // 清掉空目录(留着一堆空壳会让书库扫描看着很乱)
  const rmdir = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) if (e.isDirectory()) rmdir(path.join(d, e.name));
    try { if (!fs.readdirSync(d).length && d !== dir) fs.rmdirSync(d); } catch (e) {}
  };
  rmdir(dir);
  return nested.length;
}

// 解压进书库并重建这本的数据。返回 { ok, book, images, flatten, msg }
async function importArchive(file) {
  try {
    const base = path.basename(file).replace(ARCHIVE_RE, '');
    const name = String(base).replace(/[\\/:*?"<>|]/g, '_').replace(/[\s.]+$/, '').slice(0, 120) || '未命名';
    const bookDir = path.join(LIB, '漫画', name);
    const chapDir = path.join(bookDir, '全本');
    fs.mkdirSync(chapDir, { recursive: true });
    const unzipper = require('unzipper');
    await new Promise((res, rej) => {
      fs.createReadStream(file)
        .pipe(unzipper.Extract({ path: chapDir }))
        .on('close', res)
        .on('error', rej);
    });
    const flat = flattenChapter(chapDir);
    const imgs = (() => { try { return fs.readdirSync(chapDir).filter((f) => IMG_RE.test(f)).length; } catch (e) { return 0; } })();
    if (!imgs) return { ok: false, book: name, images: 0, flatten: flat, msg: '压缩包里没有找到图片' };
    const rebuilt = await rebuildBook('漫画/' + name);
    logLine('导入', '[压缩包] ' + path.basename(file) + ' -> 漫画/' + name + ' (' + imgs + ' 图' + (flat ? ', 提上来 ' + flat + ' 张' : '') + ') 重建=' + rebuilt);
    return { ok: true, book: name, images: imgs, flatten: flat, rebuilt: rebuilt };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    logLine('导入', '[压缩包] 失败: ' + msg);
    return { ok: false, msg: msg };
  }
}

// 关联的包被打开时: 导入 -> 刷新窗口 -> 给个提示
async function openArchive(file) {
  try {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    const r = await importArchive(file);
    if (win && !win.isDestroyed()) {
      win.webContents.send('archive:imported', r);
      if (r.ok) setTimeout(() => { try { reload(); } catch (e) {} }, 600);
    }
    return r;
  } catch (e) { return { ok: false, msg: (e && e.message) || String(e) }; }
}

/* 下载/更新日志落盘: _scripts\jm\logs\YYYY-MM-DD.log, 出问题能回溯 */
function logsDir() { return path.join(LIB, '_scripts', 'jm', 'logs'); }
function logLine(kind, text) {
  try {
    const body = String(text == null ? '' : text).replace(/\s+$/, '');
    if (!body) return;
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const day = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    fs.mkdirSync(logsDir(), { recursive: true });
    fs.appendFileSync(path.join(logsDir(), day + '.log'), '[' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '][' + kind + '] ' + body + '\n', 'utf8');
  } catch (e) {}
}
ipcMain.handle('logs:open', async () => {
  try { fs.mkdirSync(logsDir(), { recursive: true }); const r = await shell.openPath(logsDir()); return { ok: !r, msg: r || logsDir() }; }
  catch (e) { return { ok: false, msg: String(e && e.message || e) }; }
});

const libJson = () => path.join(LIB, 'library.json');
const progJson = () => path.join(LIB, '.progress.json');
// 工作台(美术参考): 虚拟引用的图 + 参考板 + 收件箱。
// 用点开头的名字和 .progress.json 一致 —— 它也是"用户数据", 不该被书库扫描当成类目目录。
const wbJson = () => path.join(LIB, '.workbench.json');
function defaultWorkbench() { return { version: 1, images: {}, boards: {}, inbox: [] }; }
// 阅读器的显示偏好(全局一份, 不跟书绑): 桌面端和手机端读同一个文件
const prefsJson = () => path.join(LIB, 'reader-prefs.json');

function readJSON(f, dflt) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } }
async function readJSONAsync(f, dflt) { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch (e) { return dflt; } }
async function writeJSON(f, v) {
  await fsp.mkdir(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(v, null, 2), 'utf8');
  await fsp.rename(tmp, f);
}
function defaultLibrary() {
  return { version: 1, categories: ['在看', '想读', '已读完'], comics: {} };
}

// ── 窗口位置记忆: 位置+大小存 config.json; 越界(拔屏/改分辨率)就回主屏居中 ──
function usableWinBounds(b) {
  try {
    const { screen } = require("electron");
    if (!b || typeof b.x !== "number" || typeof b.y !== "number") return null;
    const w = Math.max(600, Math.min(Number(b.width) || 1440, 20000));
    const h = Math.max(400, Math.min(Number(b.height) || 940, 20000));
    for (const d of screen.getAllDisplays()) {
      const a = d.workArea;
      const ox = Math.max(0, Math.min(b.x + w, a.x + a.width) - Math.max(b.x, a.x));
      const oy = Math.max(0, Math.min(b.y + h, a.y + a.height) - Math.max(b.y, a.y));
      if (ox >= 160 && oy >= 80) return { x: b.x, y: b.y, width: w, height: h };   // 露出的面积够多才算"还在屏幕上"
    }
  } catch (e) {}
  return null;   // 越界 → 交给系统居中
}
function saveWinBounds() {
  try {
    if (!win || win.isDestroyed()) return;
    const b = (typeof win.getNormalBounds === "function") ? win.getNormalBounds() : win.getBounds();
    const c = readCfg();
    c.winBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
    // 只存尺寸不够：最大化时 getNormalBounds() 给的是"还原后"的尺寸，
    // 下次启动就会变成窗口化。这里把"最大化"这个状态也记下来。
    c.winMaximized = !!win.isMaximized();
    writeCfg(c);
  } catch (e) {}
}
function createWindow() {
  let cfgB = null, cfgMax = false;
  try { const cc = readCfg(); cfgB = cc.winBounds || null; cfgMax = !!cc.winMaximized; } catch (e) {}
  const lastB = usableWinBounds(cfgB);   // 上次的窗口位置(不可用就是 null → 居中)
  logLine("启动", "[窗口] 读到的 winBounds=" + JSON.stringify(cfgB) + " 判定=" + (lastB ? JSON.stringify(lastB) : "不可用(居中)"));
  appMenu = buildAppMenu();
  createTray();
  try { Menu.setApplicationMenu(appMenu); } catch (e) {}   // frameless 下不显示, 但快捷键靠它挂上
  win = new BrowserWindow(Object.assign({
    width: 1440, height: 940, minWidth: 900, minHeight: 600,
    backgroundColor: '#111214',
    title: '书库',
    frame: false,            // 自绘标题栏(src/shell/titlebar) —— 去掉系统边框, 才有"桌面应用"的样子
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  }, lastB || {}));
  if (cfgMax) { try { win.maximize(); logLine("启动", "[窗口] 恢复上次的最大化状态"); } catch (e) {} }
  let winSaveT = null;
  const saveLater = () => { clearTimeout(winSaveT); winSaveT = setTimeout(saveWinBounds, 500); };
  win.on('move', saveLater);
  win.on('resize', saveLater);
  win.on('maximize', saveLater);
  win.on('unmaximize', saveLater);
  win.on('close', () => { try { clearTimeout(winSaveT); saveWinBounds(); } catch (e) {} });   // 关窗前再兜一次
  // 最大化状态变化要通知渲染层(切换"最大化/还原"图标)
  const pushWinState = () => { try { if (win && !win.isDestroyed()) win.webContents.send('win:state', { maximized: win.isMaximized() }); } catch (e) {} };
  win.on('maximize', pushWinState);
  win.on('unmaximize', pushWinState);
  win.once('ready-to-show', () => win.show());
  win.loadFile(rendererPath());
  win.webContents.setWindowOpenHandler((o) => { shell.openExternal(o.url); return { action: 'deny' }; });

  // 全局右键菜单: 输入框/文本框里给 剪切/复制/粘贴/全选
  win.webContents.on('context-menu', (e, params) => {
    const items = [];
    if (params.isEditable) {
      if (params.editFlags.canCut)   items.push({ label: '剪切', role: 'cut' });
      if (params.editFlags.canCopy)  items.push({ label: '复制', role: 'copy' });
      if (params.editFlags.canPaste) items.push({ label: '粘贴', role: 'paste' });
      items.push({ label: '全选', role: 'selectAll' });
    } else if (params.selectionText) {
      items.push({ label: '复制', role: 'copy' });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
}

function reload() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => { reloadTimer = null; if (win && !win.isDestroyed()) win.loadFile(rendererPath()); }, 120);
}

/* ---------- 原生菜单 ----------
   frameless 窗口没有系统菜单栏的位置, 所以:
     · setApplicationMenu 只用来挂快捷键(界面上不显示)
     · 标题栏上的菜单按钮调 menu:popup 弹原生菜单
   菜单项不重复实现业务, 一律 send('menu:action', X) 让界面去点它自己那个按钮。 */
function buildAppMenu() {
  const hit = (a) => () => { try { if (win && !win.isDestroyed()) win.webContents.send('menu:action', a); } catch (e) {} };
  const sep = { type: 'separator' };
  return Menu.buildFromTemplate([
    { label: '文件', submenu: [
      { label: '下载漫画…', accelerator: 'Ctrl+N', click: hit('download') },
      { label: '更新书库', accelerator: 'Ctrl+U', click: hit('rebuild') },
      sep,
      { label: '阅读历史', click: hit('history') },
      { label: '设置', accelerator: 'Ctrl+,', click: hit('settings') },
      sep,
      { label: '退出', role: 'quit' }
    ]},
    { label: '编辑', submenu: [
      { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, sep,
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' }
    ]},
    { label: '视图', submenu: [
      { label: '刷新界面', accelerator: 'F5', click: () => reload() },
      { label: '开发者工具', accelerator: 'Ctrl+Shift+I', click: () => { try { win.webContents.toggleDevTools(); } catch (e) {} } },
      sep,
      { label: '全屏', accelerator: 'F11', click: () => { try { win.setFullScreen(!win.isFullScreen()); } catch (e) {} } },
      sep,
      { label: '放大界面', role: 'zoomIn' }, { label: '缩小界面', role: 'zoomOut' }, { label: '实际大小', role: 'resetZoom' }
    ]},
    { label: '帮助', submenu: [
      { label: '检查更新…', click: () => { try { require('./updater.js').promptIfUpdate(win, true); } catch (e) {} } },
      { label: '打开书库文件夹', click: () => { try { shell.openPath(LIB); } catch (e) {} } },
      { label: '打开日志文件夹', click: () => { try { fs.mkdirSync(logsDir(), { recursive: true }); shell.openPath(logsDir()); } catch (e) {} } }
    ]}
  ]);
}
let appMenu = null;

/* ---------- 托盘 ----------
   常驻应用的存在感: 托盘图标 + 右键菜单。窗口的 ✕ 仍然是"退出"(不改这个行为,
   免得用户以为关了其实还在后台跑); 想只收起来用托盘的「隐藏到托盘」。 */
let tray = null;
function createTray() {
  if (tray) return;
  try {
    const p = path.join(__dirname, 'icon.ico');
    if (!fs.existsSync(p)) { logLine('启动', '[托盘] 找不到图标 ' + p); return; }
    let img = nativeImage.createFromPath(p);
    if (img.isEmpty()) { logLine('启动', '[托盘] 图标解码为空'); return; }
    tray = new Tray(img);
    tray.setToolTip('书库');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => { try { if (win) { win.show(); win.focus(); } } catch (e) {} } },
      { label: '隐藏到托盘', click: () => { try { if (win) win.hide(); } catch (e) {} } },
      { type: 'separator' },
      { label: '打开书库文件夹', click: () => { try { shell.openPath(LIB); } catch (e) {} } },
      { label: '打开日志文件夹', click: () => { try { fs.mkdirSync(logsDir(), { recursive: true }); shell.openPath(logsDir()); } catch (e) {} } },
      { type: 'separator' },
      { label: '退出', click: () => { try { app.quit(); } catch (e) {} } }
    ]));
    // 左键点托盘: 在"显示/隐藏"之间切换(和常见桌面应用一致)
    tray.on('click', () => {
      try {
        if (!win) return;
        if (win.isVisible() && !win.isMinimized()) win.hide();
        else { win.show(); win.focus(); }
      } catch (e) {}
    });
    logLine('启动', '[托盘] 已创建');
  } catch (e) { logLine('启动', '[托盘] 创建失败: ' + ((e && e.message) || e)); }
}

const SMOKE = process.argv.includes('--smoke');
// 开发/发版前自检: electron _app --update-selftest [--download]
// 只打印检查结果(带 --download 时真下安装包到临时目录, 不安装), 然后退出
const UPD_SELFTEST = process.argv.includes('--update-selftest');

app.whenReady().then(async () => {
  if (UPD_SELFTEST) {
    try {
      const u = require('./updater.js');
      const r = await u.check();
      const suppressed = !!(r.ok && r.hasUpdate && r.skip && r.skip === r.latest);
      console.log('[selftest] check: ' + JSON.stringify({ ok: r.ok, current: r.current, latest: r.latest, hasUpdate: r.hasUpdate, skip: r.skip || '', wouldPrompt: r.hasUpdate && !suppressed, setup: r.setup && r.setup.name }));
      if (r.ok && r.setup && process.argv.includes('--download')) {
        const t0 = Date.now();
        const d = await u.download(r.setup, function (got, total) { if (total && got % (20 * 1024 * 1024) < 1024 * 1024) console.log('[selftest] ' + Math.round(got / total * 100) + '%'); });
        console.log('[selftest] download: ' + JSON.stringify({ ok: d.ok, path: d.path, msg: d.msg || '', secs: Math.round((Date.now() - t0) / 1000) }));
      }
    } catch (e) {
      console.log('[selftest] ERR ' + String((e && e.message) || e));
    }
    app.exit(0);
    return;
  }
  try { setTimeout(() => { try { sweepPreviewCache(); } catch (e) {} }, 4000); } catch (e) {}   // 启动 4 秒后兜底清理预览缓存
  // 打包版首次启动(或书库目录丢了): 弹窗选书库根目录, 再把随包资源同步进去
  const cfg0 = readCfg();
  // 第三项: 老配置里如果指到了安装目录(以前允许这么选), 也当成无效, 重新问一遍
  const rootBad = !!cfg0.libraryRoot && (!fs.existsSync(cfg0.libraryRoot) || badLibraryTarget(cfg0.libraryRoot));
  if (app.isPackaged && (!cfg0.libraryRoot || rootBad)) {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      buttons: ['选择文件夹', '退出'],
      title: '漫画书库',
      message: '首次启动：请选择一个文件夹作为书库根目录',
      detail: '下载的漫画、library.json、设置等都会放在这个文件夹里。建议新建一个空文件夹。'
    });
    if (response === 1) { app.quit(); return; }
    const picked = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择书库根目录' });
    if (picked.canceled || !picked.filePaths[0]) { app.quit(); return; }
    let chosen = picked.filePaths[0];
    while (badLibraryTarget(chosen)) {
      dialog.showErrorBox('这个文件夹不能用', '选中的是程序自己所在的目录（或者把程序目录包在了里面）。' + '\n\n' + '书库要单独一个空文件夹，例如 D:\\漫画书库。请重新选择。');
      const again = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '重新选择书库根目录' });
      if (again.canceled || !again.filePaths[0]) { app.quit(); return; }
      chosen = again.filePaths[0];
    }
    LIB = chosen;
    writeCfg({ ...readCfg(), libraryRoot: LIB });
    // 首次启动: 全量同步模板数据 + 界面源码(src) + 下载脚本(_scripts) + 手机端资源(icons/manifest/service-worker)
    syncLibraryResources(true);
  }
  // 非首次启动: 资源签名变了才同步(打包版升级后自动换 src/_scripts/icons, 用户数据不动)
  if (app.isPackaged) { try { syncLibraryResources(false); } catch (e) { logLine('启动', '[资源] 同步异常: ' + ((e && e.message) || e)); } }
  // 真实 Node(>=24): 打包版用随包的 node.exe; 开发版用 PATH 上的 node
  NODE_BIN = resolveNodeBin();
  // 代理: 配置优先(默认仍是 127.0.0.1:7890, 设 off 走直连); 子进程靠继承的 MANGA_PROXY 读取
  process.env.MANGA_PROXY = proxyUrl() || 'off';
  logLine('启动', '[环境] node=' + NODE_BIN + ' proxy=' + process.env.MANGA_PROXY + ' lib=' + LIB);
  // 配置里的端口如果根本没人在监听, 就按常见端口(7891/7897/1080...)探一遍, 再退系统代理:
  // 用户端最常见的故障就在这里 —— 默认猜 7890, 实际装的是 7897(Clash Verge)或者根本没开代理,
  // 结果每个 fetch 都 ECONNREFUSED, 日志只有一句 fetch failed, 下载直接退出码 1。
  // 不阻塞启动: 探完把结果写回 process.env, 之后启动的子进程读到的就是修正后的值。
  // 设置面板改代理走同一个 applyProxy, 所以改完不用重启。
  applyProxy('启动').catch(function (e) { logLine('代理', '探测失败(不影响下载): ' + ((e && e.message) || e)); });

  // pixiv 图片(i.pximg.net)需要 Referer 头才能访问, 自动给这类请求加上
  try {
    const { session } = require('electron');
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['*://*.pximg.net/*'] }, function (details, cb) {
      details.requestHeaders['Referer'] = 'https://www.pixiv.net/';
      cb({ requestHeaders: details.requestHeaders });
    });
  } catch (e) {}
  // 书库数据文件必须存在, 否则界面一启动就报"读 _manifest.json 失败"(空库也要有)
  // 注意: 必须在 createWindow() 之前 —— 首启时渲染层一起来就读它, 晚一步就是偶发白屏
  try {
    const mf = path.join(LIB, '_manifest.json');
    if (!fs.existsSync(mf)) fs.writeFileSync(mf, JSON.stringify({ count: 0, comics: [] }), 'utf8');
  } catch (e) {}
  createWindow();
  watchLibrary();
  // 站点脚本热更新: 启动 20 秒后(打包版)按需同步一次, 12 小时内不重复
  try { setTimeout(function () { try { require('./hotupdate.js').maybeAutoSync(LIB); } catch (e) {} }, 20000); } catch (e) {}
  // 联网更新: 启动 8 秒后静默查一次 GitHub Releases, 有新版本才弹(静默失败不打扰)
  try {
    setTimeout(function () { try { require('./updater.js').promptIfUpdate(win); } catch (e) {} }, 8000);
  } catch (e) {}
  // 双击关联文件启动: 等窗口先出来, 再导(导入要解压+重建, 会占用一会儿)
  try {
    const f0 = pickArchiveArg(process.argv);
    if (f0) setTimeout(() => { openArchive(f0); }, 1200);
  } catch (e) {}
  loadQueue();   // 载入上次的下载队列(关掉 App 也会留在 queue.json 里)
  if (jmQueue.wasRunning && jmQueue.items.some(function (i) { return i.status === 'wait'; })) {
    console.log('[队列] 上次没跑完, 3 秒后自动接着跑');
    setTimeout(function () { runQueue(); }, 3000);
  }

  if (SMOKE) {
    // 打包版 __dirname 在 asar 里(只读): 开发版照旧写 _app/, 打包版写临时目录
    const SMOKE_FILE = app.isPackaged ? path.join(app.getPath('temp'), 'manga-smoke-result.json') : path.join(__dirname, 'smoke-result.json');
    const R = { stage: 'start', logs: [] };
    const flush = () => { try { fs.writeFileSync(SMOKE_FILE, JSON.stringify(R, null, 2), 'utf8'); } catch (e) {} };
    flush();
    const logs = R.logs;
    win.webContents.on('console-message', (a, b, c) => {
      let lvl, msg;
      if (a && typeof a === 'object' && 'level' in a) { lvl = a.level; msg = a.message; }
      else { lvl = b; msg = c; }
      logs.push(String(lvl) + ': ' + String(msg));
    });
    win.webContents.on('did-fail-load', (e, code, desc) => logs.push('ERROR: did-fail-load ' + code + ' ' + desc));
    win.webContents.on('render-process-gone', (e, d) => logs.push('ERROR: render-gone ' + JSON.stringify(d)));

    try {
      await new Promise((res) => win.webContents.once('did-finish-load', res));
      let booted = false;
      for (let i = 0; i < 60; i++) {
        try { booted = await win.webContents.executeJavaScript('!!window.mlBooted'); } catch (e) {}
        if (booted) break;
        await new Promise((res) => setTimeout(res, 150));
      }
      R.bootWait = booted;
      await new Promise((res) => setTimeout(res, 700));

      const steps = [
        ['1_tabs_initial', 'JSON.stringify(Array.from(document.querySelectorAll("#cattabs .tab")).map(function(b){return b.textContent}))'],
        ['2_click_star', '(function(){var s=document.querySelector(".card .star"); if(!s) return "NO-STAR"; var before=s.textContent; s.click(); var after=document.querySelector(".card .star").textContent; return before+" -> "+after;})()'],
        ['3_add_category', '(function(){var a=document.querySelector(".tab.add"); if(!a) return "NO-ADD"; a.click(); var i=document.querySelector("#mbox input[type=text]"); if(!i) return "NO-INPUT"; i.value="测试分类"; var ok=document.querySelector("#mfoot .btn:not(.ghost)"); if(!ok) return "NO-OK"; ok.click(); return "created";})()'],
        ['4_tabs_after', 'JSON.stringify(Array.from(document.querySelectorAll("#cattabs .tab")).map(function(b){return b.textContent}))'],
        ['5_filter_to_cat', '(function(){var t=Array.from(document.querySelectorAll("#cattabs .tab")).filter(function(x){return x.textContent.indexOf("测试分类")===0})[0]; if(!t) return "NO-TAB"; t.click(); return "cards="+document.querySelectorAll(".card").length+" stat="+document.getElementById("shelfstat").textContent;})()'],
        ['6_back_to_all', '(function(){var t=document.querySelectorAll("#cattabs .tab")[0]; t.click(); return "cards="+document.querySelectorAll(".card").length;})()'],
        ['7_ctx_menu', '(function(){var c=document.querySelector(".card"); c.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:120,clientY:120})); return JSON.stringify(Array.from(document.querySelectorAll("#ctx button")).map(function(b){return b.textContent}));})()'],
        ['8_editor', '(function(){var b=Array.from(document.querySelectorAll("#ctx button")).filter(function(x){return x.textContent.indexOf("编辑")>=0})[0]; if(!b) return "NO-EDIT"; b.click(); var chks=document.querySelectorAll("#mbox .chk input"); if(!chks.length) return "NO-CHK"; chks[0].checked=true; var ti=document.querySelectorAll("#mbox input[type=text]")[0]; ti.value="奇幻, 冒险"; document.querySelector("#mfoot .btn:not(.ghost)").click(); return "saved";})()'],
        ['9_card_tags', 'JSON.stringify(Array.from(document.querySelectorAll(".card .ctag")).map(function(b){return b.textContent}))'],
        ['10_search_tag', '(function(){var s=document.getElementById("search"); s.value="冒险"; s.dispatchEvent(new Event("input",{bubbles:true})); return "cards="+document.querySelectorAll(".card").length;})()'],
        ['11_clear_search', '(function(){var s=document.getElementById("search"); s.value=""; s.dispatchEvent(new Event("input",{bubbles:true})); return "cards="+document.querySelectorAll(".card").length;})()'],
        ['12_open_comic', '(function(){document.querySelector(".card").click(); return "opened";})()'],
        ['13_reader_state', 'JSON.stringify({chname:(document.getElementById("chname")||{}).textContent,imgNatural:(function(){var i=document.querySelector("#stage img");return i?i.naturalWidth+"x"+i.naturalHeight:"none"})()})'],
        ['14_jump_ch2', '(function(){document.querySelectorAll("#chapters .ch")[1].click(); return (document.getElementById("chname")||{}).textContent+" p"+(document.getElementById("pageinput")||{}).value;})()'],
        ['15_prev_at_ch2_start', '(function(){document.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true})); return (document.getElementById("chname")||{}).textContent+" p"+(document.getElementById("pageinput")||{}).value+"/"+(document.getElementById("pageinfo")||{}).textContent;})()'],
        ['16_prev_again', '(function(){document.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true})); return (document.getElementById("chname")||{}).textContent+" p"+(document.getElementById("pageinput")||{}).value;})()'],
        ['17_next_back_to_ch2', '(function(){for(var i=0;i<3;i++){document.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));} return (document.getElementById("chname")||{}).textContent+" p"+(document.getElementById("pageinput")||{}).value;})()'],
        ['18_explicit_prev_button', '(function(){document.getElementById("bprevch").click(); return (document.getElementById("chname")||{}).textContent+" p"+(document.getElementById("pageinput")||{}).value;})()'],
        ['19_card_source', 'JSON.stringify({srcTags:Array.from(document.querySelectorAll(".card .csrc")).map(function(e){return e.textContent}), backdrop:Array.from(document.querySelectorAll("#ctx button")).map(function(b){return b.textContent})})'],
        ['20a_queue_add', '(async function(){var r=await window.mangaLib.jmQueue.add("JM1452133 1452134"); return JSON.stringify({ok:r.ok,added:r.added,total:(r.items||[]).length,first:((r.items||[])[0]||{}).url});})()'],
        ['20b_queue_list', '(async function(){var q=await window.mangaLib.jmQueue.list(); return JSON.stringify({n:(q.items||[]).length,counts:q.counts});})()'],
        ['20c_queue_badge', 'JSON.stringify({btn:(document.getElementById("btn-download")||{}).textContent})'],
        ['20d_queue_pause', '(async function(){var q=await window.mangaLib.jmQueue.pause(); return JSON.stringify({running:q.running});})()'],
        ['20e_queue_clear', '(async function(){var q=await window.mangaLib.jmQueue.clear("all"); return JSON.stringify({n:(q.items||[]).length});})()'],
        ['20_info_dialog', '(function(){var c=document.querySelector(".card"); c.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:120,clientY:120})); var b=Array.from(document.querySelectorAll("#ctx button")).filter(function(x){return x.textContent.indexOf("简介")>=0})[0]; if(!b) return "NO-ITEM"; b.click(); var ui=document.querySelector("#mbox input[type=text]"); var ta=document.querySelector("#mbox textarea"); var fbs=Array.from(document.querySelectorAll("#mfoot button")).map(function(x){return x.textContent}); return JSON.stringify({link:ui?ui.value:"",desc:(ta?ta.value:"").slice(0,50),buttons:fbs});})()']
      ];

      R.steps = [];
      for (const st of steps) {
        let v;
        try { v = await win.webContents.executeJavaScript(st[1]); } catch (e) { v = 'JS-ERR ' + e.message; }
        R.steps.push({ n: st[0], v: String(v) });
        flush();
        await new Promise((res) => setTimeout(res, 800));
      }
      // ---- 真实下载测试: 走完整 IPC 链路 ----
      R.dl = {};
      try {
        R.dl.resolve = await win.webContents.executeJavaScript('window.mangaLib.dlResolve("https://www.xmanhua.net/26577xm/")');
        await win.webContents.executeJavaScript('(function(){window.__evs=[];window.mangaLib.onDownload(function(e){window.__evs.push(e.type+(e.type==="chapter-done"?":"+e.got+"/"+e.expected:"")+(e.type==="done"?"#imgs="+e.summary.images:""));});return 1;})()');
        R.dl.start = await win.webContents.executeJavaScript('window.mangaLib.dlStart({slug:"/26577xm/",name:"_下载自测",from:1,to:1})');
        R.dl.events = await win.webContents.executeJavaScript('JSON.stringify(window.__evs)');
        const fdir = path.join(LIB, '_下载自测');
        R.dl.folder = fs.existsSync(fdir);
        if (R.dl.folder) {
          const chs = fs.readdirSync(fdir).filter(n => n.indexOf('話') >= 0);
          R.dl.chapterDirs = chs;
          R.dl.files = chs.length ? fs.readdirSync(path.join(fdir, chs[0])).length : 0;
          R.dl.cbz = fs.readdirSync(fdir).filter(n => n.endsWith('.cbz'));
        }
      } catch (e) { R.dl.error = String(e && e.message || e); }
      flush();

      R.library = readJSON(libJson(), {});
      R.progress = readJSON(progJson(), {});
      R.stage = 'done';
    } catch (e) {
      R.stage = 'error';
      R.error = String(e && e.stack || e);
    }
    R.errs = logs.filter((l) => l.indexOf('ERROR') === 0 || /^(3|error):/i.test(l));
    flush();
    app.exit(R.stage === 'done' && R.errs.length === 0 ? 0 : 1);
    return;
  }

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { try { flushProgSync(); } catch (e) {} try { if (tray) { tray.destroy(); tray = null; } } catch (e) {} });

ipcMain.handle('lib:root', () => LIB);

/* ---------- 自绘标题栏的窗口控制 ---------- */
ipcMain.handle('menu:popup', () => { try { appMenu.popup({ window: win }); } catch (e) {} });
ipcMain.handle('win:min', () => { try { win.minimize(); } catch (e) {} });
ipcMain.handle('win:max', () => { try { win.isMaximized() ? win.unmaximize() : win.maximize(); } catch (e) {} });
ipcMain.handle('win:close', () => { try { win.close(); } catch (e) {} });
ipcMain.handle('win:state', () => { try { return { maximized: win.isMaximized() }; } catch (e) { return { maximized: false }; } });

// 书库数据: 渲染层启动时来取(替代原来的构建期内联 __MANIFEST__)
// 按 mtime+size 缓存解析结果；刷新窗口或重建后的第二次读取不再重复读盘+parse。
let manifestCache = { key: '', text: '' };
async function loadManifestTextCached() {
  const st = await fsp.stat(manifestPath());
  const key = st.mtimeMs + ':' + st.size;
  if (manifestCache.key === key && manifestCache.text) return manifestCache.text;
  const txt = await fsp.readFile(manifestPath(), 'utf8');
  manifestCache = { key, text: txt };
  return txt;
}
ipcMain.handle('lib:manifest', async () => {
  try {
    // 直接传 JSON 文本：4~5MB 的数组走 IPC 结构化克隆很慢，传字符串在渲染层 parse 快得多。
    const text = await loadManifestTextCached();
    return { ok: true, manifestText: text };
  } catch (e) {
    return { ok: false, msg: '读 _manifest.json 失败: ' + ((e && e.message) || e) };
  }
});

ipcMain.handle('lib:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: '选择漫画书库目录' });
  if (r.canceled || !r.filePaths.length) return null;
  LIB = r.filePaths[0];
  const c = readCfg(); c.libraryRoot = LIB; writeCfg(c);
  watchLibrary();
  reload();
  return LIB;
});

ipcMain.handle('state:all', async () => {
  const [library, workbench] = await Promise.all([
    readJSONAsync(libJson(), defaultLibrary()),
    readJSONAsync(wbJson(), defaultWorkbench())
  ]);
  return { libRoot: LIB, progress: loadProgCache(), library, workbench };
});

// 工作台整体读写。渲染进程是唯一写入方, 所以这里不做合并; 但写前会做一次结构性校验,
// 防止半成品(比如 images 变成数组)被落盘 —— 那个文件丢了就等于参考图全丢。
/* ================= 阅读器显示偏好(全局) ================= */
const PREF_KEYS = ['mode', 'fit', 'dir', 'cover', 'sidebar', 'thumbs', 'wheel', 'rev', 'prevRev', 'theme', 'bright', 'scale',
                   'enhance', 'contrast', 'saturate', 'preload', 'spreadWide', 'gap', 'imgfx', 'edgefx'];
const sanitizeEdgeFx = (src) => {
  const s = (src && typeof src === 'object') ? src : {};
  const num = (v, lo, hi, dv) => { const n = Number(v); return (isFinite(n) && n >= lo && n <= hi) ? Math.round(n) : dv; };
  const legacy = typeof s.mode !== 'string';
  const tri = (v) => {
    if (v === 'auto') return 'auto';
    if (v === 'off' || v === 0 || v === '0' || v === false) return 'off';
    if (v === 'on') return 'on';
    if (v === 1 || v === '1' || v === true) return legacy ? 'auto' : 'on';
    return 'auto';
  };
  return {
    mode: (s.mode === 'manual') ? 'manual' : 'auto',
    left: tri(s.left),
    right: tri(s.right),
    clear: num(s.clear, 30, 90, 50),
    blur: num(s.blur, 0, 30, 12),
    dim: num(s.dim, 0, 80, 28),
    speed: num(s.speed, 0, 400, 120),
    smooth: (s.smooth === 0 || s.smooth === false) ? 0 : 1
  };
};
const FX_KEYS = { bright: [0, 200, 100], contrast: [0, 200, 100], saturate: [0, 200, 100],
                  warmth: [-100, 100, 0], tint: [-100, 100, 0],
                  highlights: [-100, 100, 0], shadows: [-100, 100, 0], curve: [-100, 100, 0],
                  denoise: [0, 100, 0], clarity: [0, 100, 0], fade: [0, 100, 0],
                  grain: [0, 100, 0], noise: [0, 100, 0], sharpen: [0, 100, 0] };
function sanitizeImgFx(src) {
  const s = (src && typeof src === 'object') ? src : {};
  const o = {};
  for (const k in FX_KEYS) {
    const lim = FX_KEYS[k];
    const v = Number(s[k]);
    o[k] = (isFinite(v) && v >= lim[0] && v <= lim[1]) ? Math.round(v) : lim[2];
  }
  return o;
}
const PREF_MODES = ['single', 'double', 'scroll', 'hscroll'];
const PREF_FITS = ['width', 'height', 'page', 'original'];
const PREF_THEMES = ['dark', 'light', 'eye', 'paper'];
function sanitizePrefs(src) {
  const s = (src && typeof src === 'object') ? src : {};
  const o = {};
  o.mode = PREF_MODES.indexOf(s.mode) >= 0 ? s.mode : 'single';
  o.fit = PREF_FITS.indexOf(s.fit) >= 0 ? s.fit : 'height';
  o.dir = s.dir === 'rtl' ? 'rtl' : 'ltr';
  o.cover = !!s.cover;
  o.sidebar = typeof s.sidebar === 'boolean' ? s.sidebar : true;
  o.thumbs = typeof s.thumbs === 'boolean' ? s.thumbs : false;
  o.wheel = typeof s.wheel === 'boolean' ? s.wheel : true;
  o.autoplay = (typeof s.autoplay === 'number' && s.autoplay >= 1 && s.autoplay <= 60) ? Math.round(s.autoplay) : 0;   // 自动翻页间隔(秒)，0=关
  o.rev = !!s.rev;
  o.prevRev = !!s.prevRev;
  o.theme = PREF_THEMES.indexOf(s.theme) >= 0 ? s.theme : 'dark';
  o.bright = (typeof s.bright === 'number' && s.bright >= 0 && s.bright <= 1) ? s.bright : 1;
  // 长条模式的整本缩放比例：40%~160%
  const sc = Number(s.scale);
  o.scale = (isFinite(sc) && sc >= 0.1 && sc <= 1.6) ? Math.round(sc * 100) / 100 : 1;
  // 2.0：画质增强 / 预加载 / 横向条带。渲染进程与主进程各有一份白名单，必须同步，
  // 否则主进程会把新字段剥掉 -> 改了偏好重启就丢（这一条踩过）。
  o.enhance = ['off', 'soft', 'medium', 'strong', 'line'].indexOf(s.enhance) >= 0 ? s.enhance : 'off';
  const ct = Number(s.contrast);
  o.contrast = (isFinite(ct) && ct >= 0.8 && ct <= 1.4) ? Math.round(ct * 100) / 100 : 1;
  const sa = Number(s.saturate);
  o.saturate = (isFinite(sa) && sa >= 0.5 && sa <= 1.8) ? Math.round(sa * 100) / 100 : 1;
  const pl = Number(s.preload);
  o.preload = (isFinite(pl) && pl >= 1 && pl <= 8) ? Math.round(pl) : 4;
  o.imgfx = sanitizeImgFx(s.imgfx);
  o.edgefx = sanitizeEdgeFx(s.edgefx);
  o.spreadWide = ['auto', 'on', 'off'].indexOf(s.spreadWide) >= 0 ? s.spreadWide : 'auto';
  const gp = Number(s.gap);
  o.gap = (isFinite(gp) && gp >= 0 && gp <= 48) ? Math.round(gp) : 8;
  return o;
}
/* 首次迁移: 文件还不存在时, 以"最近读的那本书"里存的偏好作为全局初值
   (这样用户现在的习惯不用重设一遍) */
function deriveInitialPrefs() {
  const lib = readJSON(libJson(), { comics: {} });
  const prog = readJSON(progJson(), {});
  let bestDir = null, bestT = -1;
  for (const d of Object.keys(lib.comics || {})) {
    const t = Number((lib.comics[d] || {}).lastRead || 0);
    if (t > bestT) { bestT = t; bestDir = d; }
  }
  let src = bestDir ? prog[bestDir] : null;
  if (!src) { for (const d of Object.keys(prog)) { const v = prog[d]; if (v && typeof v === 'object') { src = v; break; } } }
  return sanitizePrefs(src || {});
}

ipcMain.handle('reader:prefsGet', async () => {
  try {
    if (fs.existsSync(prefsJson())) return sanitizePrefs(readJSON(prefsJson(), {}));
    const init = deriveInitialPrefs();
    try { await writeJSON(prefsJson(), init); } catch (e) {}
    return init;
  } catch (e) { return sanitizePrefs({}); }
});
ipcMain.handle('reader:prefsSave', async (e, p) => {
  try { await writeJSON(prefsJson(), sanitizePrefs(p)); return { ok: true }; }
  catch (err) { logLine('阅读器', '[偏好保存失败] ' + String((err && err.message) || err)); return { ok: false, msg: String((err && err.message) || err) }; }
});

ipcMain.handle('wb:get', async () => readJSON(wbJson(), defaultWorkbench()));
ipcMain.handle('wb:save', async (e, wb) => {
  if (!wb || typeof wb !== 'object' || Array.isArray(wb)) return { ok: false, msg: '工作台数据必须是对象' };
  if (typeof wb.images !== 'object' || Array.isArray(wb.images)) return { ok: false, msg: 'images 必须是对象(以 id 为键)' };
  if (typeof wb.boards !== 'object' || Array.isArray(wb.boards)) return { ok: false, msg: 'boards 必须是对象' };
  if (!Array.isArray(wb.inbox)) return { ok: false, msg: 'inbox 必须是数组' };
  await writeJSON(wbJson(), wb);
  return { ok: true, images: Object.keys(wb.images).length };
});
const { registerRefColorIpc } = require('./ref-colors.js');
registerRefColorIpc({ ipcMain, libRoot: () => LIB, loadSharp, logLine });


// 进度落盘: 主进程内存聚合，防抖后统一写一次；翻页时不再每页读改写整份进度文件。
// 退出前 before-quit 会同步刷盘，保证最后几页不丢。
let progCache = null;
let progDirty = false;
let progFlushTimer = null;
let progSeq = 0;
let progWriteChain = Promise.resolve();
function loadProgCache() {
  if (!progCache) progCache = readJSON(progJson(), {});
  return progCache;
}
function flushProgSync() {
  if (progFlushTimer) { clearTimeout(progFlushTimer); progFlushTimer = null; }
  if (!progCache || !progDirty) return;
  try {
    const tmp = progJson() + '.tmp.' + process.pid + '.' + (++progSeq);
    fs.mkdirSync(path.dirname(progJson()), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(progCache, null, 2), 'utf8');
    fs.renameSync(tmp, progJson());
    progDirty = false;
    progSeq++;
  } catch (err) { logLine('书库', '[进度落盘失败] ' + String((err && err.message) || err)); }
}
function flushProgAsync() {
  if (progFlushTimer) { clearTimeout(progFlushTimer); progFlushTimer = null; }
  if (!progCache || !progDirty) return;
  progDirty = false;
  const seq = ++progSeq;
  const data = JSON.stringify(progCache, null, 2);
  const tmp = progJson() + '.tmp.' + process.pid + '.' + seq;
  const run = progWriteChain.then(async () => {
    if (seq !== progSeq) return;   // 已经有更新的同步/异步刷盘接手
    await fsp.mkdir(path.dirname(progJson()), { recursive: true });
    await fsp.writeFile(tmp, data, 'utf8');
    if (seq !== progSeq) { try { await fsp.unlink(tmp); } catch (e) {} return; }
    await fsp.rename(tmp, progJson());
  }).catch((err) => {
    progDirty = true;
    logLine('书库', '[进度落盘失败] ' + String((err && err.message) || err));
  });
  progWriteChain = run;
}
function scheduleProgFlush() {
  progDirty = true;
  if (progFlushTimer) return;
  progFlushTimer = setTimeout(function () { progFlushTimer = null; flushProgAsync(); }, 600);
}
ipcMain.handle('state:progress', async (e, dir, val) => {
  try {
    const p = loadProgCache();
    p[dir] = val;
    scheduleProgFlush();
    return true;
  } catch (err) {
    logLine('书库', '[进度落盘失败] ' + dir + ' ' + String((err && err.message) || err));
    return false;
  }
});

// 书库保存：串行队列 + 磁盘解析缓存。多个保存并发时不会互相覆盖；磁盘未变时不再每轮重新读+parse。
let libDiskCache = { mtimeMs: -1, size: -1, data: null };
let libSaveChain = Promise.resolve();
async function readLibraryDiskCached() {
  const st = await fsp.stat(libJson());
  if (libDiskCache.data && libDiskCache.mtimeMs === st.mtimeMs && libDiskCache.size === st.size) return libDiskCache.data;
  const data = JSON.parse(await fsp.readFile(libJson(), 'utf8'));
  libDiskCache = { mtimeMs: st.mtimeMs, size: st.size, data };
  return data;
}
ipcMain.handle('state:library', async (e, lib) => {
  const run = libSaveChain.then(async () => {
    // 落盘前先和磁盘上的 library.json 合并: 命令行下载刚写的 作者/来源/标签/分类 不能被渲染进程的旧副本冲掉
    try {
      const disk = await readLibraryDiskCached();
      if (disk && disk.comics && lib && lib.comics) {
        for (const k of Object.keys(disk.comics)) {
          const d = disk.comics[k] || {};
          const m = lib.comics[k];
          if (!m) { lib.comics[k] = d; continue; }
          const merged = Object.assign({}, d, m);
          if (m.tags) merged.tags = Array.from(new Set((m.tags || []).concat(d.tags || [])));
          if (m.categories) merged.categories = Array.from(new Set((m.categories || []).concat(d.categories || [])));
          if (!merged.author && d.author) merged.author = d.author;
          if (!merged.source && d.source) merged.source = d.source;
          lib.comics[k] = merged;
        }
        if (Array.isArray(lib.categories) && Array.isArray(disk.categories)) {
          lib.categories = Array.from(new Set(lib.categories.concat(disk.categories)));
        }
      }
    } catch (e2) {}
    await writeJSON(libJson(), lib);
    try {
      const st = await fsp.stat(libJson());
      libDiskCache = { mtimeMs: st.mtimeMs, size: st.size, data: lib };
    } catch (e3) { libDiskCache = { mtimeMs: -1, size: -1, data: null }; }
    return true;
  });
  libSaveChain = run.catch(() => {});
  return await run;
});

/* 是否统计书籍体积（书架卡片上显示的那个大小）。
   默认关：统计它要给每个图片文件 stat 一次，实测 9 万个文件要 8.8 秒，
   占整个重建时间的一半。开关放在设置 → 显示里。 */
function wantSizes() { try { return !!readCfg().showSize; } catch (e) { return false; } }
ipcMain.handle('set:getShowSize', () => wantSizes());
ipcMain.handle('set:showSize', (e, v) => {
  try { const c = readCfg(); c.showSize = !!v; writeCfg(c); return { ok: true }; } catch (err) { return { ok: false, msg: String(err) }; }
});

// 设置面板的「网络代理」: 读取现状 / 保存并重新探活(不用重启应用)
ipcMain.handle('proxy:get', () => ({ cfg: cfgProxyRaw(), active: PROXY_ACTIVE || '', source: PROXY_SRC }));
ipcMain.handle('proxy:set', async (e, v) => {
  const raw = String(v == null ? '' : v).trim();
  try { const c = readCfg(); c.proxy = raw; writeCfg(c); } catch (err) { return { ok: false, msg: '写入配置失败: ' + String((err && err.message) || err) }; }
  return await applyProxy('设置');
});

ipcMain.handle('lib:rescan', async (e, opts) => {
  rescanInProgress = true;
  pendingReload = false;
  if (opts && opts.quiet) watchMuteUntil = Date.now() + 20000;   // 静默重建: 连"文件变了自动刷新"也一起压住
  const { execFile } = require('node:child_process');
  const script = path.join(LIB, '_scripts', 'build-library.mjs');
  if (!fs.existsSync(script)) { rescanInProgress = false; return { ok: false, msg: '找不到 _scripts/build-library.mjs' }; }
  return await new Promise((res) => {
    const finish = (payload) => {
      rescanInProgress = false;
      watchMuteUntil = Date.now() + 3000;   // 收尾后的残留写入事件也不再触发第二次刷新
      res(payload);
    };
    // 关键: Electron 作为 Node 跑脚本必须带 ELECTRON_RUN_AS_NODE, 否则子进程不退出, 回调永不触发, 界面点了没反应
    const args = [script, '--lib', LIB];
    if (opts && opts.offline) args.push('--offline');
    // 只重建这几本(--only 是增量: 其余书从现有 _manifest.json 沿用)。
    // 允许调用方传 dirs: [书目录] —— 删页/删话/删书/合并文件夹这类只影响一本书的操作,
    // 原来一律走全量重建(711 本 9.4 秒), 现在只扫那一本(约 2.7 秒, 且大头是 node 启动)。
    // 书目录名里带逗号/全角逗号的, --only 的分隔符会把它切断 -> 宁可变慢也不冒摘错书的风险, 退回全量。
    let onlyDirs = (opts && Array.isArray(opts.dirs)) ? opts.dirs.filter((d) => typeof d === 'string' && d.trim()) : [];
    if (onlyDirs.length && onlyDirs.some((d) => /[,，]/.test(d))) onlyDirs = [];
    if (onlyDirs.length && opts.dirs.length && onlyDirs.length !== opts.dirs.length) onlyDirs = [];
    if (onlyDirs.length) args.push('--only', onlyDirs.join(','));
    if (opts && opts.extOnly) args.push('--ext-only');   // 只重扫外部目录，几百毫秒
    if (wantSizes()) args.push('--sizes');               // 设置里开了"显示体积"才算
    execFile(process.execPath, args, { cwd: LIB, timeout: 120000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }, (err, stdout, stderr) => {
      if (err) finish({ ok: false, msg: String(stderr || err.message).slice(0, 800) });
      else {
        if (opts && opts.quiet) {
          if (win && !win.isDestroyed()) {
          win.webContents.send('library:rebuilt');
          logLine('禁漫', '[收尾重建] 已通知前端');
        }   // 复用前端现成监听器: saveShelfView + reload
        } else {
          reload();
        }
        finish({ ok: true, msg: String(stdout).trim() });
      }
    });
  });
});

/* ================= 下载 ================= */
let dlAbort = null;
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/[\s.]+$/, '').slice(0, 120);   // 与渲染层同名规则一致

// ── pixiv 作者作品集: 下载前把该作者的书归拢 ──
// 规则(用户定的): 同一作者的作品统一收进「<作者> 作品集」, 一个作品一话, 序号按发布时间倒序。
// 只有一本书、且还没建集的作者先保持独立; 等他下第二本时脚本会自动建集并把旧的收编。
function collectAuthor(author) {
  return new Promise((resolve) => {
    const script = path.join(LIB, '_scripts', 'collect-author.mjs');
    if (!fs.existsSync(script)) return resolve(null);
    let buf = '';
    let p;
    try { p = require('node:child_process').spawn(NODE_BIN, [script, '--author', String(author)], { cwd: LIB, env: { ...process.env, ...proxyEnvReady() } }); }
    catch (e) { return resolve(null); }
    p.stdout.on('data', (d) => { buf += d; });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const line = String(buf).trim().split('\n').pop() || '';
      try { resolve(JSON.parse(line)); } catch (e) { resolve(null); }
    });
  });
}

async function dlmod() {
  const p = path.join(LIB, '_scripts', 'lib', 'downloader.mjs');
  if (!fs.existsSync(p)) throw new Error('找不到下载模块: ' + p);
  return await import(pathToFileURL(p).href);
}

function sendDl(ev) {
  validateDlEvent(ev);
  if (win && !win.isDestroyed()) win.webContents.send('dl:event', ev);
  updateTaskbarProgress(ev);
}

/* dl:event 的字段契约
   fetch-book 用 @@XXX@@ 标记行把事件打到 stdout, 主进程用
   s.slice(s.indexOf('@@XXX@@') + 长度) 抠出 JSON 再转成对象发给界面。
   这套解析**少一个字段不会报错** —— 界面只会"什么都不显示"或"步骤条卡在第一步"
   (工程记录里两者都真实发生过)。所以在这里按类型校验必备字段。
   表里只列"界面真的依赖"的字段, 免得把可有可无的也吵出来。 */
const DL_EVENT_FIELDS = {
  start: ['total'],
  'chapter-start': ['index'],
  'chapter-done': ['index'],
  'chapter-error': ['index', 'message'],
  prog: ['stage', 'got', 'total'],            // stage 缺失会让四步进度条永远停在第一步
  'tag-start': ['total'],
  'tag-progress': ['done', 'total'],
  'batch-start': ['total'],
  'work-start': ['index', 'total'],
  'work-done': ['index', 'total'],
  log: ['line'],
  error: ['message'],
  done: [], rebuilt: [], cancelled: []
};
function validateDlEvent(ev) {
  try {
    const t = ev && ev.type;
    if (!t) return;
    const need = DL_EVENT_FIELDS[t];
    if (!need) { logLine('契约', '[dl:event] 未知事件类型 "' + t + '"（主进程与 fetch-book 的标记行协议可能对不上）'); return; }
    const miss = need.filter((k) => ev[k] === undefined || ev[k] === null);
    if (miss.length) {
      logLine('契约', '[dl:event] "' + t + '" 缺字段: ' + miss.join(', ') + ' | 实到: ' + JSON.stringify(ev).slice(0, 200));
    }
  } catch (e) {}
}

/* 任务栏进度: 下载/更新时在任务栏图标上画进度条(Windows 自带那种)。
   所有下载事件都经过 sendDl, 所以挂这一处就够, 不必改每个转发点。
   事件语义: prog=单本逐章, tag-progress=容器批量逐本, done/error/cancelled=整个任务结束。 */
function updateTaskbarProgress(ev) {
  try {
    if (!win || win.isDestroyed()) return;
    const t = ev && ev.type;
    if (t === 'done' || t === 'error' || t === 'cancelled') { win.setProgressBar(-1); return; }   // -1 = 清除
    let got = 0, total = 0;
    if (t === 'tag-progress') { got = Number(ev.done) || 0; total = Number(ev.total) || 0; }
    else if (t === 'prog') { got = Number(ev.got) || 0; total = Number(ev.total) || 0; }
    else return;
    if (total > 0) win.setProgressBar(Math.max(0, Math.min(1, got / total)));
  } catch (e) {}
}

// 通用解析: 交给适配器 CLI(_scripts\sites\fetch-book.mjs --probe), 它自己会把代理环境准备好
let probeChild = null;
// 「浏览器标签」批量收集要逐个解析几十本（抖音一条作品就要读一次页面），
// 和单本解析共用 probeChild 会互相杀：点一次「收下这一页」就把整批解析打断，
// 5 分钟的超时也撑不到 47 本跑完 → 界面表现为「解析中断」。所以给它单独一条槽 + 更长的超时。
let batchChild = null;
async function probeSite(url, onMore) {
  const u = String(url || '').trim();
  if (!u) return { ok: false, msg: '地址不能为空' };
  const script = path.join(LIB, '_scripts', 'sites', 'fetch-book.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\sites\\fetch-book.mjs' };
  await refreshProxyIfStale();   // 上次没代理、但配置里写了端口: 说不定这会儿代理已经打开了
  const { spawn } = require('node:child_process');
  const isBatch = /^browsertabs:/i.test(u);
  if (isBatch) {
    if (batchChild) { try { batchChild.kill(); } catch (e) {} batchChild = null; }
  } else if (probeChild) { try { probeChild.kill(); } catch (e) {} probeChild = null; }
  const out = await new Promise((res) => {
    const p2 = spawn(NODE_BIN, [script, '--probe', '--url', u], { cwd: LIB, env: { ...process.env } });
    if (isBatch) batchChild = p2; else probeChild = p2;
    // 批量收集要跑几十本, 单本解析几十秒就完; 超时分开设, 到点才 kill
    const killMs = isBatch ? 1800000 : 300000;
    const killTimer = setTimeout(() => { try { p2.kill(); } catch (e2) {} }, killMs);
    let buf = '', result = null;
    const feed = (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.indexOf('@@MORE@@') >= 0) {
          if (onMore) { try { onMore(JSON.parse(line.slice(8))); } catch (e) {} }
          continue;
        }
        if (line.indexOf('@@WORKS-DONE@@') >= 0) {
          if (onMore) { try { const j2 = JSON.parse(line.slice(14)); onMore({ done: true, total: j2.total }); } catch (e) {} }
          if (probeChild === p2) probeChild = null;
          if (batchChild === p2) batchChild = null;
          continue;
        }
        if (line.indexOf('@@WORKS-ERR@@') >= 0) {
          if (onMore) { try { onMore({ error: JSON.parse(line.slice(13)).msg }); } catch (e) {} }
          continue;
        }
        if (line.indexOf('@@RESULT@@') >= 0 && !result) {
          result = line;
          if (onMore) res(line + '\n');
          continue;
        }
        // 其它行(如'正在数页数…已找到 119 页'): 也转发给界面, 否则解析那 10~20 秒界面一片死寂
        const s0 = line.trim();
        if (s0 && s0.indexOf('@@') < 0 && onMore) { try { onMore({ log: s0 }); } catch (e) {} }
      }
    };
    p2.stdout.on('data', feed);
    p2.stderr.on('data', feed);
    p2.on('error', (err) => { clearTimeout(killTimer); res('SPAWN-ERR ' + String(err && err.message || err)); });
    p2.on('exit', () => { clearTimeout(killTimer); res(result ? result : buf); });
  });
  const line = String(out).split('\n').filter((l) => l.indexOf('@@RESULT@@') >= 0).pop();
  if (!line) return { ok: false, msg: '解析失败: ' + String(out).trim().split('\n').slice(-3).join(' ') };
  let j;
  try { j = JSON.parse(line.replace('@@RESULT@@', '').trim()); } catch (e) { return { ok: false, msg: '解析结果读不出来' }; }
  if (!j.ok) return { ok: false, msg: j.msg || '解析失败' };
  return j;
}

ipcMain.handle('dl:resolve', async (e, url) => {
  try {
    const sender = e.sender;
    const j = await probeSite(url, (more) => {
      try {
        if (more && more.log) sender.send('dl:resolve-log', more.log);   // 解析进度(数页数/取地址)实时给界面
        else sender.send('dl:more-works', more);
      } catch (e2) {}
    });
    if (!j.ok) return j;
    return { ok: true, site: j.site, title: j.title, rawTitle: j.rawTitle, author: j.author, desc: j.desc, cover: j.cover, chapters: j.chapters, chapterList: j.chapterList || null, url: j.url, tagBatch: j.tagBatch, galleries: j.galleries, pickList: j.pickList, pagePreview: j.pagePreview || null, next: j.next || "" };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err) };
  }
});

// 后台补 pixiv 作品缩略图和标题: 不杀上一批, 改成队列串行; 限流/错误实时透传给前端
let pickChild = null, pickQueue = [], pickRateMsg = '', pickErrMsg = '';
function startPickDetails(ids, sender) {
  pickRateMsg = ''; pickErrMsg = '';
  logLine('下载', '[pick-details] 收到 ' + ids.length + ' 个 id: ' + ids.slice(0, 4).join(',') + (ids.length > 4 ? ' …' : ''));
  const script = path.join(LIB, '_scripts', 'sites', 'fetch-book.mjs');
  const { spawn } = require('node:child_process');
  pickChild = spawn(NODE_BIN, [script, '--pick-details', '--ids', ids.join(',')], {
    cwd: LIB,
    env: { ...process.env, ...proxyEnv(), JM_PROXY_READY: '1' }
  });
  const child = pickChild;
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.startsWith('@@PICK-RATE@@')) {
        try {
          const j = JSON.parse(line.slice(13));
          pickRateMsg = j.msg || 'pixiv 限流';
          sender.send('pick-detail', { rate: true, msg: pickRateMsg, remaining: j.remaining, failed: j.failed, done: j.done });
        } catch (e) {}
      } else if (line.startsWith('@@PICK-ERR@@')) {
        try {
          const j = JSON.parse(line.slice(12));
          pickErrMsg = j.msg || '';
          sender.send('pick-detail', { error: true, id: j.id, msg: pickErrMsg });
        } catch (e) {}
      } else if (line.startsWith('@@PICK@@')) {
        try {
          const j = JSON.parse(line.slice(8));
          sender.send('pick-detail', j);
        } catch (err) { console.error('[pick-details] parse error:', err.message, line.slice(0, 100)); }
      } else if (line) {
        console.log('[pick-details] stdout:', line.slice(0, 200));
      }
    }
  });
  child.stderr.on('data', (d) => { console.log('[pick-details] stderr:', String(d).slice(0, 300)); });
  child.on('error', (err) => { console.error('[pick-details] spawn error:', err.message); });
  child.on('close', (code) => {
    console.log('[pick-details] exit code:', code);
    pickChild = null;
    if (pickQueue.length) {
      const next = pickQueue.shift();
      startPickDetails(next, sender);
    } else {
      sender.send('pick-detail-done', { rate: pickRateMsg, err: pickErrMsg });
      pickRateMsg = ''; pickErrMsg = '';
    }
  });
}
ipcMain.handle('dl:pick-details', async (e, ids) => {
  if (!Array.isArray(ids) || !ids.length) return { ok: false };
  if (pickChild) { pickQueue.push(ids); return { ok: true, queued: true }; }
  startPickDetails(ids, e.sender);
  return { ok: true };
});
ipcMain.handle('dl:pick-stop', () => { pickQueue = []; if (pickChild) { try { pickChild.kill(); } catch (e) {} pickChild = null; } return { ok: true }; });

let dlProc = null;
ipcMain.handle('dl:start', async (e, opts) => {
  if (dlProc) return { ok: false, msg: '已有下载任务在进行中' };
  const url = String(opts && (opts.url || opts.slug) || '').trim();
  const name = String(opts && opts.name || '').trim();
  if (!url || !name) return { ok: false, msg: '缺少地址或书名' };
  const script = path.join(LIB, '_scripts', 'sites', 'fetch-book.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\sites\\fetch-book.mjs' };
  const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/[\s.]+$/, '').slice(0, 120);
  // pixiv 单本下载: 作者已有(或即将有)作品集时, 这本书直接进集, 不再单独占一本书
  let dirName = name;
  const author = String((opts && opts.author) || '').trim();
  if (author && /pixiv\.net/i.test(url)) {
    const c = await collectAuthor(author);
    if (c && c.ok && !c.skipped && c.collection) {
      dirName = c.collection;
      logLine('下载', '[作品集] 归入 ' + dirName + '（该作者已有 ' + c.total + ' 话）');
    }
  }
  const out = path.join(LIB, '漫画', safe(dirName));
  if (fs.existsSync(out)) {   // 已下过且有图 -> 直接说已下载过
    let hasImg = false;
    try {
      const walk = (p2) => {
        for (const e2 of fs.readdirSync(p2, { withFileTypes: true })) {
          if (hasImg) return;
          const q2 = path.join(p2, e2.name);
          if (e2.isDirectory()) walk(q2);
          else if (/\.(webp|jpg|jpeg|png|gif)$/i.test(e2.name)) { hasImg = true; return; }
        }
      };
      walk(out);
    } catch (e2) {}
    // 目录里已经有图也不再拦着: fetch-book 会跳过已存在的话、只补齐缺的
    if (hasImg) logLine('下载', '[续下] ' + safe(dirName) + ' 目录已有图片，继续补齐缺的章节');
  }
  const { spawn } = require('node:child_process');
  const args = [script, '--url', url, '--dir', safe(dirName)];
  if (opts.from) args.push('--from', String(opts.from));
  if (opts.to) args.push('--to', String(opts.to));
  if (opts.merge) args.push('--merge');   // 所有图片合并到一个文件夹
  if (opts.pick) args.push('--pick', String(opts.pick));   // 前端勾选的列表(gid|url;gid2|url2 或 id1,id2)
  if (opts.chapters) args.push('--chapters', String(opts.chapters));   // 前端勾选的话序号 "1,3,5-8"
  if (opts.pages) args.push('--pages', String(opts.pages));   // 前端勾选的页号 "1,3,5-8"(下载前预览用)
  if (opts.chapterId) args.push('--chapter-id', String(opts.chapterId));   // 页勾选时锁定预览所属的那一章
  dlActive = true; pendingReload = false;   // jmRunning 归源站更新/jm 任务独立使用, 双路并行各自管自己的静默标记
  logLine('下载', '[开始] ' + url + ' -> ' + safe(dirName) + (args.indexOf('--from') >= 0 ? ' [' + args.slice(args.indexOf('--from')).join(' ') + ']' : ''));
  await refreshProxyIfStale();   // 代理是后开的: 这里再探一次, 不用重启
  dlProc = spawn(NODE_BIN, args, { cwd: LIB, env: { ...process.env, ...proxyEnvReady() } });
  let buf = '', doneInfo = null, lastProgSent = 0, childRebuilt = false, lastErrMsg = '';
  const SD = (ev) => sendDl(Object.assign({ src: 'dl' }, ev));   // 通用下载链路事件统一打 src:'dl'
  const handleLine = (line) => {
    const s = String(line);
    // 脚本自报的失败原因(取章节失败/运行中断): 退出码非 0 时拼进错误提示,
    // 否则界面上只剩一句「下载脚本退出码 1」, 用户根本不知道是代理没开还是站点挂了。
    if (s.indexOf('@@RESULT@@') >= 0) {
      try { const jr = JSON.parse(s.slice(s.indexOf('@@RESULT@@') + 10)); if (jr && jr.ok === false && jr.msg) lastErrMsg = String(jr.msg); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@START@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@START@@') + 9)); SD({ type: 'start', total: j.total, out: j.out }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@CH@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@CH@@') + 6)); SD({ type: 'chapter-start', index: j.index - 1, label: j.label }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@CHDONE@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@CHDONE@@') + 10)); SD({ type: 'chapter-done', index: j.index - 1, label: j.label, got: j.got, expected: j.expected, bytes: j.bytes, widths: [], failed: j.failed || 0, cbz: false }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@CHERR@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@CHERR@@') + 9)); SD({ type: 'chapter-error', index: j.index - 1, label: j.label, message: j.message }); } catch (e2) {}
      return;
    }
              if (s.indexOf('@@PROG@@') >= 0) {
      const now = Date.now();
      if (now - lastProgSent < 200) return;
      lastProgSent = now;
      try { const j = JSON.parse(s.slice(s.indexOf('@@PROG@@') + 8)); SD({ type: 'prog', stage: j.stage, index: j.index, got: j.got, total: j.total, bytes: j.bytes }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@TAGSTART@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@TAGSTART@@') + 12)); SD({ type: 'tag-start', total: j.total }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@TAGPROG@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@TAGPROG@@') + 12)); SD({ type: 'tag-progress', done: j.done, total: j.total, title: j.title }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@REBUILT@@') >= 0) {
      try { const j = JSON.parse(s.slice(s.indexOf('@@REBUILT@@') + 11)); childRebuilt = true; SD({ type: 'rebuilt', ok: !!j.ok }); } catch (e2) {}
      return;
    }
    if (s.indexOf('@@DONE@@') >= 0) { try { doneInfo = JSON.parse(s.slice(s.indexOf('@@DONE@@') + 8)); } catch (e2) {} return; }   // 收尾统一在 exit 里发
    if (s.trim()) { logLine('下载', s.trim()); SD({ type: 'log', line: s.trim() }); }
  };
  const onData = (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handleLine(line); }
  };
  dlProc.stdout.on('data', onData);
  dlProc.stderr.on('data', onData);
  dlProc.on('error', (err) => SD({ type: 'log', line: '[启动失败] ' + String(err && err.message || err) }));
  dlProc.on('exit', async (code) => {
    if (buf.trim()) handleLine(buf);
    buf = '';
    logLine('下载', '[结束] ' + safe(dirName) + ' 退出码 ' + code);
    dlProc = null; dlActive = false;   // 不动 jmRunning: 源站更新可能还在并行跑
    // 任务结束后不自动 reload: 是否刷新由前端在收到 done/rebuilt 事件后自行决定
    if (code === 0) {
      // 子进程已自己重建过(tag 批量/单本都会发 @@REBUILT@@), 不再重复重建
      let incOk = false;
      // 一张图都没下到就不重建: 否则会在书库里留一个 0 张的空目录, 界面还显示"已增量重建",
      // 看起来像下载成功(典型场景: 把「浏览器标签」这类待挑列表当一本书下)。
      if (!childRebuilt && ((doneInfo && doneInfo.images) || 0) <= 0) {
        logLine('下载', '[跳过] 本次 0 张图片，不做增量重建');
        SD({ type: 'error', message: '没有下载到任何图片（0 张）：容器列表请用「下载选中」逐本下' });
        watchMuteUntil = Date.now() + 3000;
        return;
      }
      if (childRebuilt) {
        logLine('下载', '[增量] 子进程已重建完毕');
        incOk = true;
      } else {
        const bookDir = '漫画/' + safe(name);
        try { incOk = await rebuildBook(bookDir); logLine('下载', incOk ? '[增量] 已重建 ' + bookDir : '[增量重建失败] ' + bookDir); }
        catch (e3) { logLine('下载', '[增量重建异常] ' + String(e3 && e3.message || e3)); }
      }
      SD({ type: 'done', incremental: !!childRebuilt, summary: { chapters: (doneInfo && doneInfo.chapters) || 0, images: (doneInfo && doneInfo.images) || 0, bytes: (doneInfo && doneInfo.bytes) || 0 }, incremental: incOk });
    } else {
      SD({ type: 'error', message: '下载脚本退出码 ' + code + (lastErrMsg ? '：' + lastErrMsg : '（详情见上方日志）') });
    }
    // 吞掉收尾异步重建对 书库.html 的写事件(短暂静默), 不主动 reload
    watchMuteUntil = Date.now() + 3000;
  });
  return { ok: true, started: true, out: out, dir: path.basename(out) };
});

// 容器(EH tag / pixiv 作者主页)串行批量: 勾了哪几本、每本勾了哪几页, 逐本跑 fetch-book
let dlBatchProc = null, dlBatchAbort = false;
ipcMain.handle('dl:startBatch', async (e, req) => {
  if (dlProc || dlBatchProc) return { ok: false, msg: '已有下载任务在进行中' };
  const { spawn } = require('node:child_process');   // 批量路径原来漏了这行 → spawn 未定义被 catch 吞掉, 点了完全没反应
  const jobs = ((req && req.jobs) || []).filter((j) => j && j.url);
  if (!jobs.length) return { ok: false, msg: '没有勾选任何作品' };
  const script = path.join(LIB, '_scripts', 'sites', 'fetch-book.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\sites\\fetch-book.mjs' };
  dlActive = true;
  dlBatchAbort = false;
  // pixiv 作者主页批量: 整批共用一个「<作者名> 作品集」当父目录, 每个作品落成一话。
  // 以前每本各用自己书名当 --dir, 书名一旦拿不到就全变「未命名」, 整批塞进同一本里。
  const fromUrl = String((req && req.from) || '');
  const sharedBook = /pixiv\.net\/users\//i.test(fromUrl) ? safeName((req && req.book) || '') : '';
  if (sharedBook) logLine('下载', '[批量] 统一归入 ' + sharedBook + '（每个作品一话）');
  const SD = (ev) => sendDl(Object.assign({ src: 'dl' }, ev));
  logLine('下载', '[批量开始] ' + jobs.length + ' 本 <- ' + String((req && req.from) || '').slice(0, 120));
  SD({ type: 'batch-start', total: jobs.length, titles: jobs.map((j) => safeName(j.name || '')) });
  (async () => {
    let okN = 0, failN = 0, totalImgs = 0, totalBytes = 0, stopped = false, anyRebuilt = false;
    for (let i = 0; i < jobs.length; i++) {
      if (dlBatchAbort) { stopped = true; break; }
      const j = jobs[i];
      const name = sharedBook || safeName(j.name || '未命名');
      SD({ type: 'work-start', index: i, total: jobs.length, title: name });
      logLine('下载', '[' + (i + 1) + '/' + jobs.length + '] 开始 ' + name + (j.pages ? '（只下勾选的页）' : ''));
      const args = [script, '--url', String(j.url), '--dir', name];
      if (j.pages) args.push('--pages', String(j.pages));
      if (j.chapters) args.push('--chapters', String(j.chapters));
      if (j.merge) args.push('--merge');
      await refreshProxyIfStale();   // 代理后开的情况: 每 30 秒最多重探一次, 后面的书直接吃探到的值
      const res = await new Promise((resolve) => {
        const child = spawn(NODE_BIN, args, { cwd: LIB, env: { ...process.env, ...proxyEnvReady() } });
        dlBatchProc = child;
        let buf = '', lastProgSent = 0, lastStage = '', doneInfo = null, childRebuilt = false, lastErrMsg = '';
        const handleLine = (line) => {
          const s = String(line);
          if (s.indexOf('@@RESULT@@') >= 0) {   // 脚本自报的失败原因(取章节失败/运行中断), 收尾时拼进提示
            try { const kr = JSON.parse(s.slice(s.indexOf('@@RESULT@@') + 10)); if (kr && kr.ok === false && kr.msg) lastErrMsg = String(kr.msg); } catch (e2) {}
            return;
          }
          if (s.indexOf('@@START@@') >= 0) { try { const k = JSON.parse(s.slice(9)); SD({ type: 'start', total: k.total, out: k.out, work: i }); } catch (e2) {} return; }
          if (s.indexOf('@@CH@@') >= 0) { try { const k = JSON.parse(s.slice(6)); SD({ type: 'chapter-start', index: k.index - 1, label: k.label, work: i }); } catch (e2) {} return; }
          if (s.indexOf('@@CHDONE@@') >= 0) { try { const k = JSON.parse(s.slice(10)); SD({ type: 'chapter-done', index: k.index - 1, label: k.label, got: k.got, expected: k.expected, bytes: k.bytes, failed: k.failed || 0, cbz: false, work: i }); } catch (e2) {} return; }
          if (s.indexOf('@@CHERR@@') >= 0) { try { const k = JSON.parse(s.slice(9)); SD({ type: 'chapter-error', index: k.index - 1, label: k.label, message: k.message, work: i }); } catch (e2) {} return; }
                    if (s.indexOf('@@PROG@@') >= 0) {
            try { logLine('诊断', '批量收到 PROG: ' + s.trim().slice(0, 120)); } catch (e) {}
            const now = Date.now();
            // 阶段切换(stage 变了)必须立刻转发, 否则步骤条会卡在旧的一步
            let stg = ''; try { stg = JSON.parse(s.slice(8)).stage || ''; } catch (e) {}
            if (stg === lastStage) { if (now - lastProgSent < 200) return; }
            lastStage = stg;
            lastProgSent = now;
            try { const k = JSON.parse(s.slice(8)); SD({ type: 'prog', stage: k.stage, index: k.index, got: k.got, total: k.total, bytes: k.bytes, work: i }); } catch (e2) {}
            return;
          }
          if (s.indexOf('@@REBUILT@@') >= 0) { try { const k = JSON.parse(s.slice(11)); childRebuilt = true; SD({ type: 'rebuilt', ok: !!k.ok, work: i }); } catch (e2) {} return; }
          if (s.indexOf('@@DONE@@') >= 0) { try { doneInfo = JSON.parse(s.slice(8)); } catch (e2) {} return; }
          if (s.trim()) { logLine('下载', '  ' + s.trim()); SD({ type: 'log', line: s.trim(), work: i }); }
        };
        const onData = (d) => {
          buf += String(d);
          let ix;
          while ((ix = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, ix); buf = buf.slice(ix + 1); handleLine(line); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('error', (err) => { SD({ type: 'log', line: '[启动失败] ' + String(err && err.message || err), work: i }); resolve({ code: -1 }); });
        child.on('exit', (code) => {
          if (buf.trim()) handleLine(buf);
          buf = '';
          resolve({ code: code, info: doneInfo, rebuilt: childRebuilt, err: lastErrMsg });
        });
      });
      dlBatchProc = null;
      const info = res.info || {};
      totalImgs += info.images || 0;
      totalBytes += info.bytes || 0;
      if (res.code === 0) okN++; else failN++;
      logLine('下载', '[' + (i + 1) + '/' + jobs.length + '] ' + (res.code === 0 ? '完成' : '失败(退出码 ' + res.code + ')' + (res.err ? '：' + res.err : '')) + ' ' + name);
      SD({ type: 'work-done', index: i, total: jobs.length, title: name, ok: res.code === 0, images: info.images || 0, bytes: info.bytes || 0, rebuilt: !!res.rebuilt, msg: res.err || '' });
      anyRebuilt = anyRebuilt || !!res.rebuilt;
    }
    if (sharedBook) {
      const a = sharedBook.replace(/\s*作品集$/, '');
      const c = await collectAuthor(a);
      if (c && c.ok && !c.skipped) logLine('下载', '[作品集] ' + c.collection + ' 已按最新排序（' + c.total + ' 话）');
    }
    dlActive = false;
    dlBatchProc = null;
    logLine('下载', '[批量结束] 成功 ' + okN + ' / 失败 ' + failN + (stopped ? '（被取消）' : ''));
    SD({ type: 'done', incremental: anyRebuilt, summary: { chapters: okN, images: totalImgs, bytes: totalBytes }, cancelled: stopped, batch: true, jobs: jobs.length });   // 批量也要报增量, 否则收尾按钮显示成「全量更新书库」
    watchMuteUntil = Date.now() + 3000;
  })();
  return { ok: true, started: true, jobs: jobs.length };
});
ipcMain.handle('dl:batchCancel', () => {
  dlBatchAbort = true;
  if (dlBatchProc) { try { dlBatchProc.kill(); } catch (e) {} dlBatchProc = null; }
  sendDl({ type: 'cancelled', src: 'dl' });
  return true;
});

ipcMain.handle('dl:works-more', async (e, nextUrl) => {
  const nx = String(nextUrl || '').trim();
  if (!nx) return { ok: false, msg: '没有下一批的链接了' };
  const script = path.join(LIB, '_scripts', 'sites', 'fetch-book.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 fetch-book.mjs' };
  const { spawn } = require('node:child_process');
  const out = await new Promise((res) => {
    const p2 = spawn(NODE_BIN, [script, '--probe', '--tag-next', nx], { cwd: LIB, env: { ...process.env } });
    let buf = '';
    p2.stdout.on('data', (d) => { buf += String(d); });
    p2.stderr.on('data', (d) => { buf += String(d); });
    p2.on('error', (err) => res('SPAWN-ERR ' + String(err && err.message || err)));
    p2.on('exit', () => res(buf));
    setTimeout(() => { try { p2.kill(); } catch (e2) {} }, 60000);
  });
  const line = String(out).split('\n').filter((l) => l.indexOf('@@RESULT@@') >= 0).pop();
  if (!line) return { ok: false, msg: '继续取失败: ' + String(out).trim().split('\n').slice(-2).join(' ') };
  try { return JSON.parse(line.replace('@@RESULT@@', '').trim()); } catch (e2) { return { ok: false, msg: '继续取的结果读不出来' }; }
});
ipcMain.handle('dl:preview-end', () => clearPreviewCache('预览结束'));
ipcMain.handle('dl:preview-keep', (e, works) => {
  try { (Array.isArray(works) ? works : []).forEach((w) => { if (w) keptWorks.add(String(w)); }); } catch (e2) {}
  return { ok: true, kept: keptWorks.size };
});
// ── 浏览器标签（读那个带 --remote-debugging-port=9333 的 Chrome，主进程直接 HTTP，不用起子进程）──
const BROWSER_PORT = 9333;          // 兼容旧调用（默认 Chrome）
const BROWSER_PORTS = [9333, 9334]; // Chrome / Edge 各一个调试端口
// 谁在监听就用谁：用户在"站点总览"里选 Edge 启动，调试端口是 9334，
// 以前这里写死 9333 就会报"连不上浏览器调试端口 9333"。
async function resolveBrowserPort() {
  for (const p of BROWSER_PORTS) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1200);
      const r = await fetch('http://127.0.0.1:' + p + '/json/version', { signal: ac.signal });
      clearTimeout(t);
      if (r.ok) return p;
    } catch (e) {}
  }
  return 0;
}
// 抖音 / 小红书：只有「单条作品 / 单篇笔记」算作品页。
// 主页（抖音 /user/…、小红书 /user/profile/…）和收藏、喜欢、发现流、搜索结果都是容器页，
// 展开就是上百本：既不算作品页（「收下这一页」会拦下），也不进「列出开着的标签」。
// 判定口径必须和 _scripts/sites/fetch-book.mjs 里的 isWork/isBox 一致，改一处要同步另一处。
const DY_HOST_RE = /(^|\.|\/\/)(douyin|iesdouyin)\.com\//i;
const XHS_HOST_RE = /(^|\.|\/\/)(xiaohongshu\.com|xhslink\.com)\//i;
function isDyWorkUrl(s) {
  return DY_HOST_RE.test(s) && (/\/note\/\d{6,}/i.test(s) || /\/video\/\d{6,}/i.test(s) || /[?&]modal_id=\d{6,}/i.test(s));
}
function isXhsWorkUrl(s) {
  return XHS_HOST_RE.test(s) && (/\/explore\/[0-9a-z]{16,}/i.test(s) || /\/discovery\/item\/[0-9a-z]{16,}/i.test(s) || /\/note\/[0-9a-z]{16,}/i.test(s) || /[?&]noteId=[0-9a-z]{16,}/i.test(s));
}
function isWorkTabUrl(u) {
  const s = String(u || '');
  return /e-hentai\.org\/g\/\d+\/[0-9a-f]+/i.test(s) ||
         /nhentai\.net\/g\/\d+/i.test(s) ||
         /pixiv\.net\/artworks\/\d+/i.test(s) ||
         /pixiv\.net\/users\/\d+/i.test(s) ||
         /e-hentai\.org\/tag\//i.test(s) ||
         isDyWorkUrl(s) ||
         isXhsWorkUrl(s);
}
// 作品 id：EH/nhentai/pixiv 的数字 id、抖音作品 id、小红书笔记 id（待挑列表去重用）
function workIdOfUrl(s) {
  const t = String(s || '');
  const m = t.match(/\/(?:g|artworks)\/(\d+)/) ||
    t.match(/\/(?:note|video)\/(\d{6,})/) || t.match(/[?&]modal_id=(\d{6,})/) ||
    t.match(/\/(?:explore|discovery\/item|note)\/([0-9a-z]{16,})/i) || t.match(/[?&]noteId=([0-9a-z]{16,})/i);
  return m ? m[1] : '';
}
// 待挑列表的去重键：抖音/小红书按作品 id（同一篇笔记的 xsec_token 过一阵就换一个，拿完整 URL 比会当成两本），
// 其余站按去掉 query 的地址。口径和 _scripts/sites/fetch-book.mjs 的 pendKey 一致。
function pendingKey(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  const wid = workIdOfUrl(s);
  if (wid && DY_HOST_RE.test(s)) return 'dy:' + wid;
  if (wid && XHS_HOST_RE.test(s)) return 'xhs:' + wid;
  return s.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}
// 禁漫作品页: 只认 /album/<id> 和 /photo/<id>; 首页/搜索页/标签列表页一律不算(容器页会展开成上百本)
// 镜像域名很多(18comic.vip/.org/.club/.one, jmcomic1.me ...), 所以按 host 里的 18comic/jmcomic 判断, 不写死域名
function isJmWorkTabUrl(u) {
  const s = String(u || '');
  try {
    const x = new URL(s);
    if (!/(^|\.)(18comic|jmcomic)\w*\.[a-z]/i.test(x.hostname)) return false;
    return /^\/(album|photo)\/\d+/i.test(x.pathname);
  } catch (e) { return false; }
}
async function browserTabs() {
  const bp = await resolveBrowserPort();
  if (!bp) return { ok: false, msg: '连不上浏览器调试端口 9333/9334（先用「站点总览」里的按钮启动一次 Chrome 或 Edge）' };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    const r = await fetch('http://127.0.0.1:' + bp + '/json/list', { signal: ac.signal });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, msg: '浏览器调试端口没响应(HTTP ' + r.status + ')' };
    const list = await r.json();
    const tabs = (list || []).filter((x) => x.type === 'page' && x.url && !/^(devtools:|chrome:|about:)/i.test(x.url))
      .map((x) => ({ id: x.id, url: x.url, title: x.title || '', active: !!x.active, work: isWorkTabUrl(x.url) }));
    return { ok: true, port: bp, tabs: tabs, 作品页: tabs.filter((t) => t.work).length };
  } catch (e) {
    return { ok: false, msg: '连不上浏览器调试端口 ' + bp + '（浏览器没开，或者不是用 open-chrome.mjs 启动的）' };
  }
}
ipcMain.handle('tabs:list', async () => browserTabs());
// ── 浏览器标签的"待挑列表"(pending.json): 收下的本子会累积, 关弹窗不丢; 已入库的自动移出 ──
const PENDING_FILE = path.join(DEFAULT_LIB, '_scripts', 'jm', 'pending.json');   // 和 fetch-book 里的路径一致(装在哪个盘都跟安装目录走)
function readPending() {
  try { const a = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function writePending(list) { try { fs.writeFileSync(PENDING_FILE, JSON.stringify(list, null, 1), 'utf8'); } catch (e) {} }
function inLibrary(url) {
  // 按 url 精确比对: 以前是"在 library.json 全文里搜字符串", id 是 7 位数字,
  // 撞上任何别的字段(页数/日期/别站 id)都会误判成"已入库" → 把待挑列表里刚收的条目误删。
  const u = String(url || '').trim();
  if (!u) return false;
  try {
    const lib = JSON.parse(fs.readFileSync(path.join(LIB, 'library.json'), 'utf8'));
    const comics = (lib && lib.comics) || {};
    const key = pendingKey(u);
    for (const k of Object.keys(comics)) {
      const s = comics[k] && comics[k].source;
      const cu = s && String(s.url || '').trim();
      if (!cu) continue;
      if (cu === u || pendingKey(cu) === key) return true;   // 精确相同, 或同一条作品(抖音/小红书换了 token)
    }
    return false;
  } catch (e) { return false; }
}
function prunePending() {
  const list = readPending();
  const keep = list.filter((x) => !inLibrary(x.url));   // 按 url 精确比对(以前按 id 全文搜, 会误判)   // 下载成功后(已入库)自动移出
  if (keep.length !== list.length) writePending(keep);
  return keep;
}
ipcMain.handle('tabs:pending', () => ({ ok: true, items: prunePending() }));
ipcMain.handle('tabs:pending-add', (e, item) => {
  const it = item && typeof item === 'object' ? item : null;
  if (!it || !it.url) return { ok: false, msg: '没有 url' };
  const list = prunePending();
  const k = pendingKey(it.url);
  const hit = list.find((x) => pendingKey(x.url) === k);
  if (hit) Object.assign(hit, it);   // 同一条作品: 换成刚收下的地址(带最新 token), 刷新标题/封面, 不新增一行
  else list.push(it);
  writePending(list);
  return { ok: true, count: list.length };
});
ipcMain.handle('tabs:pending-clear', () => { writePending([]); return { ok: true }; });
ipcMain.handle('tabs:pending-drop', (e, url) => {
  const list = readPending().filter((x) => x.url !== String(url || ''));
  writePending(list);
  return { ok: true, count: list.length };
});
// 找出"用户正在看的那个标签": CDP 不给 active 标记, 所以挨个问每个标签
// "你可见吗/你有焦点吗"(document.visibilityState / hasFocus)。实测 54 个标签里恰好 1 个 visible。
// 后台被 Chrome 冻结的标签会连不上, 所以超时要短(700ms), 否则一次要点两秒多。
async function probeTabVisible(t) {
  return new Promise((resolve) => {
    let done = false, ws = null;
    const finish = (v) => { if (done) return; done = true; try { if (ws) ws.close(); } catch (e) {} resolve(v); };
    if (!t || !t.webSocketDebuggerUrl) return finish(null);
    try { ws = new WebSocket(t.webSocketDebuggerUrl); } catch (e) { return finish(null); }
    const timer = setTimeout(() => finish(null), 700);
    ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.visibilityState + "|" + document.hasFocus()', returnByValue: true } })); } catch (e) { finish(null); } };
    ws.onmessage = (ev) => { try { const m = JSON.parse(String(ev.data)); if (m.id === 1) { clearTimeout(timer); finish(String((m.result && m.result.result && m.result.result.value) || '')); } } catch (e) {} };
    ws.onerror = () => finish(null);
    ws.onclose = () => finish(null);
  });
}
async function browserCurrentTab() {
  let list = null;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    const r = await fetch('http://127.0.0.1:' + (await resolveBrowserPort() || BROWSER_PORT) + '/json/list', { signal: ac.signal });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, msg: '浏览器调试端口没响应(HTTP ' + r.status + ')' };
    list = await r.json();
  } catch (e) {
    return { ok: false, msg: '连不上浏览器调试端口 9333/9334（先用「站点总览」里的按钮启动一次 Chrome 或 Edge）' };
  }
  const pages = (list || []).filter((x) => x.type === 'page' && x.url && !/^(devtools:|chrome:|about:)/i.test(x.url));
  const probe = await Promise.all(pages.map((x) => probeTabVisible(x).then((v) => ({ x: x, v: v }))));
  const vis = probe.filter((p) => p.v && p.v.indexOf('visible') === 0);
  let pick = vis.filter((p) => p.v.indexOf('|true') > 0)[0] || vis[0] || null;
  // 兜底：浏览器最小化 / 被别的窗口遮住时 probeTabVisible 拿不到可见性，
  // 这时退而取最后一个 page 标签（/json/list 末尾通常是最近活动的），
  // 总比直接报"没找到"好 —— 点「识别当前页」至少能拿到一个地址。
  if (!pick && pages.length) pick = { x: pages[pages.length - 1], v: 'fallback' };
  if (!pick) return { ok: false, msg: '浏览器里一个标签都没有，先打开一个页面' };
  return { ok: true, tab: { id: pick.x.id, url: pick.x.url, title: pick.x.title || '', active: true, work: isWorkTabUrl(pick.x.url) }, 可见数: vis.length };
}ipcMain.handle('tabs:current', async () => browserCurrentTab());
ipcMain.handle('tabs:close', async (e, id) => {
  const tid = String(id || '');
  if (!tid) return { ok: false, msg: '没给标签 id' };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    const r = await fetch('http://127.0.0.1:' + (await resolveBrowserPort() || BROWSER_PORT) + '/json/close/' + encodeURIComponent(tid), { signal: ac.signal });
    clearTimeout(timer);
    return { ok: r.ok, msg: r.ok ? '' : '关标签失败(HTTP ' + r.status + ')' };
  } catch (e2) { return { ok: false, msg: '关标签失败: ' + String(e2 && e2.message || e2) }; }
});

// 禁漫页面被 Cloudflare 挑战过以后 URL 会挂上一串 __cf_chl_rt_tk=... 的一次性令牌。
// 直接交出去会让同一个专辑变成两条不同的"链接"(去重也失效), 所以收的时候先剥掉这些参数。
function normalizeJmUrl(u) {
  let s = String(u || '').trim().replace(/#.*$/, '');   // 井号片段对下载没用, 直接扔
  s = s.replace(/([?&])__cf_chl[a-z0-9_]*=[^&#]*/gi, '$1');   // 剥 CF 令牌
  s = s.replace(/([?&])utm_[a-z]+=[^&#]*/gi, '$1');           // 顺手剥常见跟踪参数
  s = s.replace(/[?&]+$/, '');                                // 参数剥光了别留孤零零的 ? / &
  s = s.replace(/\?&/g, '?').replace(/&&/g, '&');
  return s;
}
// ── 禁漫标签: 一次收走所有开着的作品页(album/photo), 链接交出去以后再把那些标签关掉 ──
// 用在渲染层「禁漫天堂」页签的「收集开着的禁漫标签」按钮。读写都走 CDP 的 HTTP 端点, 不起子进程。
// 识别规则和 EH 那边一个口径: 只认作品页; 首页/搜索页/标签列表页这种容器页不收也不关。
async function jmTabsCollect(port) {
  // 渲染层有时不传 port（比如「识别当前页」按钮）—— 那就自动探一下谁开着，
  // 以前默认 9333 会让"用 Edge 启动的浏览器"永远报连不上。
  const p = Number(port) > 0 ? Number(port) : (await resolveBrowserPort() || BROWSER_PORT);
  let list = null;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    const r = await fetch('http://127.0.0.1:' + p + '/json/list', { signal: ac.signal });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, msg: '浏览器调试端口没响应(HTTP ' + r.status + ')' };
    list = await r.json();
  } catch (e) {
    return { ok: false, msg: '连不上浏览器调试端口 9333/9334（先用「站点总览」里的按钮启动一次 Chrome 或 Edge）' };
  }
  const pages = (list || []).filter((x) => x.type === 'page' && x.url && !/^(devtools:|chrome:|about:|edge:)/i.test(x.url));
  const hits = pages.filter((x) => isJmWorkTabUrl(x.url));
  const tabs = [];    // 要关的标签(同一个 url 开了两个标签就关两个)
  const items = [];   // 交回渲染层的链接(按 url 去重, 输入框里不需要重复行)
  for (const t of hits) {
    const url = normalizeJmUrl(t.url);
    if (!url) continue;
    tabs.push({ id: t.id, url: url });
    if (!items.some((x) => x.url === url)) items.push({ url: url, title: t.title || '' });
  }
  let closed = 0;
  for (const t of tabs) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 3000);
      const r = await fetch('http://127.0.0.1:' + p + '/json/close/' + encodeURIComponent(t.id), { signal: ac.signal });
      clearTimeout(timer);
      if (r.ok) closed++;
    } catch (e) {}
  }
  return { ok: true, port: p, items: items, tabs: tabs.length, closed: closed };
}
ipcMain.handle('tabs:jm-collect', async (e, opts) => jmTabsCollect(opts && opts.port));

ipcMain.handle('perf:log', (e, msg) => { try { logLine('性能', String(msg || '')); } catch (e2) {} return true; });   // 渲染进程的现场性能采样写进日志
ipcMain.handle('dl:works-stop', () => {
  if (probeChild) { try { probeChild.kill(); } catch (e) {} probeChild = null; }
  return true;
});

ipcMain.handle('dl:cancel', () => {
  if (!dlProc) return false;
  try { dlProc.kill(); } catch (e) {}
  sendDl({ type: 'cancelled', src: 'dl' });
  dlProc = null; dlActive = false;   // 不动 jmRunning: 源站更新可能还在并行跑
  return true;
});
ipcMain.handle('dl:busy', () => !!dlProc);
ipcMain.handle('lib:comicPath', (e, dir) => path.join(LIB, dir));

/* ============ 禁漫一键下载: 在 App 里跑 _scripts\jm\jm-auto.mjs, 日志实时回传 ============ */
let jmProc = null;
// 老方式(浏览器过 CF + 验证码识别 + 收 zip)需要 ocr_server.py; 打包版不含它, 所以由能力查询决定界面给不给这个入口
function jmCaps() {
  let legacy = false;
  try { legacy = fs.existsSync(path.join(LIB, '_scripts', 'jm', 'ocr_server.py')); } catch (e) {}
  return { legacy: legacy, packaged: !!app.isPackaged };
}
ipcMain.handle('jm:caps', () => jmCaps());

/* ---------- 联网更新 ---------- */
const updater = require('./updater.js');
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('update:check', () => updater.check());
ipcMain.handle('update:prompt', () => updater.promptIfUpdate(win, true));   // 手动点「检查更新」: 不受"跳过"影响
ipcMain.handle('update:skip', () => updater.getSkip());
/* ---------- 站点脚本热更新(不重装应用) ---------- */
const hotupdate = require('./hotupdate.js');
ipcMain.handle('hot:status', () => hotupdate.status());
ipcMain.handle('hot:sync', () => hotupdate.sync(LIB, { force: true }));
ipcMain.handle('hot:reload', async () => {
  try {
    if (win && !win.isDestroyed()) win.webContents.reload();
    await new Promise(function (r) { setTimeout(r, 4500); });
    let booted = true;
    try { booted = await win.webContents.executeJavaScript('!!window.mlBooted'); } catch (e) { booted = false; }
    if (!booted) {
      const n = hotupdate.rollbackSrc(LIB);
      logLine('启动', '[热更新] 新界面起不来, 已回滚 ' + n + ' 个文件');
      try { win.webContents.reload(); } catch (e) {}
      return { ok: false, rolledBack: n, msg: '新界面加载失败, 已自动回滚' };
    }
    return { ok: true };
  } catch (e) { return { ok: false, msg: String((e && e.message) || e) }; }
});
ipcMain.handle('hot:setEnabled', (e, v) => hotupdate.setEnabled(v));
ipcMain.handle('update:clearSkip', () => updater.setSkip(''));
ipcMain.handle('update:openPage', () => { try { shell.openExternal(updater.PAGE_RELEASES); return { ok: true }; } catch (e) { return { ok: false, msg: String(e && e.message || e) }; } });
ipcMain.handle('jm:start', (e, urls, browser, imgMode) => {
  if (jmProc) return { ok: false, msg: '已有下载任务在跑' };
  // 这里不做格式过滤: JM1452133 / 纯数字 / 链接 都交给 _scripts\jm\target.mjs 归一化
  const list = (Array.isArray(urls) ? urls.join(' ') : String(urls || '')).split(/[\s,;，；]+/).filter(Boolean);
  if (!list.length) return { ok: false, msg: '没有有效目标' };
  const { spawn } = require('node:child_process');
  let useImg = imgMode !== false && imgMode !== 'zip';
  if (!useImg && !jmCaps().legacy) useImg = true;   // 没有验证码识别组件时强制走直取, 别把用户送进死路
  jmImgMode = useImg;   // 队列沿用最近一次选择
  const useEdge = String(browser || 'chrome') === 'edge';   // 默认 Chrome
  const useChrome = !useEdge;
  const script = path.join(LIB, '_scripts', 'jm', 'jm-auto.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\jm\\jm-auto.mjs' };
  // --img 交给 jm-auto：先试接口直取（不开浏览器），被 Cloudflare 拦才回退浏览器
  const args = [script, list.join(' ')];
  if (useEdge) args.push('--edge');
  if (useImg) args.push('--img');
  jmRunning = true; pendingReload = false;
  // 不再传 JM_NO_BUILD：让子脚本自己按"本次动过的书"做增量重建，快得多
  jmProc = spawn(process.execPath, args, { cwd: LIB, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', JM_PORT: useChrome ? '9333' : '9334' } });
  const send = (t) => { logLine('禁漫', t); if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'log', line: String(t) }); };
  jmProc.stdout.on('data', (d) => send(d));
  jmProc.stderr.on('data', (d) => send(d));
  jmProc.on('error', (err) => {
    if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'log', line: '[启动失败] ' + String(err && err.message || err) + '\n' });
  });
  jmProc.on('exit', (code) => {
    logLine('禁漫', '[结束] 退出码 ' + code);
    jmProc = null;
    jmRunning = false;
    if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'done', code: code });
    // 子脚本成功时已经做过「只重建本次动过的书」的增量重建，这里不再全量扫一遍。
    // 只有异常退出（可能是中途崩了、没走到重建）才兜底全量。
    const needBuild = code !== 0;
    setTimeout(async () => {
      try {
        pendingReload = false;
        watchMuteUntil = Date.now() + 20000;
        if (needBuild) {
          logLine('禁漫', '[兜底重建] 子进程异常退出，全量重建一次');
          const script = path.join(LIB, '_scripts', 'build-library.mjs');
          if (fs.existsSync(script)) {
            const { spawnSync } = require('node:child_process');
            const br = spawnSync(NODE_BIN, [script, '--lib', LIB, '--offline'], { cwd: LIB, env: { ...process.env }, stdio: 'ignore' });
            logLine('禁漫', '[兜底重建] 退出码 ' + (br.status == null ? -1 : br.status));
          }
        } else {
          logLine('禁漫', '[收尾] 增量重建已由下载脚本完成，跳过全量');
        }
        if (win && !win.isDestroyed()) win.webContents.send('library:rebuilt');
      } catch (e2) {
        logLine('禁漫', '[收尾异常] ' + String(e2 && e2.message || e2));
      }
    }, 1500);
  });
  return { ok: true, count: list.length, browser: useChrome ? 'chrome' : 'edge' };
});
/* ============ 下载队列: 排队(并发1) + 失败自动重试 + 持久化(关掉 App 下次继续) ============ */
const QUEUE_MAX_TRIES = 3;
let jmQueue = { items: [], running: false, wasRunning: false };
let jmImgMode = true;   // 队列默认也走图片直取；用户点老方式时置 false
ipcMain.handle('jm:setMode', (e, img) => { jmImgMode = img !== false && img !== 'zip'; return { ok: true, img: jmImgMode }; });
/* 下载偏好（画质档位等）：写 _scripts\sites\download-prefs.json，适配器直接读这个文件 */
function downloadPrefsFile() { return path.join(LIB, '_scripts', 'sites', 'download-prefs.json'); }
/* ===== 设置页里的两个工具（原来靠根目录的 .cmd 才有）===== */
function runNodeAsync(script, args, timeoutMs) {
  return new Promise((resolve) => {
    if (!fs.existsSync(script)) return resolve({ ok: false, code: -1, out: '找不到 ' + path.basename(script) });
    const { spawn } = require('node:child_process');
    const p2 = spawn(NODE_BIN, [script, ...(args || [])], { cwd: LIB, env: { ...process.env } });
    let out = '';
    p2.stdout.on('data', (d) => { out += String(d); });
    p2.stderr.on('data', (d) => { out += String(d); });
    const timer = setTimeout(() => { try { p2.kill(); } catch (x) {} }, timeoutMs || 300000);
    p2.on('exit', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out: out.slice(-4000) }); });
    p2.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, code: -1, out: String(err && err.message || err) }); });
  });
}
// 只清缓存类目录，绝不碰 Cookies / LocalStorage（登录态）
ipcMain.handle('tools:clearProfile', () => runNodeAsync(path.join(LIB, '_scripts', 'jm', 'clear-profile-cache.mjs'), [], 180000));
// 扫 Downloads 里的 <id>.zip 入库；import-zips 要用调试浏览器反查书名，先确保它在
ipcMain.handle('tools:importZips', async () => {
  const dl = path.join(process.env.USERPROFILE || '', 'Downloads');
  const PORT = Number(process.env.JM_PORT || 9333);
  const up = async () => { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version', { signal: AbortSignal.timeout(1200) }); return r.ok; } catch (x) { return false; } };
  if (!(await up())) {
    const { spawn } = require('node:child_process');
    try { spawn(NODE_BIN, [path.join(LIB, '_scripts', 'jm', 'open-chrome.mjs')], { detached: true, stdio: 'ignore', env: { ...process.env, ...proxyEnv(), JM_PORT: String(PORT) } }).unref(); } catch (x) {}
    for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 500)); if (await up()) break; }
  }
  const r = await runNodeAsync(path.join(LIB, '_scripts', 'jm', 'import-zips.mjs'), ['--dir', dl], 900000);
  if (r.ok) { try { const { spawnSync } = require('node:child_process'); spawnSync(NODE_BIN, [path.join(LIB, '_scripts', 'build-library.mjs'), '--lib', LIB, '--offline'], { cwd: LIB, env: { ...process.env }, stdio: 'ignore' }); } catch (x) {} }
  return { ok: r.ok, code: r.code, out: r.out, browser: await up(), dir: dl };
});
ipcMain.handle('prefs:getDownload', () => { try { return JSON.parse(fs.readFileSync(downloadPrefsFile(), 'utf8')); } catch (e2) { return {}; } });
ipcMain.handle('prefs:setDownload', (e2, j) => {
  try {
    fs.mkdirSync(path.dirname(downloadPrefsFile()), { recursive: true });
    const cur = (() => { try { return JSON.parse(fs.readFileSync(downloadPrefsFile(), 'utf8')); } catch (x) { return {}; } })();
    fs.writeFileSync(downloadPrefsFile(), JSON.stringify(Object.assign(cur, j || {}), null, 2), 'utf8');
    return { ok: true };
  } catch (err) { return { ok: false, msg: String(err && err.message || err) }; }
});
let queueBrowser = 'chrome';
function queueFile() { return path.join(LIB, '_scripts', 'jm', 'queue.json'); }
function queueInfo() {
  const n = { wait: 0, run: 0, done: 0, fail: 0 };
  for (const it of jmQueue.items) n[it.status] = (n[it.status] || 0) + 1;
  return { running: jmQueue.running, items: jmQueue.items, counts: n };
}
function loadQueue() {
  const q = readJSON(queueFile(), null);
  jmQueue = { items: [], running: false, wasRunning: false };
  if (q && Array.isArray(q.items)) {
    jmQueue.items = q.items.filter(x => x && x.url).map(x => ({ id: x.id || ('q' + Math.random().toString(36).slice(2, 9)), raw: x.raw || x.url, url: x.url, status: x.status === 'run' ? 'wait' : (x.status || 'wait'), tries: x.tries || 0, note: x.status === 'run' ? '上次被关闭, 待继续' : (x.note || ''), addedAt: x.addedAt || Date.now() }));
    jmQueue.wasRunning = !!q.wasRunning;     // 上次是在跑的时候被关掉的 -> 启动后自动接着跑
  }
}
function saveQueue() {
  jmQueue.wasRunning = jmQueue.running || jmQueue.wasRunning;
  try { fs.mkdirSync(path.dirname(queueFile()), { recursive: true }); fs.writeFileSync(queueFile(), JSON.stringify({ items: jmQueue.items, running: jmQueue.running, wasRunning: jmQueue.wasRunning }, null, 2), 'utf8'); } catch (e) {}
}
function queueEmit() { if (win && !win.isDestroyed()) win.webContents.send('jmq:event', queueInfo()); }
async function normList(texts) {
  const { normTargets } = await import(pathToFileURL(path.join(LIB, '_scripts', 'jm', 'target.mjs')).href);
  return normTargets(Array.isArray(texts) ? texts : String(texts || '').split(/[\s,;，；]+/));
}
function spawnJmOne(url) {
  return new Promise((resolve) => {
    const script = path.join(LIB, '_scripts', 'jm', 'jm-auto.mjs');
    if (!fs.existsSync(script)) return resolve({ code: -1, out: '找不到 _scripts\\jm\\jm-auto.mjs' });
    const { spawn } = require('node:child_process');
    const useEdge = String(queueBrowser) === 'edge';
    const args = [script, url];
    if (useEdge) args.push('--edge');
    if (jmImgMode) args.push('--img');
    jmRunning = true; pendingReload = false;
    jmProc = spawn(process.execPath, args, { cwd: LIB, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', JM_PORT: useEdge ? '9334' : '9333' } });
    let out = '';
    logLine('队列', '[开始] ' + url + (useEdge ? ' (Edge)' : ' (Chrome)'));
    const send = (t) => { out += String(t); logLine('队列', t); if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'log', line: String(t) }); };
    jmProc.stdout.on('data', send);
    jmProc.stderr.on('data', send);
    jmProc.on('error', (err) => send('[启动失败] ' + String((err && err.message) || err) + '\n'));
    jmProc.on('exit', (code) => { logLine('队列', '[结束] ' + url + ' 退出码 ' + code); jmProc = null; jmRunning = false; resolve({ code: code == null ? -1 : code, out }); });
  });
}
async function runQueue() {
  if (jmQueue.running) return;
  jmQueue.running = true; saveQueue(); queueEmit();
  for (;;) {
    if (!jmQueue.running) break;
    const it = jmQueue.items.find(x => x.status === 'wait');
    if (!it) break;
    it.status = 'run'; it.tries = (it.tries || 0) + 1; it.note = '第 ' + it.tries + ' 次尝试';
    saveQueue(); queueEmit();
    const r = await spawnJmOne(it.url);
    if (!jmQueue.running) { it.status = 'wait'; it.note = '已暂停'; break; }
    if (r.code === 0) {
      const skipped = /已下载过|跳过|已在库/.test(r.out);
      it.status = 'done'; it.note = skipped ? '已在库 · 跳过' : '完成';
    } else if ((it.tries || 0) < QUEUE_MAX_TRIES) {
      it.status = 'wait'; it.note = '失败(退出码 ' + r.code + ')，自动重试';
    } else {
      it.status = 'fail'; it.note = '失败 ' + it.tries + ' 次(退出码 ' + r.code + ')';
    }
    saveQueue(); queueEmit();
  }
  jmQueue.running = false; jmQueue.wasRunning = false; saveQueue(); queueEmit();
  if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'done', code: 0 });
  setTimeout(() => { try { reload(); } catch (e) {} }, 3000);
}
/* 作者别名: UI 里"合并作者"写到 _scripts\author-alias.json, 下次重建书库时套用 */
ipcMain.handle('alias:get', () => {
  try { return { ok: true, map: readJSON(path.join(LIB, '_scripts', 'author-alias.json'), {}) }; }
  catch (e) { return { ok: false, msg: String(e && e.message || e), map: {} }; }
});
ipcMain.handle('alias:save', async (e, map) => {
  try {
    const f = path.join(LIB, '_scripts', 'author-alias.json');
    const cur = readJSON(f, {});
    for (const k in (map || {})) { if (String(k).trim()) cur[k] = String(map[k] == null ? '' : map[k]); }
    await writeJSON(f, cur);
    logLine('作者别名', JSON.stringify(map));
    return { ok: true, n: Object.keys(cur).length, file: f };
  } catch (err) { return { ok: false, msg: String(err && err.message || err) }; }
});

ipcMain.handle('jmq:list', () => queueInfo());
ipcMain.handle('jmq:add', async (e, texts) => {
  const urls = await normList(texts);
  if (!urls.length) return Object.assign({ ok: false, msg: '没识别出目标（可填 JM1452133 / 1452133 / 专辑链接 / 单话链接）' }, queueInfo());
  let added = 0;
  for (const u of urls) {
    if (jmQueue.items.some(it => it.url === u && it.status !== 'fail')) continue;
    jmQueue.items.push({ id: 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), raw: u, url: u, status: 'wait', tries: 0, note: '', addedAt: Date.now() });
    added++;
  }
  saveQueue(); queueEmit();
  return Object.assign({ ok: true, added }, queueInfo());
});
ipcMain.handle('jmq:start', (e, browser) => { if (browser) queueBrowser = String(browser); runQueue(); return queueInfo(); });
ipcMain.handle('jmq:pause', () => {
  jmQueue.running = false; jmQueue.wasRunning = false;
  try { if (jmProc) jmProc.kill(); } catch (e) {}
  saveQueue(); queueEmit();
  return queueInfo();
});
ipcMain.handle('jmq:clear', (e, mode) => {
  jmQueue.items = String(mode) === 'all' ? [] : jmQueue.items.filter(it => it.status !== 'done');
  saveQueue(); queueEmit();
  return queueInfo();
});
ipcMain.handle('jmq:remove', (e, id) => { jmQueue.items = jmQueue.items.filter(it => it.id !== id); saveQueue(); queueEmit(); return queueInfo(); });
ipcMain.handle('jmq:retry', (e, id) => {
  const it = jmQueue.items.find(x => x.id === id);
  if (it) { it.status = 'wait'; it.tries = 0; it.note = ''; }
  saveQueue(); queueEmit();
  return queueInfo();
});

/* 打开/前置调试浏览器(停在禁漫首页) */
/* 在"下载用的那个调试浏览器"里打开链接(Chrome:9333 / Edge:9334), 没起来就先启动 */
async function openInDebug(rawUrl, browser) {
  const useEdge = String(browser || 'chrome') === 'edge';
  const port = useEdge ? 9334 : 9333;
  const name = useEdge ? 'Edge' : 'Chrome';
  const target = String(rawUrl || 'https://18comic.vip/').trim();
  const enc = encodeURIComponent(target);
  const isUp = async () => { try { const r0 = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(3000) }); return r0.ok; } catch (e) { return false; } };
  const pageKey = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '');
  const findSameTab = async () => {
    try {
      const r0 = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(3000) });
      if (!r0.ok) return null;
      const list = await r0.json();
      return (list || []).find((t) => t.type === 'page' && pageKey(t.url) === pageKey(target)) || null;
    } catch (e0) { return null; }
  };
  const openTab = async () => {
    // 目标页已经开着(冷启动时启动脚本就是直接开它)就只前置, 不再垒一个重复标签
    const same = await findSameTab();
    if (same && same.id) {
      try { await fetch('http://127.0.0.1:' + port + '/json/activate/' + same.id, { signal: AbortSignal.timeout(3000) }); } catch (e1b) {}
      return true;
    }
    try { const r1 = await fetch('http://127.0.0.1:' + port + '/json/new?' + enc, { method: 'PUT', signal: AbortSignal.timeout(4000) }); if (r1.ok) return true; } catch (e) {}
    try { const r2 = await fetch('http://127.0.0.1:' + port + '/json/new?' + enc, { signal: AbortSignal.timeout(4000) }); if (r2.ok) return true; } catch (e) {}
    return false;
  };
  const host = (() => { try { return new URL(target).host; } catch (e) { return target; } })();
  if (await isUp()) {
    const opened = await openTab();
    return { ok: true, opened: opened, msg: name + ' 已在运行(端口 ' + port + ')，' + (opened ? '已打开 ' + host : '已有窗口, 请在任务栏切过去') };
  }
  const script = path.join(LIB, '_scripts', 'jm', useEdge ? 'open-edge.mjs' : 'open-chrome.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到启动脚本 ' + path.basename(script) };
  const { spawn } = require('node:child_process');
  // 把目标页直接交给启动脚本当首标签: 以前不带 --url, 脚本按默认值先开禁漫首页,
  // 用户点一个 EH/别的站链接会先看到浏览器去加载 18comic, 等它加载完才轮到自己要的那页。
  try {
    const p2 = spawn(process.execPath, [script, '--url', target], {
      cwd: LIB, detached: true, stdio: 'ignore',
      env: { ...process.env, ...proxyEnv(), ELECTRON_RUN_AS_NODE: '1', JM_PORT: String(port) }
    });
    p2.on('error', () => {});
    p2.unref();
  } catch (e) {
    return { ok: false, msg: '启动失败: ' + String((e && e.message) || e) };
  }
  // 不等脚本跑完: 禁漫首页要过 Cloudflare, 脚本里的预处理最长 60 秒, 等它退出会超过 45 秒被误判成失败。
  // 端口一就绪就把目标页交给用户; 脚本在后台自己继续做预处理。
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (await isUp()) {
      for (let i = 0; i < 8; i++) {          // 给首标签一点时间把 URL 落到目标页, 免得又开一个重复标签
        if (await findSameTab()) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      const opened = await openTab();
      return { ok: true, opened: opened, msg: name + ' 已启动，' + (opened ? '已打开 ' + host : '请手动切到 ' + host) };
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  return { ok: false, msg: '启动超时(90 秒), 请手动跑 _scripts\\jm\\open-' + (useEdge ? 'edge' : 'chrome') + '.mjs' };
}

ipcMain.handle('jm:browser', async (e, browser) => {
  const r = await openInDebug('https://18comic.vip/', browser);
  if (r.ok) logLine('浏览器', '打开禁漫首页(端口 ' + (String(browser) === 'edge' ? 9334 : 9333) + ')');
  return r;
});

/* 漫画网站总览: 在同一个调试浏览器里打开某个站; 调试浏览器起不来就退回系统默认浏览器 */
ipcMain.handle('site:open', async (e, url, browser) => {
  let r = await openInDebug(url, browser);
  if (!r.ok) {
    try {
      await shell.openExternal(url);
      r = { ok: true, opened: true, msg: '调试浏览器没起来（' + r.msg + '），已用系统默认浏览器打开 ' + url };
    } catch (e2) {}
  }
  logLine('浏览器', (r.ok ? '打开 ' : '打开失败 ') + url + ' | ' + r.msg);
  return r;
});

/* 检查某本是否有新话(走站点适配器) */
ipcMain.handle('jm:checkUpdate', async (e, dir) => {
  try {
    const lib = readJSON(libJson(), defaultLibrary());
    const ent = (lib.comics || {})[dir];
    const url = ent && ent.source && ent.source.url;
    if (!url) return { ok: false, msg: '这本书没有来源链接（右键「简介与来源」可以补）' };
    const script = path.join(LIB, '_scripts', 'jm', 'check-update.mjs');
    if (!fs.existsSync(script)) return { ok: false, msg: '找不到 check-update.mjs' };
    const book = dir.indexOf('/') >= 0 ? dir.split('/').pop() : dir;
    const { spawn } = require('node:child_process');
    const outTxt = await new Promise((res) => {
      // 必须用真实 Node(24): Electron 自带的 Node 22 不支持 NODE_USE_ENV_PROXY, 走不了代理 → 漫画站会 fetch failed
      const p2 = spawn(NODE_BIN, [script, '--url', url, '--dir', book], { cwd: LIB, env: { ...process.env } });
      let buf = '';
      p2.stdout.on('data', (d) => { buf += d; });
      p2.stderr.on('data', (d) => { buf += d; });
      p2.on('error', () => res(''));
      p2.on('exit', () => res(buf));
      setTimeout(() => { try { p2.kill(); } catch (e2) {} }, 300000);
    });
    const line = String(outTxt).split('\n').filter((l) => l.indexOf('@@RESULT@@') >= 0).pop();
    if (!line) return { ok: false, msg: '检查失败: ' + String(outTxt).trim().slice(-120) };
    const j = JSON.parse(line.replace('@@RESULT@@', '').trim());
    j.url = url;
    return j;
  } catch (err) { return { ok: false, msg: String(err && err.message || err) }; }
});

/* 更新某一本: 漫画站走适配器, 其它(禁漫等)走 jm-auto */
ipcMain.handle('jm:fetchBook', async (e, payload) => {
  const dir = (payload && payload.dir) || payload;   // 兼容老调用只传 dir
  const chapters = (payload && payload.chapters) || '';   // 勾选的话序号 "1,3,5-8"
  if (jmProc) return { ok: false, msg: '已有任务在跑' };
  const lib = readJSON(libJson(), defaultLibrary());
  const ent = (lib.comics || {})[dir];
  const url = ent && ent.source && ent.source.url;
  if (!url) return { ok: false, msg: '这本书没有来源链接' };
  const book = dir.indexOf('/') >= 0 ? dir.split('/').pop() : dir;
  // 除了 18comic, 其它来源都交给适配器(fetch-book.mjs); 不认识的站它会明确说"暂不支持", 不会再拿禁漫流程硬跑
  const isAdapter = !/(^|\.|\/)18comic\.(vip|org|com)|jmcomic/i.test(url);
  const script = isAdapter ? path.join(LIB, '_scripts', 'sites', 'fetch-book.mjs') : path.join(LIB, '_scripts', 'jm', 'jm-auto.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 ' + path.basename(script) };
  const args = isAdapter ? [script, '--url', url, '--dir', book] : [script, url];
  if (isAdapter && chapters) args.push('--chapters', String(chapters));
  const { spawn } = require('node:child_process');
  jmRunning = true; pendingReload = false;
  jmProc = spawn(isAdapter ? NODE_BIN : process.execPath, args, { cwd: LIB, env: isAdapter ? { ...process.env } : { ...process.env, ELECTRON_RUN_AS_NODE: '1', JM_PORT: '9333' } });
  const send2 = (t) => { if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'log', line: String(t) }); };
  if (isAdapter) {
    // 漫画站(fetch-book.mjs): 和通用下载(dl:start)同一套协议解析, 事件打 src:'jm', 复用通用进度条显示
    let buf = '', doneInfo = null, lastProgSent = 0, childRebuilt = false;
    const onLine = (line) => {
      const s = String(line);
      if (s.indexOf('@@START@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@START@@') + 9)); sendDl({ type: 'start', total: j.total, out: j.out, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@CH@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@CH@@') + 6)); sendDl({ type: 'chapter-start', index: j.index - 1, label: j.label, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@CHDONE@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@CHDONE@@') + 10)); sendDl({ type: 'chapter-done', index: j.index - 1, label: j.label, got: j.got, expected: j.expected, bytes: j.bytes, widths: [], failed: j.failed || 0, cbz: false, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@CHERR@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@CHERR@@') + 9)); sendDl({ type: 'chapter-error', index: j.index - 1, label: j.label, message: j.message, src: 'jm' }); } catch (e2) {}
        return;
      }
                if (s.indexOf('@@PROG@@') >= 0) {
            try { logLine('诊断', '批量收到 PROG: ' + s.trim().slice(0, 120)); } catch (e) {}
        const now = Date.now();
        if (now - lastProgSent < 200) return;
        lastProgSent = now;
        try { const j = JSON.parse(s.slice(s.indexOf('@@PROG@@') + 8)); sendDl({ type: 'prog', stage: j.stage, index: j.index, got: j.got, total: j.total, bytes: j.bytes, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@TAGSTART@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@TAGSTART@@') + 12)); sendDl({ type: 'tag-start', total: j.total, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@TAGPROG@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@TAGPROG@@') + 12)); sendDl({ type: 'tag-progress', done: j.done, total: j.total, title: j.title, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@REBUILT@@') >= 0) {
        try { const j = JSON.parse(s.slice(s.indexOf('@@REBUILT@@') + 11)); childRebuilt = true; sendDl({ type: 'rebuilt', ok: !!j.ok, src: 'jm' }); } catch (e2) {}
        return;
      }
      if (s.indexOf('@@DONE@@') >= 0) { try { doneInfo = JSON.parse(s.slice(s.indexOf('@@DONE@@') + 8)); } catch (e2) {} return; }
      if (s.trim()) { send2(s.trim()); sendDl({ type: 'log', line: s.trim(), src: 'jm' }); }
    };
    const onData = (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); onLine(line); }
    };
    jmProc.stdout.on('data', onData);
    jmProc.stderr.on('data', onData);
    jmProc.on('error', (err) => sendDl({ type: 'log', line: '[启动失败] ' + String(err && err.message || err), src: 'jm' }));
    jmProc.on('exit', async (code) => {
      if (buf.trim()) onLine(buf);
      buf = '';
      jmProc = null; jmRunning = false;
      if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'done', code: code });
      // 和通用下载一致: 发 done/error 让进度条收尾; 是否增量重建看子进程有没有发 @@REBUILT@@
      if (code === 0) {
        let incOk = false;
        if (childRebuilt) {
          logLine('更新', '[增量] 子进程已重建完毕');
          incOk = true;
        } else {
          const bookDir = '漫画/' + book;
          try { incOk = await rebuildBook(bookDir); logLine('更新', incOk ? '[增量] 已重建 ' + bookDir : '[增量重建失败] ' + bookDir); }
          catch (e3) { logLine('更新', '[增量重建异常] ' + String(e3 && e3.message || e3)); }
        }
        sendDl({ type: 'done', incremental: !!childRebuilt, summary: { chapters: (doneInfo && doneInfo.chapters) || 0, images: (doneInfo && doneInfo.images) || 0, bytes: (doneInfo && doneInfo.bytes) || 0 }, incremental: incOk, src: 'jm' });
      } else {
        sendDl({ type: 'error', message: '更新脚本退出码 ' + code, src: 'jm' });
      }
      watchMuteUntil = Date.now() + 3000;
      setTimeout(() => { try { reload(); } catch (e2) {} }, 2500);
    });
  } else {
    jmProc.stdout.on('data', (d) => send2(d));
    jmProc.stderr.on('data', (d) => send2(d));
    jmProc.on('exit', (code) => {
      jmProc = null; jmRunning = false;
      if (win && !win.isDestroyed()) win.webContents.send('jm:event', { type: 'done', code: code });
      setTimeout(() => { try { reload(); } catch (e2) {} }, 2500);
    });
  }
  return { ok: true, msg: '已开始更新: ' + book };
});
ipcMain.handle('jm:cancel', () => { if (!jmProc) return false; try { jmProc.kill(); } catch (e) {} return true; });
ipcMain.handle('jm:busy', () => !!jmProc);

/* 每本书的入库时间, 供书架"按时间排序"用。
   首次见到目录时把 birthtime 固化到 library.json；之后目录 mtime 再变化也不会乱序。 */
ipcMain.handle('lib:bookTimes', async () => {
  const out = {};
  const lib = readJSON(libJson(), defaultLibrary());
  if (!lib.comics) lib.comics = {};
  let changed = false;
  const scan = (base, prefix) => {
    try {
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        if (e.name.charAt(0) === '_' || e.name.charAt(0) === '.') continue;
        const rel = prefix + e.name;
        const existing = lib.comics[rel];
        if (existing && Number.isFinite(Number(existing.addedAt))) {
          out[rel] = Number(existing.addedAt);
          continue;
        }
        try {
          const st = fs.statSync(path.join(base, e.name));
          let t = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
          if (!Number.isFinite(t) || t <= 0) continue;
          lib.comics[rel] = Object.assign({}, existing, { addedAt: t });
          out[rel] = t;
          changed = true;
        } catch (x) {}
      }
    } catch (e) {}
  };
  scan(path.join(LIB, '漫画'), '漫画/');
  scan(LIB, '');
  if (changed) await writeJSON(libJson(), lib);
  return { times: out };
});

/* 删除一本书: 磁盘文件夹 + library.json 条目 + 阅读进度 */
ipcMain.handle('lib:delete', async (e, dir) => {
  try {
    if (!dir || typeof dir !== 'string') return { ok: false, msg: '无效的目录参数' };
    const root = path.resolve(LIB);
    const target = path.resolve(root, dir);
    if (target === root || !target.startsWith(root + path.sep)) return { ok: false, msg: '拒绝删除书库以外的路径' };
    if (!fs.existsSync(target)) return { ok: false, msg: '目录不存在（可能已被删除）' };
    const st = fs.statSync(target);
    if (st.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.rmSync(target, { force: true });
    const lib = readJSON(libJson(), defaultLibrary());
    if (lib.comics && lib.comics[dir]) { delete lib.comics[dir]; await writeJSON(libJson(), lib); }
    const prog = readJSON(progJson(), {});
    if (prog[dir]) { delete prog[dir]; await writeJSON(progJson(), prog); }
    // 顺手把这本书从 _manifest.json 里摘掉：这样书架立刻就不显示它，
    // 不用再 spawn build-library.mjs 跑一次重建（那要 30~50 秒，且大头是重写上千个静态 html）。
    // 只是纯 JSON 读写，毫秒级。
    // 这次写 _manifest.json 是我们自己干的（摘掉一本已删的书），不该触发
    // "文件变了就刷新窗口"那条监听 —— 否则删完 500ms 整个窗口 reload，
    // 前端刚补好的卡片位置又被滚动恢复拉回删除前的坐标。
    // 删除本身在渲染层已经即时补位，不需要再刷一次。
    watchMuteUntil = Date.now() + 3000;
    try {
      const mfp = manifestPath();
      if (fs.existsSync(mfp)) {
        const mf = readJSON(mfp, null);
        if (mf && Array.isArray(mf.comics) && mf.comics.length) {
          const d2 = String(dir).replace(/\\/g, '/');
          const before = mf.comics.length;
          mf.comics = mf.comics.filter(function (c) { return String(c && c.dir || '').replace(/\\/g, '/') !== d2; });
          if (mf.comics.length !== before) {
            mf.count = mf.comics.length;
            await writeJSON(mfp, mf);
          }
        }
      }
    } catch (e2) {}
    return { ok: true, msg: '已删除 ' + dir };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err) };
  }
});

/* ---------- 外部目录：拖文件夹进来登记 ----------
   _manifest.json 里的外部书由 build-library.mjs 读 外部目录.json 生成，
   所以这里只负责「识别 + 写 JSON」，写完由前端调 lib:rescan 重建。
   拖进来的文件夹按结构自动判断：
     · 根目录直接有图      -> 这个文件夹就是一本（子文件夹是各话）
     · 否则看下一层        -> 每个"里面有图"的子文件夹各算一本 */
const EXT_JSON = () => path.join(LIB, '外部目录.json');
const EXT_IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
function readExtList() {
  try {
    const raw = fs.readFileSync(EXT_JSON(), 'utf8').replace(/^\uFEFF/, '');   // 记事本存过会带 BOM
    const j = JSON.parse(raw);
    return Array.isArray(j) ? j : [];
  } catch (e) { return []; }
}
function writeExtList(list) {
  fs.writeFileSync(EXT_JSON(), JSON.stringify(list, null, 2), 'utf8');
}
function extHasImages(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((d) => d.isFile() && EXT_IMG_RE.test(d.name));
  } catch (e) { return false; }
}
ipcMain.handle('ext:inspect', async (e, paths) => {
  const out = [];
  const seen = {};
  for (const p of (Array.isArray(paths) ? paths : [])) {
    try {
      const abs = path.resolve(String(p || ''));
      if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) continue;   // 只收文件夹
      if (extHasImages(abs)) {
        if (!seen[abs]) { seen[abs] = 1; out.push({ name: path.basename(abs), path: abs }); }
        continue;
      }
      let subs = [];
      try { subs = fs.readdirSync(abs, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch (e2) {}
      for (const d of subs) {
        const sub = path.join(abs, d.name);
        if (seen[sub] || !extHasImages(sub)) continue;
        seen[sub] = 1;
        out.push({ name: d.name, path: sub });
      }
    } catch (e2) {}
  }
  return { ok: true, items: out };
});
ipcMain.handle('ext:add', async (e, items) => {
  try {
    const list = readExtList().filter((x) => x && x.name && x.path);
    const used = {};
    for (const x of list) used[String(x.name)] = 1;
    let added = 0;
    for (const it of (Array.isArray(items) ? items : [])) {
      const nm0 = String((it && it.name) || '').trim();
      const p0 = String((it && it.path) || '').trim();
      if (!nm0 || !p0) continue;
      if (list.some((x) => String(x.path) === p0)) continue;   // 同一个目录不重复登记
      let nm = nm0, n = 2;
      while (used[nm]) { nm = nm0 + '-' + n; n++; }            // 重名：雏菊 -> 雏菊-2 -> 雏菊-3
      used[nm] = 1;
      list.push({ name: nm, path: p0 });
      added++;
    }
    if (added) writeExtList(list);
    return { ok: true, added: added, total: list.length };
  } catch (err) { return { ok: false, msg: String((err && err.message) || err) }; }
});

/* 删除一本书里的某一话(只删这一话的文件夹, 不碰整本书) */
ipcMain.handle('lib:deleteChapter', async (e, dir, chPath) => {
  try {
    if (!dir || typeof dir !== 'string' || !chPath || typeof chPath !== 'string') return { ok: false, msg: '无效的章节参数' };
    const root = path.resolve(LIB);
    const bookDir = path.resolve(root, dir);
    const target = path.resolve(bookDir, chPath);
    if (bookDir === root || !bookDir.startsWith(root + path.sep)) return { ok: false, msg: '拒绝改书库以外的路径' };
    if (target === bookDir || !target.startsWith(bookDir + path.sep)) return { ok: false, msg: '拒绝删除书目录本身' };
    if (!fs.existsSync(target)) return { ok: false, msg: '没找到这一话的文件夹' };
    fs.rmSync(target, { recursive: true, force: true });
    logLine('书库', '[删除章节] ' + dir + ' \\ ' + chPath);
    rebuildBook(dir);   // 异步增量重建该书, 校正页数/元数据(不阻塞 IPC, 期间静默监听)
    return { ok: true, rebuilt: true, msg: '已删除 ' + chPath };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err) };
  }
});

/* 删除某一张图: 删完把同一文件夹里剩下的图重新编号, 免得阅读器按序号取图错位 */
ipcMain.handle('lib:deleteImage', async (e, dir, rel, opts) => {
  try {
    if (!dir || typeof dir !== 'string' || !rel || typeof rel !== 'string') return { ok: false, msg: '无效参数' };
    const root = path.resolve(LIB);
    const bookDir = path.resolve(root, dir);
    const target = path.resolve(bookDir, rel);
    if (bookDir === root || !bookDir.startsWith(root + path.sep)) return { ok: false, msg: '拒绝改书库以外的路径' };
    if (!target.startsWith(bookDir + path.sep)) return { ok: false, msg: '拒绝删除书目录以外的文件' };
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return { ok: false, msg: '没找到这张图' };
    if (!/\.(webp|jpg|jpeg|png|gif)$/i.test(target)) return { ok: false, msg: '只支持删图片文件' };
    const pad = Math.max(3, path.basename(target, path.extname(target)).length);
    const folder = path.dirname(target);
    fs.rmSync(target, { force: true });
    let renamed = false;
    try {
      const isImg = (f) => /^\d+\.(webp|jpg|jpeg|png|gif)$/i.test(f);
      const imgs = fs.readdirSync(folder).filter(isImg).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      imgs.forEach((f, i) => {                                  // 第一步: 全部改成临时名, 避免互相覆盖
        const want = String(i + 1).padStart(pad, '0') + path.extname(f).toLowerCase();
        if (f === want) return;
        fs.renameSync(path.join(folder, f), path.join(folder, '__tmp_' + want));
      });
      fs.readdirSync(folder).filter((f) => f.indexOf('__tmp_') === 0).forEach((f) => {   // 第二步: 临时名换成正式编号
        fs.renameSync(path.join(folder, f), path.join(folder, f.slice(6)));
        renamed = true;
      });
    } catch (e2) {}
    logLine('书库', '[删除图片] ' + dir + ' \\ ' + rel + (renamed ? '（剩余已重排编号）' : ''));
    // 批量删图时调用方传 { rebuild: false }: 不要每删一张就起一轮重建, 由收尾那次统一重建
    const wantRebuild = !(opts && opts.rebuild === false);
    if (wantRebuild) rebuildBook(dir);   // 删除并重编号后校正页数/阅读进度(异步, 不阻塞 IPC)
    return { ok: true, renamed: renamed, rebuilt: wantRebuild };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err) };
  }
});

/* 重命名一本书: 改磁盘目录 + 迁移 library.json 条目 + 迁移 .progress.json 进度 + 增量重建 */
ipcMain.handle('lib:renameBook', async (e, oldDir, newName) => {
  try {
    if (!oldDir || typeof oldDir !== 'string' || !newName || typeof newName !== 'string') return { ok: false, msg: '参数无效' };
    const root = path.resolve(LIB);
    const from = path.resolve(root, oldDir);
    const cleanName = String(newName).replace(/[\\/:*?"<>|]/g, '_').replace(/[\s.]+$/, '').slice(0, 120);
    if (!cleanName) return { ok: false, msg: '书名无效' };
    const newDir = '漫画/' + cleanName;
    const to = path.resolve(root, newDir);
    if (from === root || !from.startsWith(root + path.sep)) return { ok: false, msg: '拒绝操作书库以外的路径' };
    if (!fs.existsSync(from)) return { ok: false, msg: '原目录不存在（可能已被删除）' };
    if (fs.existsSync(to)) return { ok: false, msg: '目标书名「' + cleanName + '」已存在' };
    fs.renameSync(from, to);
    // library.json: oldDir 条目迁移到 newDir
    const lib = readJSON(libJson(), defaultLibrary());
    if (lib.comics && lib.comics[oldDir]) {
      const ent = lib.comics[oldDir];
      delete lib.comics[oldDir];
      lib.comics[newDir] = ent;
      await writeJSON(libJson(), lib);   // 原子写
    }
    // .progress.json: 旧进度迁移到新 key(收藏/备注在 library.json 里, 随条目一起迁)
    const prog = readJSON(progJson(), {});
    if (prog[oldDir]) { prog[newDir] = prog[oldDir]; delete prog[oldDir]; await writeJSON(progJson(), prog); }
    logLine('书库', '[重命名] ' + oldDir + ' -> ' + newDir);
    rebuildBook(newDir);   // 异步增量重建
    return { ok: true, rebuilt: true, newDir: newDir };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err) };
  }
});

/* 把一本书里各话的图片合并到一个文件夹(调用 _scripts/merge-book.mjs) */
ipcMain.handle('lib:mergeBook', async (e, dir) => {
  if (!dir || typeof dir !== 'string') return { ok: false, msg: '无效的书目录' };
  const script = path.join(LIB, '_scripts', 'merge-book.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\merge-book.mjs' };
  const { execFile } = require('node:child_process');
  watchMuteUntil = Date.now() + 60000;      // 合并过程会动文件, 别让监听把窗口刷掉
  return await new Promise((res) => {
    execFile(process.execPath, [script, '--dir', dir], { cwd: LIB, timeout: 300000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim().split('\n').pop() || '';
      if (err) res({ ok: false, msg: String(stderr || err.message).slice(0, 300) });
      else { logLine('书库', '[合并] ' + dir + ' → ' + out); res({ ok: true, msg: out, images: 0, out: dir + '/全部' }); }
    });
  });
});

/* 整合 / 追加: 把选中的多本(同属 漫画/ 目录下)并成一本书。
   · 新文件夹名 == 选中的某一本的书名 -> 「追加」: 把那几本接到这本书的末尾, 目标书的文件夹不动
   · 否则 -> 「新建」: 移到新文件夹 漫画/<新名>, 书架上 N 本变 1 本
   · 章节按 目标书(若有) -> 其余选中的书(按传入顺序) 排列, 统一编号为 "01 原话名"
   · 元数据/进度: 新建取第一本, 追加取目标书; 其余书的标签/分类合并去重
   · 合集信息写进 library.json 条目: collection:true + colWorks(原书作品清单) + 可选 colOrder(手动顺序)
   · pixiv 章节目录的 id 映射重写到目标根的 .fetch-meta.json, 保留作品原页链接与时间(integrated:true 不再参与排序)
   · 任何一步失败都把已经移动/改名的文件回滚回去 */
const INTEGRATE_IMG_RE = /\.(webp|jpg|jpeg|png|gif|bmp|avif|mp4)$/i;
function integrateSafeName(s, max) {
  return String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/[\s.]+$/, '').trim().slice(0, max || 80);
}
function integrateStripNo(s) { return String(s || '').replace(/^\d{2,4}\s+/, ''); }
function integrateHasImg(dir, depth) {
  if ((depth || 0) > 8) return false;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return false; }
  for (const e of ents) {
    if (e.isFile() && INTEGRATE_IMG_RE.test(e.name)) return true;
    if (e.isDirectory() && e.name !== '.git' && e.name !== '.thumbnails' && e.name !== '__pycache__') {
      if (integrateHasImg(path.join(dir, e.name), (depth || 0) + 1)) return true;
    }
  }
  return false;
}
function integratePruneEmpty(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const sub = path.join(dir, e.name);
    integratePruneEmpty(sub);
    try { if (!fs.readdirSync(sub).length) fs.rmdirSync(sub); } catch (e2) {}
  }
}
function integratePixivIdOf(bk, ch) {
  if (!ch) return 0;
  const mm = String(ch.url || '').match(/pixiv\.net\/artworks\/(\d+)/);
  if (mm) return Number(mm[1]) || 0;
  if (bk && bk.idByFolder) {
    const key = String(ch.path || '').split('/')[0];
    if (key && bk.idByFolder[key]) return bk.idByFolder[key];
  }
  return 0;
}
ipcMain.handle('lib:integrateBooks', async (e, dirs, newName) => {
  const ops = [];             // 已做的移动/改名 { from, to } —— 失败时倒序还原
  const createdDirs = [];     // 本次新建的目录, 回滚时删掉空的
  let target = '';
  let madeTarget = false;
  let libRaw0 = null, progRaw0 = null;
  let targetFetchPath = '', fetchRaw0 = null, fetchHad0 = false;
  try {
    if (!Array.isArray(dirs)) return { ok: false, msg: '参数无效' };
    const rawDirs = dirs.map(function (d) { return String(d || '').replace(/\\/g, '/'); });
    const uniq = Array.from(new Set(rawDirs));
    if (uniq.length < 2 || uniq.length !== rawDirs.length) return { ok: false, msg: '至少选 2 本不同的书' };
    const root = path.resolve(LIB);
    const manRoot = path.resolve(root, '漫画');
    const cleanName = integrateSafeName(newName, 120);
    if (!cleanName) return { ok: false, msg: '新书名无效' };
    const desiredDir = '漫画/' + cleanName;
    const desiredAbs = path.resolve(root, desiredDir);
    if (desiredAbs === manRoot || !desiredAbs.startsWith(manRoot + path.sep)) return { ok: false, msg: '目标路径不在「漫画」目录内' };
    const mfp = manifestPath();
    const mf = readJSON(mfp, null);
    if (!mf || !Array.isArray(mf.comics)) return { ok: false, msg: '读取书库清单失败，请先点「更新书库」' };
    const oldLib = readJSON(libJson(), defaultLibrary());
    const oldEntries = (oldLib && oldLib.comics) || {};
    const byDir = new Map();
    for (const c of mf.comics) byDir.set(String((c && c.dir) || '').replace(/\\/g, '/'), c);

    const books = [];
    for (const d of uniq) {
      if (d.indexOf('漫画/') !== 0) return { ok: false, msg: '只能整合「漫画」目录里的书：' + d };
      const abs = path.resolve(root, d);
      if (!abs.startsWith(manRoot + path.sep)) return { ok: false, msg: '拒绝操作书库目录以外的路径：' + d };
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { ok: false, msg: '找不到文件夹：' + d };
      const m = byDir.get(d);
      if (!m) return { ok: false, msg: '书库清单里没有这本，请先更新书库：' + d };
      if (m.ext) return { ok: false, msg: '外部目录的书不支持整合：' + d };
      const chs = Array.isArray(m.chapters) ? m.chapters : [];
      if (!chs.length) return { ok: false, msg: '这本书没有任何章节：' + d };
      // 原书的 .fetch-meta.json / pixiv 标记: 用来保留作品 id/原页链接/发布时间顺序
      const fmPath = path.join(abs, '.fetch-meta.json');
      const fm = readJSON(fmPath, null);
      const idByFolder = {};
      if (fm && fm.ids) {
        for (const [id, dn] of Object.entries(fm.ids)) {
          const n = Number(id) || 0;
          const key = String(dn).split('/')[0];
          if (n && (!idByFolder[key] || idByFolder[key] < n)) idByFolder[key] = n;
        }
      }
      const isPixiv = (fm && fm.site === 'pixiv') || chs.some(function (ch) { return /pixiv\.net\/artworks\//.test(String((ch && ch.url) || '')); });
      books.push({ dir: d, abs: abs, m: m, chs: chs, bookName: path.basename(abs), fetchMeta: fm, fetchMetaPath: fmPath, idByFolder: idByFolder, pixiv: isPixiv });
    }

    // 输入的书名 == 选中的某一本 -> 追加到它 (目标必须在选中的书里)
    const appendBook = books.find(function (b) { return b.bookName.toLowerCase() === cleanName.toLowerCase(); }) || null;
    const isAppend = !!appendBook;
    const sources = isAppend ? books.filter(function (b) { return b !== appendBook; }) : books;
    if (isAppend && !sources.length) return { ok: false, msg: '除目标书外还要再选至少一本要合并进来的书' };
    target = isAppend ? appendBook.abs : desiredAbs;
    if (!isAppend && fs.existsSync(desiredAbs)) return { ok: false, msg: '目标文件夹已存在：' + desiredDir };
    targetFetchPath = path.join(target, '.fetch-meta.json');
    if (isAppend) {
      try { fetchRaw0 = fs.readFileSync(targetFetchPath, 'utf8'); fetchHad0 = true; } catch (e0) {}
    }
    // 原书的下载时间(普通书在合集主页默认按它倒序排)
    const bookTimeOf = function (bk) {
      const e1 = oldEntries[bk.dir] || {};
      let tv = Number(e1.addedAt || (bk.m && bk.m.addedAt) || 0) || 0;
      if (!tv) { try { tv = Math.round(fs.statSync(bk.abs).birthtimeMs || 0) || 0; } catch (e0) {} }
      return Math.round(tv) || 0;
    };

    // ---- 组装章节清单(目标书原有章节在前, 其余书按传入顺序接在后面) ----
    const items = [];
    function addBookChapters(bk, existing) {
      const multi = bk.chs.length > 1;
      const hasRootCh = bk.chs.some(function (ch) { return !ch.path; });
      for (const ch of bk.chs) {
        let rawLab = multi ? String(ch.label || (ch.path ? String(ch.path).split('/').pop() : '') || bk.bookName) : bk.bookName;
        if (existing) rawLab = integrateStripNo(rawLab) || rawLab;
        items.push({
          book: bk, ch: ch, existing: !!existing,
          kind: ch.path ? (existing ? 'existing-dir' : 'dir') : (existing ? 'existing-root' : 'rootimgs'),
          base: rawLab
        });
      }
      if (!hasRootCh) {
        let rootImgs = [];
        try { rootImgs = fs.readdirSync(bk.abs, { withFileTypes: true }).filter(function (en) { return en.isFile() && INTEGRATE_IMG_RE.test(en.name); }); } catch (e0) {}
        if (rootImgs.length) items.push({ book: bk, ch: null, existing: !!existing, kind: existing ? 'existing-loose' : 'loose', base: bk.bookName + ' 散图' });
      }
    }
    if (isAppend) addBookChapters(appendBook, true);
    for (const bk of sources) addBookChapters(bk, false);
    if (!items.length) return { ok: false, msg: '选中的书里没有可整合的内容' };

    // 重名的话: 用原书名做前缀区分
    // 小数话号(第11.5话)里的点改成全角: build-library 优先按小数话号排序, 会顶掉开头的统一编号
    const baseCnt = {};
    for (const it of items) { const k = (integrateSafeName(it.base, 80) || '').replace(/(\d)\.(\d)/g, '$1．$2').toLowerCase(); baseCnt[k] = (baseCnt[k] || 0) + 1; }
    for (const it of items) {
      let lab = (integrateSafeName(it.base, 80) || it.book.bookName).replace(/(\d)\.(\d)/g, '$1．$2');
      if ((baseCnt[lab.toLowerCase()] || 0) > 1) lab = (integrateSafeName(it.book.bookName + ' · ' + lab, 80) || lab).replace(/(\d)\.(\d)/g, '$1．$2');
      it.label = lab;
    }
    // 全局统一编号: "01 xxx" —— build-library 按开头的序号排章节, 保证正好按这个顺序
    const pad = Math.max(2, String(items.length).length);
    const usedNames = {};
    items.forEach(function (it, i) {
      let nm = String(i + 1).padStart(pad, '0') + ' ' + it.label;
      nm = integrateSafeName(nm, 100);
      const base = nm; let n2 = 2;
      while (usedNames[nm.toLowerCase()]) { nm = integrateSafeName(base + ' (' + (n2++) + ')', 100); }
      usedNames[nm.toLowerCase()] = 1;
      it.folder = nm;
    });
    let extraNo = items.length;
    const usedFolders = {};
    items.forEach(function (it) { usedFolders[it.folder.toLowerCase()] = 1; });
    function extraFolder(label) {
      for (let n = 1; n < 100; n++) {
        extraNo++;
        const nm = integrateSafeName(String(extraNo).padStart(pad, '0') + ' ' + label, 100);
        if (!usedFolders[nm.toLowerCase()] && !fs.existsSync(path.join(target, nm))) { usedFolders[nm.toLowerCase()] = 1; return nm; }
      }
      const nm = 'extra-' + extraNo; usedFolders[nm.toLowerCase()] = 1; return nm;
    }
    function mkdir1(p) { fs.mkdirSync(p); createdDirs.push(p); }

    // ---- 合集作品清单(colWorks)与 pixiv id 映射(finalIds) ----
    const finalIds = {};   // 新章节目录名 -> pixiv 作品 id
    items.forEach(function (it) {
      if (!it.book || !it.book.pixiv) return;
      const id = integratePixivIdOf(it.book, it.ch);
      if (id) finalIds[it.folder] = id;
    });
    const itemsByBook = new Map();
    items.forEach(function (it, idx) {
      if (!itemsByBook.has(it.book)) itemsByBook.set(it.book, []);
      itemsByBook.get(it.book).push({ it: it, idx: idx });
    });
    function workFromItem(it, idx) {
      const ch = it.ch || {};
      const id = integratePixivIdOf(it.book, ch);
      let url = String(ch.url || '');
      if (id && !/pixiv\.net\/artworks\//.test(url)) url = 'https://www.pixiv.net/artworks/' + id;
      return {
        name: String(ch.label || it.base || '').trim() || it.book.bookName,
        start: idx, count: 1,
        url: url,
        thumb: ch.thumb || '',
        time: id || 0
      };
    }
    function appendBookWorks(bk) {
      const arr = itemsByBook.get(bk) || [];
      const added = [];
      if (!arr.length) return added;
      if (bk.pixiv) {
        // pixiv 作品集: 一话(一个作品)一张卡
        arr.forEach(function (rec) { const w = workFromItem(rec.it, rec.idx); works.push(w); added.push(w); });
      } else {
        // 普通书: 整本一张卡
        const first = arr[0].it;
        const w = {
          name: (bk.m && bk.m.name) || bk.bookName,
          start: arr[0].idx, count: arr.length,
          url: '', thumb: (first.ch && first.ch.thumb) || '',
          time: bookTimeOf(bk)
        };
        works.push(w); added.push(w);
      }
      return added;
    }
    const works = [];
    const oldMainEntry = isAppend ? (oldEntries[appendBook.dir] || null) : null;
    let priorWorks = [];
    if (isAppend && oldMainEntry && Array.isArray(oldMainEntry.colWorks) && oldMainEntry.colWorks.length) {
      // 目标已经是整合过的合集: 沿用旧清单(章节序未变), 只追加新并入的原书
      oldMainEntry.colWorks.forEach(function (w) { const cw = Object.assign({}, w); works.push(cw); priorWorks.push(cw); });
      for (const bk of sources) appendBookWorks(bk);
    } else {
      if (isAppend) priorWorks = appendBookWorks(appendBook);
      for (const bk of sources) appendBookWorks(bk);
    }
    const priorKeys = priorWorks.map(function (w) { return String(w.start); });
    // 手排过的合集再追加: 旧手动顺序保留, 新原书卡接在手动列表末尾
    let nextColOrder = null;
    if (isAppend && oldMainEntry && Array.isArray(oldMainEntry.colOrder) && oldMainEntry.colOrder.length) {
      const validKey = {};
      priorKeys.forEach(function (k) { validKey[k] = 1; });
      const arr = [];
      oldMainEntry.colOrder.forEach(function (k) {
        k = String(k);
        if (validKey[k] && arr.indexOf(k) < 0) arr.push(k);
      });
      works.forEach(function (w) {
        const k = String(w.start);
        if (priorKeys.indexOf(k) < 0 && arr.indexOf(k) < 0) arr.push(k);
      });
      nextColOrder = arr;
    }

    // ---- 记录原 JSON, 失败时一并还原 ----
    try { libRaw0 = fs.readFileSync(libJson(), 'utf8'); } catch (e1) {}
    try { progRaw0 = fs.readFileSync(progJson(), 'utf8'); } catch (e1) {}

    // ---- 开始移动 ----
    if (!isAppend) { fs.mkdirSync(target, { recursive: false }); madeTarget = true; }

    // ① 追加时: 目标书原有章节需要改名的先挪到临时名(两阶段, 避免互相覆盖)
    const staged = [];
    if (isAppend) {
      items.forEach(function (it, i) {
        if (!it.existing || it.kind !== 'existing-dir') return;
        const relPath = String(it.ch.path).replace(/\\/g, '/');
        const src = path.resolve(target, relPath);
        if (!src.startsWith(target + path.sep)) throw new Error('章节路径越界：' + relPath);
        if (!fs.existsSync(src)) throw new Error('找不到章节文件夹：' + it.book.dir + '/' + relPath);
        const dst = path.join(target, it.folder);
        if (src === dst) { staged.push({ it: it, cur: src, done: true }); return; }
        const tmp = path.join(target, '__integ_tmp_' + i);
        if (fs.existsSync(tmp)) throw new Error('临时目录已存在：' + tmp);
        fs.renameSync(src, tmp); ops.push({ from: src, to: tmp });
        staged.push({ it: it, cur: tmp, done: false });
      });
    }

    // ② 其余书的章节移进来(目录整体搬; 根目录散图逐张搬进新文件夹)
    for (const it of items) {
      if (it.existing) continue;
      const bk = it.book;
      const dst = path.join(target, it.folder);
      if (it.kind === 'dir') {
        const relPath = String(it.ch.path).replace(/\\/g, '/');
        const src = path.resolve(bk.abs, relPath);
        if (!src.startsWith(bk.abs + path.sep)) throw new Error('章节路径越界：' + relPath);
        if (!fs.existsSync(src)) throw new Error('找不到章节文件夹：' + bk.dir + '/' + relPath);
        fs.renameSync(src, dst);
        ops.push({ from: src, to: dst });
      } else {
        const ents = fs.readdirSync(bk.abs, { withFileTypes: true }).filter(function (en) { return en.isFile() && INTEGRATE_IMG_RE.test(en.name); });
        if (!ents.length) throw new Error('找不到散图：' + bk.dir);
        mkdir1(dst);
        for (const en of ents) {
          const s = path.join(bk.abs, en.name), t = path.join(dst, en.name);
          fs.renameSync(s, t);
          ops.push({ from: s, to: t });
        }
      }
    }

    // ③ 追加时: 已挪到临时名的章节改成正式编号名; 目标书根目录散图收进新文件夹
    if (isAppend) {
      for (const st of staged) {
        if (st.done) continue;
        const dst = path.join(target, st.it.folder);
        if (fs.existsSync(dst)) throw new Error('目标章节文件夹已存在：' + st.it.folder);
        fs.renameSync(st.cur, dst);
        ops.push({ from: st.cur, to: dst });
        st.done = true;
      }
      const rootItems = items.filter(function (it) { return it.existing && (it.kind === 'existing-root' || it.kind === 'existing-loose'); });
      if (rootItems.length) {
        const ents = fs.readdirSync(target, { withFileTypes: true }).filter(function (en) { return en.isFile() && INTEGRATE_IMG_RE.test(en.name); });
        if (!ents.length) throw new Error('找不到散图：' + appendBook.dir);
        for (const it of rootItems) {
          const dst = path.join(target, it.folder);
          mkdir1(dst);
          for (const en of ents) {
            const s = path.join(target, en.name), t = path.join(dst, en.name);
            fs.renameSync(s, t);
            ops.push({ from: s, to: t });
          }
        }
      }
    }

    // ---- 收尾: 要并入的书里未被章节清单覆盖的内容; 目标书目录本身不动 ----
    const metaBase = path.join(target, '_source');
    for (const bk of sources) {
      integratePruneEmpty(bk.abs);
      const rem = fs.readdirSync(bk.abs, { withFileTypes: true });
      for (const en of rem) {
        const s = path.join(bk.abs, en.name);
        if (en.isDirectory() && integrateHasImg(s, 0)) {
          // 有图但清单没收录的目录(少见): 单独编成一话, 不丢图
          const slot = extraFolder(integrateSafeName(bk.bookName + ' 其他', 60));
          const dst = path.join(target, slot);
          fs.renameSync(s, dst); ops.push({ from: s, to: dst });
        } else if (en.isFile() && INTEGRATE_IMG_RE.test(en.name)) {
          const slot = extraFolder(integrateSafeName(bk.bookName + ' 散图', 60));
          const dst = path.join(target, slot);
          mkdir1(dst);
          const t = path.join(dst, en.name);
          fs.renameSync(s, t); ops.push({ from: s, to: t });
        } else {
          // 非图片的附属文件(清单/元数据等): 收进 _source/<原书名>/, 不影响章节识别
          if (!fs.existsSync(metaBase)) { fs.mkdirSync(metaBase); createdDirs.push(metaBase); }
          const dstDir = path.join(metaBase, integrateSafeName(bk.bookName, 60) || 'book');
          if (!fs.existsSync(dstDir)) { fs.mkdirSync(dstDir); createdDirs.push(dstDir); }
          let t = path.join(dstDir, en.name), n2 = 2;
          while (fs.existsSync(t)) {
            const ex = path.extname(en.name), base2 = path.basename(en.name, ex);
            t = path.join(dstDir, base2 + ' (' + (n2++) + ')' + ex);
          }
          fs.renameSync(s, t); ops.push({ from: s, to: t });
        }
      }
      const leftNow = fs.readdirSync(bk.abs);
      if (leftNow.length) throw new Error('原目录还有未迁移的内容：' + bk.dir + '（' + leftNow[0] + '）');
      fs.rmdirSync(bk.abs);
    }

    // ---- 元数据 / 进度 ----
    const lib = readJSON(libJson(), defaultLibrary());
    if (!lib.comics) lib.comics = {};
    const mainDir = isAppend ? appendBook.dir : books[0].dir;   // 元数据/进度从哪本继承
    const outDir = isAppend ? appendBook.dir : desiredDir;      // 最终挂在哪个书目录名下
    const baseEnt = Object.assign({ favorite: false, categories: [], tags: [], note: '' }, lib.comics[mainDir] || {});
    const allTags = [], allCats = [];
    for (const bk of books) {
      const e1 = lib.comics[bk.dir];
      if (!e1) continue;
      (e1.tags || []).forEach(function (t) { if (t && allTags.indexOf(t) < 0) allTags.push(t); });
      (e1.categories || []).forEach(function (t) { if (t && allCats.indexOf(t) < 0) allCats.push(t); });
    }
    baseEnt.tags = Array.from(new Set((baseEnt.tags || []).concat(allTags)));
    baseEnt.categories = Array.from(new Set((baseEnt.categories || []).concat(allCats)));
    baseEnt.collection = true;
    baseEnt.colWorks = works;
    if (nextColOrder && nextColOrder.length) baseEnt.colOrder = nextColOrder;
    else { try { delete baseEnt.colOrder; } catch (e1b) {} }
    for (const bk of sources) delete lib.comics[bk.dir];
    if (!isAppend) delete lib.comics[desiredDir];
    lib.comics[outDir] = baseEnt;
    if (!Array.isArray(lib.categories)) lib.categories = [];
    for (const c of baseEnt.categories) if (lib.categories.indexOf(c) < 0) lib.categories.push(c);
    await writeJSON(libJson(), lib);

    const prog = readJSON(progJson(), {});
    if (isAppend) {
      for (const bk of sources) delete prog[bk.dir];      // 目标书的进度不动
    } else {
      const movedProg = prog[mainDir] || null;
      for (const bk of sources) delete prog[bk.dir];
      delete prog[outDir];
      if (movedProg) prog[outDir] = movedProg;
    }
    await writeJSON(progJson(), prog);

    // ---- 目标根 .fetch-meta.json: 保留 pixiv 作品 id(指向新的章节目录名) ----
    const anyPixivBook = isAppend ? (appendBook.pixiv || sources.some(function (b) { return b.pixiv; })) : books.some(function (b) { return b.pixiv; });
    let outFetchMeta = null;
    if (Object.keys(finalIds).length || anyPixivBook) {
      const srcMeta = (isAppend && appendBook.fetchMeta) ? appendBook.fetchMeta : {};
      outFetchMeta = Object.assign({}, srcMeta);
      delete outFetchMeta.ids;
      outFetchMeta.site = outFetchMeta.site || 'pixiv';
      if (!outFetchMeta.author && baseEnt.author) outFetchMeta.author = baseEnt.author;
      outFetchMeta.integrated = true;
      outFetchMeta.at = Date.now();
      outFetchMeta.ids = {};
      Object.keys(finalIds).forEach(function (folder) { outFetchMeta.ids[String(finalIds[folder])] = folder; });
      if (!outFetchMeta.author) delete outFetchMeta.author;
    } else if (isAppend && appendBook.fetchMeta) {
      // 非 pixiv 目标原本带 .fetch-meta: 清掉旧 ids(章节已改名), 保留作者等字段
      outFetchMeta = Object.assign({}, appendBook.fetchMeta);
      delete outFetchMeta.ids;
      outFetchMeta.integrated = true;
      outFetchMeta.at = Date.now();
    }
    if (outFetchMeta) await writeJSON(targetFetchPath, outFetchMeta);

    logLine('书库', '[整合' + (isAppend ? '·追加' : '') + '] ' + books.map(function (b) { return b.dir; }).join(' + ') + ' -> ' + outDir + '（' + items.length + ' 章 / ' + works.length + ' 个作品）');
    return { ok: true, newDir: outDir, mainDir: outDir, chapters: items.length, works: works.length, mode: isAppend ? 'append' : 'new', appended: sources.length };
  } catch (err) {
    for (let i = ops.length - 1; i >= 0; i--) {
      try {
        const op = ops[i];
        fs.mkdirSync(path.dirname(op.from), { recursive: true });
        if (fs.existsSync(op.to) && !fs.existsSync(op.from)) fs.renameSync(op.to, op.from);
      } catch (e2) {}
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      try { if (fs.existsSync(createdDirs[i])) fs.rmdirSync(createdDirs[i]); } catch (e3) {}
    }
    if (madeTarget) { try { fs.rmSync(target, { recursive: true, force: true }); } catch (e3) {} }
    try {
      if (targetFetchPath) {
        if (fetchHad0) { fs.writeFileSync(targetFetchPath, fetchRaw0, 'utf8'); }
        else if (fs.existsSync(targetFetchPath)) { try { fs.unlinkSync(targetFetchPath); } catch (e6) {} }
      }
    } catch (e6) {}
    try { if (libRaw0 !== null) fs.writeFileSync(libJson(), libRaw0, 'utf8'); } catch (e4) {}
    try { if (progRaw0 !== null) fs.writeFileSync(progJson(), progRaw0, 'utf8'); } catch (e5) {}
    return { ok: false, msg: String((err && err.message) || err) };
  }
});
/* 跨站搜索: 调 _scripts/sites/search.mjs, 它是纯 HTTP, 不需要浏览器 */
ipcMain.handle('site:search', async (e, keyword, sites) => {
  const kw = String(keyword || '').trim();
  if (!kw) return { ok: false, msg: '关键词不能为空' };
  const script = path.join(LIB, '_scripts', 'sites', 'search.mjs');
  if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\sites\\search.mjs' };
  const { spawn } = require('node:child_process');
  const args = [script, '--keyword', kw, '--lib', LIB];
  if (sites && String(sites).trim()) args.push('--sites', String(sites));
  const out = await new Promise((res) => {
    const p2 = spawn(NODE_BIN, args, { cwd: LIB, env: { ...process.env } });
    let buf = '';
    p2.stdout.on('data', (d) => { buf += d; });
    p2.stderr.on('data', (d) => { buf += d; });
    p2.on('error', (err) => res('SPAWN-ERR ' + String(err && err.message || err)));
    p2.on('exit', () => res(buf));
    setTimeout(() => { try { p2.kill(); } catch (e2) {} }, 60000);
  });
  const line = String(out).split('\n').filter((l) => l.indexOf('@@RESULT@@') >= 0).pop();
  if (!line) return { ok: false, msg: '搜索失败: ' + String(out).trim().split('\n').slice(-2).join(' ') };
  try { return JSON.parse(line.replace('@@RESULT@@', '').trim()); } catch (e) { return { ok: false, msg: '搜索结果解析失败' }; }
});

ipcMain.handle('meta:fetch', async (e, url) => {
  // 和「通用链接」下载走同一条适配器链路, 不再只认 xmanhua
  try {
    const j = await probeSite(url);
    if (!j.ok) return j;
    return { ok: true, site: j.site, title: j.title, rawTitle: j.rawTitle, author: j.author, desc: j.desc, cover: j.cover, url: j.url };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err) };
  }
});

/* ============ 下载前预览: 缩略图代理(带 Referer/Cookie) + 磁盘缓存 ============ */
const THUMB_DIR = () => path.join(LIB, '_thumbs', 'preview');
const thumbMem = new Map();        // url -> { data, ext }  内存缓存(有上限, 防爆内存)
const THUMB_MEM_MAX = 300;
const THUMB_INFLIGHT = new Map();  // url -> Promise  同一张图并发只拉一次
function thumbKey(url) { return require('node:crypto').createHash('sha1').update(String(url)).digest('hex').slice(0, 24); }
async function fetchImage(url, referer, cookie, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 20000);
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      signal: ctl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
        'Referer': referer || 'https://nhentai.net/',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        ...(cookie ? { Cookie: cookie } : {}),
      },
    });
    if (!r.ok) return { ok: false, msg: 'HTTP ' + r.status };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 60) return { ok: false, msg: '响应太小(' + buf.length + ')不是图片' };
    return { ok: true, buf: buf, ct: r.headers.get('content-type') || '' };
  } catch (err) {
    return { ok: false, msg: String(err && err.message || err).slice(0, 120) };
  } finally { clearTimeout(timer); }
}
function thumbExt(url, ct) {
  const m = String(url).split('?')[0].match(/\.(jpe?g|png|webp|gif)$/i);
  if (m) return m[1].toLowerCase().replace('jpeg', 'jpg');
  if (/png/i.test(ct)) return 'png';
  if (/gif/i.test(ct)) return 'gif';
  if (/webp/i.test(ct)) return 'webp';
  return 'jpg';
}
// 缩略图 worker: 有些站(i1/t.nhentai.net 之类)要经代理才连得上, 而 NODE_USE_ENV_PROXY 只能在进程启动时生效,
// 所以单独起一个带代理环境的常驻子进程去拉图, 主进程只负责读缓存文件 + 发 data URL。
let thumbChild = null, thumbSeq = 0;
const thumbWait = new Map();
function thumbWorker() {
  if (thumbChild && !thumbChild.killed) return thumbChild;
  const script = path.join(LIB, '_scripts', 'sites', 'thumbs.mjs');
  if (!fs.existsSync(script)) return null;
  const { spawn } = require('node:child_process');
  const c = spawn(NODE_BIN, [script], { cwd: LIB, env: { ...process.env } });
  let buf = '';
  c.stdout.on('data', (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let j = null;
      try { j = JSON.parse(line); } catch (e2) { continue; }
      if (j.ready) continue;
      const w = thumbWait.get(j.id);
      if (w) { thumbWait.delete(j.id); w(j); }
    }
  });
  c.stderr.on('data', (d) => console.log('[thumb-worker] ' + String(d).slice(0, 200)));
  c.on('exit', (code) => {
    thumbChild = null;
    for (const w of thumbWait.values()) w({ ok: false, msg: '缩略图 worker 退出(' + code + ')', noWorker: true });
    thumbWait.clear();
  });
  thumbChild = c;
  return c;
}
function thumbViaWorker(url, referer) {
  return new Promise((res) => {
    const c = thumbWorker();
    if (!c) return res({ ok: false, msg: '找不到 _scripts\sites\thumbs.mjs', noWorker: true });
    const id = ++thumbSeq;
    const timer = setTimeout(() => { thumbWait.delete(id); res({ ok: false, msg: '缩略图请求超时', noWorker: true }); }, 45000);
    thumbWait.set(id, (j) => { clearTimeout(timer); res(j); });
    try { c.stdin.write(JSON.stringify({ id: id, url: url, referer: referer || '' }) + '\n'); }
    catch (e2) { clearTimeout(timer); thumbWait.delete(id); res({ ok: false, msg: String(e2 && e2.message || e2), noWorker: true }); }
  });
}
// 前端不需要读本地文件: 直接把图当 data URL 给渲染层(file:// 也能显示, 不受防盗链限制)
// EH 的画廊页把 5 张缩略图横拼成一张 sprite: 按 sx/sy 裁出这一格再发
// 注意: Electron 的 nativeImage 解不了 WebP(sprite 就是 webp), 所以用 sharp(DSH 自带依赖, 零新增)
const { createRequire } = require('node:module');
const appRequire = createRequire(__filename);
let sharpMod = null, sharpTried = false;
function loadSharp() {
  if (sharpTried) return sharpMod;
  sharpTried = true;
  try { sharpMod = appRequire('sharp'); } catch (e) { logLine('下载', '[缩略图] sharp 加载失败: ' + String(e && e.message || e)); sharpMod = null; }
  return sharpMod;
}
// ---- 缩略图提速: sprite 只下一次、只解一次 ----
// ① 整张 sprite 的字节缓存(内存 LRU + 磁盘), 避免 20 页各下一遍 270KB;
// ② 正在看的那张 sprite 额外缓存"解码后的像素", 之后每页只做内存切片(~5ms), 不再重复解码(~30ms);
// ③ 输出用 WebP: 单张 117KB -> 12KB, 过 IPC 的 base64 也从 155KB 降到 16KB。
const SPRITE_MEM_MAX = 12;
const spriteMem = new Map();
let spriteRaw = null;   // { url, data, w, h, ch } 单条, 只服务当前正在看的那张
function spriteRemember(url, buf) {
  spriteMem.set(url, buf);
  while (spriteMem.size > SPRITE_MEM_MAX) spriteMem.delete(spriteMem.keys().next().value);
}
async function getSpriteBuf(url, referer) {
  const m = spriteMem.get(url);
  if (m) { spriteMem.delete(url); spriteMem.set(url, m); return { ok: true, buf: m, from: "mem" }; }
  const dir = THUMB_DIR();
  const key = thumbKey(url);
  try {
    const hit = fs.readdirSync(dir).filter((x) => x.indexOf(key) === 0);
    if (hit.length) {
      const buf = fs.readFileSync(path.join(dir, hit[0]));
      if (buf && buf.length > 60) { noteTouched(path.join(dir, hit[0])); spriteRemember(url, buf); return { ok: true, buf: buf, from: "disk" }; }
    }
  } catch (e) {}
  // 先交给带代理的 worker(这台机器上直连这些图床连不出去, 直连会白等十几秒), 直连只当兜底
  const w = await thumbViaWorker(url, referer);
  if (w.ok) {
    try {
      const b2 = fs.readFileSync(path.join(dir, w.key + "." + w.ext));
      if (b2 && b2.length > 60) { spriteRemember(url, b2); return { ok: true, buf: b2, from: "worker" }; }
    } catch (e2) {}
  }
  if (!w.noWorker) return { ok: false, msg: w.msg || "取图失败" };   // worker 已明确回答(404/网络错), 别再直连白等
  const r = await fetchImage(url, referer, "", 6000);
  if (!r.ok) return { ok: false, msg: r.msg };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dst = path.join(dir, key + "." + thumbExt(url, r.ct));
    fs.writeFileSync(dst + ".part", r.buf);
    fs.renameSync(dst + ".part", dst);
  } catch (e) {}
  spriteRemember(url, r.buf);
  return { ok: true, buf: r.buf, from: "net" };
}
async function cropSprite(url, referer, sx, sy, tw, th) {
  const sharp = loadSharp();
  if (!sharp) return { ok: false, msg: "没有可用的图片库(sharp)" };
  const got = await getSpriteBuf(url, referer);
  if (!got.ok) return { ok: false, msg: got.msg };
  const buf = got.buf;
  try {
    const meta = await sharp(buf).metadata();
    const W = meta.width || 0, H = meta.height || 0;
    const left = Math.max(0, Math.abs(sx || 0)), top = Math.max(0, Math.abs(sy || 0));
    const w = Math.min(tw || 200, W - left), h = Math.min(th || 300, H - top);
    if (W <= 0 || H <= 0) return { ok: false, msg: "sprite 不是有效图片(webp 解不开?)" };
    if (w <= 0 || h <= 0) return { ok: false, msg: "裁切范围超出 sprite (" + W + "x" + H + " @" + left + "," + top + ")" };
    let out = null;
    // 走"解码一次 + 内存切片"的快路
    if (!spriteRaw || spriteRaw.url !== url) {
      const raw = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      spriteRaw = { url: url, data: raw.data, w: raw.info.width, h: raw.info.height, ch: raw.info.channels };
    }
    if (spriteRaw && spriteRaw.url === url && left + w <= spriteRaw.w && top + h <= spriteRaw.h) {
      const R = spriteRaw, ch = R.ch;
      const cut = Buffer.alloc(w * h * ch);
      for (let y = 0; y < h; y++) {
        const sOff = ((top + y) * R.w + left) * ch;
        R.data.copy(cut, y * w * ch, sOff, sOff + w * ch);
      }
      out = await sharp(cut, { raw: { width: w, height: h, channels: ch } }).webp({ quality: 78, effort: 0 }).toBuffer();
    } else {
      out = await sharp(buf).extract({ left: left, top: top, width: w, height: h }).webp({ quality: 78, effort: 0 }).toBuffer();
    }
    if (!out || out.length < 50) return { ok: false, msg: "裁切结果异常" };
    const data = "data:image/webp;base64," + out.toString("base64");
    thumbMem.set(url + "#" + left + "," + top + "#" + w + "x" + h, { data: data, ext: "webp" });
    if (thumbMem.size > THUMB_MEM_MAX) thumbMem.delete(thumbMem.keys().next().value);
    return { ok: true, data: data, ext: "webp", bytes: out.length, from: got.from };
  } catch (e) {
    return { ok: false, msg: "裁图失败: " + String(e && e.message || e).slice(0, 100) };
  }
}

/* ============ 预览缩略图的清理(用户要求: 下载完 / 没选上的, 缓存要清掉) ============ */
// 三级:
//  ① 预览会话结束(关弹窗/取消/开始下载) → 删掉本次会话用到的那些图
//  ② 启动时兜底: 删 2 天前的 + 总量超过 150MB 时从最旧的删起(防崩溃/断电留下的残留)
//  ③ 书架的封面缩略图(_thumbs 根)不动 —— 那是长期资产, 只有 _thumbs/preview 是临时预览
const previewTouched = new Set();
const previewPages = new Set();      // 页缩略图/sprite: 只服务"挑页", 预览结束就删
const previewCovers = new Set();     // 作品封面: 留着(以后浏览/核对还要用)
const fileOwner = new Map();         // 文件 → 属于哪个作品(用于"已下载的保留")
const keptWorks = new Set();         // 本轮已选择下载的作品
let curKind = 'page', curOwner = '';  // dl:thumb 每次请求前设置
function noteTouched(p) {
  try {
    if (!p) return;
    if (curKind === 'cover') previewCovers.add(p); else previewPages.add(p);
    if (curOwner) fileOwner.set(p, String(curOwner));
  } catch (e) {}
}
function clearPreviewCache(reason) {
  // 规则(用户定的): 封面留着; 页缩略图只服务"挑页" → 预览结束就删,
  // 但"已经选去下载/进库"的那些作品留着(以后还要看它的缩略图)。
  let n = 0, bytes = 0, kept = 0;
  for (const p of previewPages) {
    const owner = fileOwner.get(p) || "";
    if (owner && keptWorks.has(owner)) { kept++; continue; }
    try { const st = fs.statSync(p); bytes += st.size; fs.rmSync(p, { force: true }); n++; } catch (e) {}
  }
  previewPages.clear();
  previewCovers.clear();
  fileOwner.clear();
  keptWorks.clear();
  if (n) logLine("下载", "[缓存] " + (reason || "预览结束") + ": 清掉预览用页缩略图 " + n + " 个 / " + (Math.round(bytes / 1048576 * 10) / 10) + " MB" + (kept ? ("（保留已选作品 " + kept + " 个）") : ""));
  return { ok: true, deleted: n, bytes: bytes, kept: kept };
}
function sweepPreviewCache() {
  const dir = THUMB_DIR();
  const MAX_BYTES = 150 * 1048576, MAX_AGE = 2 * 86400000;
  let all = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try { const s = fs.statSync(p); if (s.isFile()) all.push({ p: p, m: s.mtimeMs, s: s.size }); } catch (e) {}
    }
  } catch (e) { return; }
  const now = Date.now();
  const del = all.filter((x) => (now - x.m) > MAX_AGE);
  const rest = all.filter((x) => (now - x.m) <= MAX_AGE).sort((a, b) => a.m - b.m);
  let total = rest.reduce((s, x) => s + x.s, 0);
  while (total > MAX_BYTES && rest.length) { const x = rest.shift(); del.push(x); total -= x.s; }
  let n = 0, bytes = 0;
  for (const x of del) { try { bytes += x.s; fs.rmSync(x.p, { force: true }); n++; } catch (e) {} }
  if (n) logLine('下载', '[缓存] 启动清理预览缩略图 ' + n + ' 个 / ' + (Math.round(bytes / 1048576 * 10) / 10) + ' MB (剩余 ' + rest.length + ' 个)');
  return { ok: true, deleted: n, bytes: bytes, left: rest.length };
}

ipcMain.handle('dl:thumb', async (e, req) => {
  const o = (typeof req === 'string') ? { url: req } : (req || {});
  const url = String(o.url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, msg: '不是 http(s) 地址' };
  // 防盗链站(ehgt.org / i.pximg.net …)只认同源 Referer: 优先用页面 URL 的同源, 没有就按图床域名推
  if (o.pageUrl) { try { o.referer = new URL(String(o.pageUrl)).origin + '/'; } catch (e0) {} }
  if (!o.referer) {
    const host = (() => { try { return new URL(url).host; } catch (e0) { return ''; } })();
    if (/(^|\.)ehgt\.org$|\.e-hentai\.org$|\.exhentai\.org$/.test(host)) o.referer = 'https://e-hentai.org/';
    else if (/(^|\.)pximg\.net$/.test(host)) o.referer = 'https://www.pixiv.net/';
    else if (/(^|\.)nhentai\.net$/.test(host)) o.referer = 'https://nhentai.net/';
    else if (/xhscdn\.com$|xiaohongshu\.com$/.test(host)) o.referer = 'https://www.xiaohongshu.com/';
  }
  // 缓存键必须带裁切参数: 否则整张 sprite 的缓存会把裁切分支短路(踩过一次)
  const cropKey = (typeof o.cl === 'number') ? ('#' + o.cl + ',' + (o.ct || 0) + '#' + (o.cw || 0) + 'x' + (o.ch || 0)) : '';
  curKind = o.kind || 'page'; curOwner = o.w || '';   // 这一张是封面还是页图 / 属于哪个作品
  // 不管这次是从内存/磁盘/worker 哪一层拿到的, 都把对应的磁盘文件登记成"本次预览用到的"
  // (否则热进程里全命中内存缓存, 关弹窗时就无文件可清)
  try {
    const k0 = thumbKey(url);
    const dir0 = THUMB_DIR();
    const hit0 = fs.readdirSync(dir0).filter((x) => x.indexOf(k0) === 0);
    if (hit0.length) noteTouched(path.join(dir0, hit0[0]));
  } catch (e0) {}
  const memKey = url + cropKey;
  const mem = thumbMem.get(memKey);
  if (mem) { thumbMem.delete(memKey); thumbMem.set(memKey, mem); return { ok: true, data: mem.data, ext: mem.ext, cached: true }; }
  // sprite: EH 把整条缩略图横拼成一张大图, 必须按裁切矩形真裁出一格再发(前端拿整张会串页)
  if (typeof o.cl === "number") {
    const ck = "#" + o.cl + "," + (o.ct || 0) + "#" + (o.cw || 285) + "x" + (o.ch || 300);
    const cm = thumbMem.get(url + ck);
    if (cm) { thumbMem.delete(url + ck); thumbMem.set(url + ck, cm); return { ok: true, data: cm.data, ext: cm.ext, cached: true }; }
    const cr = await cropSprite(url, o.referer, o.cl, o.ct || 0, o.cw || 285, o.ch || 300);
    if (cr.ok) return cr;
    return { ok: false, msg: "裁图失败: " + (cr.msg || "未知") };
  }

  const prev = THUMB_INFLIGHT.get(url);
  if (prev) return await prev;
  const job = (async () => {
    const key = thumbKey(url);
    const dir = THUMB_DIR();
    let ext = '';
    let buf = null;
    try {
      const hit = fs.readdirSync(dir).filter((f) => f.indexOf(key) === 0);
      if (hit.length) { ext = hit[0].split('.').pop() || 'jpg'; buf = fs.readFileSync(path.join(dir, hit[0])); noteTouched(path.join(dir, hit[0])); }
    } catch (e2) {}
    if (!buf) {
      // 先走带代理的 worker(直连这些图床连不出去, 会白等十几秒), 失败再直连兜底
      const w = await thumbViaWorker(url, o.referer);
      if (w.ok) {
        try { buf = fs.readFileSync(path.join(dir, w.key + '.' + w.ext)); ext = w.ext; noteTouched(path.join(dir, w.key + '.' + w.ext)); } catch (e2) { return { ok: false, msg: 'worker 拉到了但读不到缓存文件' }; }
      } else {
        if (!w.noWorker) return { ok: false, msg: w.msg || "取图失败" };
        const r = await fetchImage(url, o.referer, o.cookie, 6000);
        if (!r.ok) return { ok: false, msg: r.msg };
        buf = r.buf;
        ext = thumbExt(url, r.ct);
        try {
          fs.mkdirSync(dir, { recursive: true });
          const dst = path.join(dir, key + '.' + ext);
          fs.writeFileSync(dst + '.part', buf);
          fs.renameSync(dst + '.part', dst);
        } catch (e3) { console.log('[thumb] 缓存写入失败(不影响显示): ' + String(e3 && e3.message || e3)); }
      }
    }
    const mime = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const data = 'data:' + mime + ';base64,' + buf.toString('base64');
    thumbMem.set(url, { data: data, ext: ext });
    if (thumbMem.size > THUMB_MEM_MAX) thumbMem.delete(thumbMem.keys().next().value);
    return { ok: true, data: data, ext: ext, bytes: buf.length };
  })();
  THUMB_INFLIGHT.set(url, job);
  try { return await job; } finally { THUMB_INFLIGHT.delete(url); }
});

ipcMain.handle('shell:openExternal', (e, url) => {
  const u = String(url || '');
  if (/^https?:\/\//i.test(u)) { shell.openExternal(u); return true; }
  return false;
});

/* 用「带调试端口的浏览器」打开链接（简介/来源里的下载链接走这条）。
   不走"检测到没有就回退系统浏览器"那套——调试浏览器没开就直接用它起一个，
   保证点开的永远是同一个有登录态、能被后续 CDP 复用的窗口。 */
async function openInDebugBrowser(u) {
  const ports = BROWSER_PORTS;
  for (const p of ports) {
    try {
      const r = await fetch('http://127.0.0.1:' + p + '/json/version', { signal: AbortSignal.timeout(1200) });
      if (!r.ok) continue;
      // 已经在跑：开个新标签。老版 Chrome 的 /json/new 只认 GET，两种都试。
      for (const opt of [{ method: 'PUT' }, {}]) {
        try {
          const nr = await fetch('http://127.0.0.1:' + p + '/json/new?' + encodeURIComponent(u), { ...opt, signal: AbortSignal.timeout(3000) });
          if (nr.ok) return { ok: true, debug: true, port: p, reused: true };
        } catch (e2) {}
      }
    } catch (e2) {}
  }
  // 没在跑：用 open-chrome.mjs 起一个（--url 让它直接打开这个地址）
  try {
    const script = path.join(LIB, '_scripts', 'jm', 'open-chrome.mjs');
    if (!fs.existsSync(script)) return { ok: false, msg: '找不到 _scripts\\jm\\open-chrome.mjs' };
    const { spawn } = require('node:child_process');
    // 显式把代理环境带过去: 启动脚本靠 MANGA_PROXY 决定给浏览器加不加 --proxy-server
    spawn(NODE_BIN, [script, '--url', u], { cwd: LIB, detached: true, stdio: 'ignore', env: { ...process.env, ...proxyEnv() } }).unref();
    return { ok: true, debug: true, reused: false };
  } catch (e3) {
    return { ok: false, msg: String(e3 && e3.message || e3) };
  }
}
// 清站点抓取缓存(重新获取用): 整份删掉图片/整本缓存, 页面缓存只去掉这个 url 的键
ipcMain.handle('site:clear-cache', async (e, url) => {
  const sites = path.join(LIB, '_scripts', 'sites');
  let removed = 0;
  try {
    for (const f of ['cache-xhs-imgs.json', 'cache-xhs-all.json']) {
      const p = path.join(sites, f);
      if (fs.existsSync(p)) { fs.unlinkSync(p); removed++; }
    }
  } catch (e1) {}
  try {
    const u = String(url || '');
    for (const f of ['cache-xhs-pages.json', 'cache-pixiv.json', 'cache-x.json', 'cache-douyin.json']) {
      const p = path.join(sites, f);
      if (!fs.existsSync(p)) continue;
      let all = {};
      try { all = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e2) { continue; }
      let hit = false;
      for (const k of Object.keys(all)) {
        if (u && (k === u || k.indexOf(u) === 0 || u.indexOf(k) === 0)) { delete all[k]; hit = true; }
      }
      if (hit) { fs.writeFileSync(p, JSON.stringify(all), 'utf8'); removed++; }
    }
  } catch (e3) {}
  return { ok: true, removed: removed };
});

ipcMain.handle('browser:openUrl', async (e, url) => {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return { ok: false, msg: '不是 http(s) 链接' };
  return await openInDebugBrowser(u);
});

ipcMain.handle('shell:open', (e, p) => shell.openPath(p));
ipcMain.handle('shell:reveal', (e, p) => { shell.showItemInFolder(p); return true; });
ipcMain.handle('app:versions', () => ({ electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome }));

/* ============ 局域网 Web 服务器(手机看) ============ */
const webServer = require('./web-server.js');
ipcMain.handle('web:start', async (e, payload) => {
  try {
    const opts = typeof payload === 'string' ? { password: payload } : (payload || {});
    const cfg = readCfg();
    if (typeof opts.password === 'string') cfg.webPassword = opts.password;
    if (opts.port !== undefined && opts.port !== null && opts.port !== '') {
      const port = Number.parseInt(opts.port, 10);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return { ok: false, msg: '端口需为 1024 到 65535 之间的整数' };
      }
      cfg.webPort = port;
    }
    writeCfg(cfg);
    webServer.stopServer();
    const info = await webServer.startServer(LIB, { port: cfg.webPort });
    return { ok: true, ip: webServer.getIP(), port: info.port };
  } catch (err) { return { ok: false, msg: String(err.message || err) }; }
});
ipcMain.handle('web:stop', () => { webServer.stopServer(); return { ok: true }; });
ipcMain.handle('web:status', () => {
  const cfg = readCfg();
  return {
    running: webServer.isRunning(),
    ip: webServer.getIP(),
    port: webServer.getPort(),
    password: cfg.webPassword || ''
  };
});