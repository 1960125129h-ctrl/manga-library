#!/usr/bin/env node
// collect-author.mjs —— 把某个 pixiv 作者散落在书架上的书收编进「<作者> 作品集」，并按作品发布时间倒序重排。
//
// 用法:
//   node _scripts/collect-author.mjs --author "mih"
//   node _scripts/collect-author.mjs --reorder "mih 作品集"
// 说明:
//   · 散书 = library.json 里 author 相同、目录还在、且不是「... 作品集」的书
//   · 排序键 = pixiv 作品 id(越大越新)；目录里没有 id 的先用 .fetch-meta.json，再用站点缓存反查
//   · 重命名分两步(先 __stage_ 再最终名)，避免 01 撞 01 半途失败
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.resolve(HERE, '..');
const BASE = path.join(LIB, '漫画');
const IMG = /\.(webp|jpg|jpeg|png|gif)$/i;

const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? String(argv[i + 1] || '') : ''; };
const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/[\s.]+$/, '').slice(0, 80) || '未命名';
const bareOf = (n) => String(n || '').replace(/^\d+\s*/, '');

function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dflt; } }
const libFile = path.join(LIB, 'library.json');

const cache = readJson(path.join(LIB, '_scripts', 'sites', 'cache-pixiv.json'), {});
const titleId = new Map();
for (const [id, v] of Object.entries(cache)) {
  const t = typeof v === 'string' ? v : (v && v.t) || '';
  if (!t) continue;
  const n = Number(id) || 0;
  if (!titleId.has(t) || titleId.get(t) < n) titleId.set(t, n);
}
const idFromUrl = (u) => { const m = String(u).match(/artworks\/(\d+)/); return m ? Number(m[1]) : 0; };

function dirHasImages(p) {
  try { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) { if (dirHasImages(q)) return true; } else if (IMG.test(e.name)) return true; } } catch (x) {}
  return false;
}

const mode = arg('author') ? 'author' : (arg('reorder') ? 'reorder' : '');
if (!mode) { console.log(JSON.stringify({ ok: false, msg: '用法: --author <名字> 或 --reorder "<作品集名>"' })); process.exit(1); }

let author = arg('author');
let colName = arg('reorder') || (safe(author) + ' 作品集');
if (mode === 'reorder' && !author) author = colName.replace(/\s*作品集$/, '');
colName = safe(colName);
const colDir = path.join(BASE, colName);

const lib = readJson(libFile, { comics: {} });
const comics = lib.comics || {};
const items = [];
const dropKeys = [];

// 现有作品集里的目录
if (fs.existsSync(colDir)) {
  let meta = readJson(path.join(colDir, '.fetch-meta.json'), {}).ids || {};
  const metaByTitle = {};
  for (const [id, t] of Object.entries(meta)) metaByTitle[bareOf(String(t))] = Number(id) || 0;
  for (const e of fs.readdirSync(colDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const bare = bareOf(e.name);
    items.push({ from: path.join(colDir, e.name), name: e.name, id: metaByTitle[bare] || titleId.get(bare) || 0 });
  }
}

// 散书
for (const [k, v] of Object.entries(comics)) {
  if (!k.startsWith('漫画/')) continue;
  const name = k.slice(3);
  if (/作品集$/.test(name)) continue;
  if (String((v && v.author) || '').trim() !== author) continue;
  const full = path.join(BASE, name);
  if (!fs.existsSync(full) || !dirHasImages(full)) continue;
  items.push({ from: full, name, id: idFromUrl(String((v && v.source && v.source.url) || '')) });
  dropKeys.push(k);
}

// 一个作者只有一本书、而且还没有作品集 → 不建集，保持原样
if (mode === 'author' && items.length < 2 && !fs.existsSync(colDir)) {
  console.log(JSON.stringify({ ok: true, skipped: true, reason: '该作者目前只有一本书，先保持独立', author }));
  process.exit(0);
}

fs.mkdirSync(colDir, { recursive: true });
// 排序不落在目录名上: 目录名只当存放位置(纯标题, 重名加 _作品id),
// 真正的顺序由 build-library 按 .fetch-meta.json 里的作品 id 决定。
const used = new Set();
for (const d of fs.readdirSync(colDir, { withFileTypes: true })) if (d.isDirectory()) used.add(d.name);
let done = 0;
items.forEach((it, i) => {
  let fin = safe(bareOf(it.name)) || ('作品' + (it.id || (i + 1)));
  if (used.has(fin)) fin = fin + (it.id ? '_' + it.id : '_' + (i + 1));
  while (used.has(fin)) fin = fin + '_x';
  used.add(fin);
  try { fs.renameSync(it.from, path.join(colDir, fin)); done++; } catch (e) {}
});

// 作者主页: 用作品 id 反查 uid(众数)。这样以后新下载的集自动带上作者页,
// 不会退化成 pixiv 主页, 也不用手工补。
async function resolveAuthorUid() {
  let ids = [];
  try { ids = Object.keys(JSON.parse(fs.readFileSync(path.join(colDir, '.fetch-meta.json'), 'utf8')).ids || {}); } catch (e) { return ''; }
  ids.sort((a, b) => Number(b) - Number(a));
  const pick = ids.slice(0, 6);
  if (!pick.length) return '';
  let ajax = null;
  try { ajax = (await import('file:///' + path.join(HERE, 'sites', 'pixiv.mjs').replace(/\\/g, '/').replace(/^\//, ''))).ajax; } catch (e) { return ''; }
  const votes = {};
  for (const id of pick) {
    try { const b = await ajax('/ajax/illust/' + id, 2); if (b && b.userId) votes[String(b.userId)] = (votes[String(b.userId)] || 0) + 1; } catch (e) {}
  }
  const ranked = Object.entries(votes).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return '';
  if (ranked[0][1] / pick.length < 0.5) return '';
  return ranked[0][0];
}

// library: 删掉被收编的散书条目, 补作品集条目
for (const k of dropKeys) delete comics[k];
const key = '漫画/' + colName;
const prev = comics[key] || {};
const uid = await resolveAuthorUid();
comics[key] = Object.assign({ favorite: false, categories: [], tags: [], note: '', author: '', desc: '' }, prev, {
  author: prev.author || author,
  desc: prev.desc || ('来源：pixiv 用户 ' + author + '\n按作品分话：一个作品一话，话名即作品标题，序号按作品发布时间倒序（01 = 最新）。'),
  // 不要再写 pixiv 主页当默认值 —— 那会让「简介与来源」指向站点首页而不是作者主页。
  // 查不到作者就留空, 由 fill-collection-ids / fix-pixiv-source 之后补。
  source: (prev.source && /\/users\/\d+/.test(prev.source.url || '')) ? prev.source
    : { site: 'pixiv', url: uid ? ('https://www.pixiv.net/users/' + uid + '/artworks') : '' },
});
fs.writeFileSync(libFile, JSON.stringify(lib, null, 2), 'utf8');

console.log(JSON.stringify({ ok: true, author, collection: colName, total: done, absorbed: dropKeys.length, noId: items.filter(x => !x.id).length }));
