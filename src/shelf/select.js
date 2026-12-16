// 书架的多选 / 专辑 / 批量删除
//
// 从 core.js 的 IIFE 闭包里搬出来的(渐进式重构 · 书架域第 2 批)。
// 这一批的共同点: 全是"被界面直接调用"的动作函数, 自己几乎不依赖别的
// (14 个函数只需要注入 DISK 一项)。
//
// 归属:
//   SELANCHOR(Shift 范围选择的锚点)只在本模块的 selToggle / selRange 里赋值,
//     所以由本模块持有 —— 不用给 core setter。
//   DISK 由 core 注入(只在声明时赋值一次, 按值注入安全)。
//
// 全部 export: core 那边有些地方不是"调用"而是把它当值传给 initShelfRender
// (比如 { selToggle: selToggle }), 少导一个就是运行时 undefined。

import { hint, showModal, closeModal, modalFoot, askConfirm, askText } from '../shared/ui.js';
import { isWebMode, webDeleteBook } from '../shared/web-api.js';
import { S, LIBRARY } from '../app/state.js';
import { loadAlbums, saveAlbums } from '../shared/storage.js';
import { SEL, setSel } from '../shelf/state.js';
import { renderShelf, invalidateCard, renderSelBar } from '../shelf/render.js';
import { libEntry, libSave, manifestOf, totalPages, authorKey, entryOf } from '../library/store.js';

export let SELANCHOR = null;   // 多选锚点: Shift 范围选择从它开始算(只在本模块里赋值)

export function albumCount(name) { var a = loadAlbums(); return (a[name] || []).length; }
export function inAlbum(dir) { if (!S.album) return true; var a = loadAlbums(); return (a[S.album] || []).indexOf(dir) >= 0; }
export function addToAlbum(albumName, dirs) {
  var a = loadAlbums();
  if (!a[albumName]) a[albumName] = [];
  for (var i = 0; i < dirs.length; i++) if (a[albumName].indexOf(dirs[i]) < 0) a[albumName].push(dirs[i]);
  saveAlbums(a);
}
export function removeFromAlbum(albumName, dirs) {
  var a = loadAlbums();
  if (!a[albumName]) return;
  for (var i = 0; i < dirs.length; i++) { var j = a[albumName].indexOf(dirs[i]); if (j >= 0) a[albumName].splice(j, 1); }
  if (!a[albumName].length) delete a[albumName];
  saveAlbums(a);
}
export function selHas(d) { return SEL.indexOf(d) >= 0; }
export function visibleDirs() {
  return Array.prototype.map.call(document.querySelectorAll("#grid .card"), function (el) { return el.getAttribute("data-dir"); }).filter(Boolean);
}
export function selToggle(d) {
  var i = SEL.indexOf(d);
  if (i >= 0) SEL.splice(i, 1); else SEL.push(d);
  SELANCHOR = d;
  // 只更新这张卡片的样式和 selbar, 不重建整个 grid(避免滚动跳变/滚轮失灵)
  var el = document.querySelector('.card[data-dir="' + CSS.escape(d) + '"]');
  if (el) el.classList.toggle("sel", SEL.indexOf(d) >= 0);
  renderSelBar();
}
export function selRange(d) {
  var list = visibleDirs();
  var a = SELANCHOR ? list.indexOf(SELANCHOR) : -1, b = list.indexOf(d);
  if (a < 0 || b < 0) { selToggle(d); return; }
  var lo = Math.min(a, b), hi = Math.max(a, b);
  for (var i = lo; i <= hi; i++) {
    if (!selHas(list[i])) SEL.push(list[i]);
    var el = document.querySelector('.card[data-dir="' + CSS.escape(list[i]) + '"]');
    if (el) el.classList.add("sel");
  }
  SELANCHOR = d;
  renderSelBar();
}
export function selClear() { if (SEL.length) { setSel([]); renderShelf(); } }
export function selNewAlbum() {
  if (!SEL.length) return;
  var dirs = SEL.slice();
  askText("新建专辑", "专辑名", function (name) {
    name = (name || "").trim();
    if (!name) return;
    var a = loadAlbums();
    if (a[name]) {
      // 专辑已存在: 追加进去
      addToAlbum(name, dirs);
    } else {
      a[name] = dirs.slice(); saveAlbums(a);
    }
    S.album = name; setSel([]);
    renderShelf();
    hint("已创建专辑「" + name + "」，含 " + dirs.length + " 本");
  });
}
export function selRemoveFromAlbum() {
  if (!SEL.length || !S.album) return;
  var dirs = SEL.slice();
  removeFromAlbum(S.album, dirs);
  hint("已移出 " + dirs.length + " 本");
  setSel([]); renderShelf();
}
export function selDelete() {
  if (!SEL.length) return;
  var list = SEL.slice();
  deleteMany(list, function () { setSel([]); renderShelf(); });
}
export function selCategory() {
  if (!SEL.length) return;
  if (!LIBRARY) { hint("分类需要桌面版"); return; }
  showModal(function (box) {
    var h = document.createElement("h3"); h.textContent = "把 " + SEL.length + " 本移到分类"; box.appendChild(h);
    var sub = document.createElement("div"); sub.className = "sub";
    sub.textContent = "只改书库里的分类归属，磁盘上的文件夹不动；选中的书原来的分类会被替换。";
    box.appendChild(sub);
    var cats = (LIBRARY.categories || []).slice();
    var pick = { v: "" };
    var list = document.createElement("div");
    list.style.cssText = "display:flex;flex-direction:column;gap:6px;margin:6px 0 10px;max-height:240px;overflow:auto";
    function addOpt(v, label) {
      var lb = document.createElement("label"); lb.className = "chk";
      var r = document.createElement("input"); r.type = "radio"; r.name = "selcat";
      r.checked = (pick.v === v);
      r.onchange = function () { pick.v = v; };
      lb.appendChild(r); lb.appendChild(document.createTextNode(label));
      list.appendChild(lb);
    }
    addOpt("", "（移出所有分类）");
    cats.forEach(function (c) { addOpt(c, c); });
    box.appendChild(list);
    var l2 = document.createElement("label"); l2.textContent = "或新建分类（填了就忽略上面的选择）"; box.appendChild(l2);
    var ni = document.createElement("input"); ni.type = "text"; ni.placeholder = "例如：长篇 / 短篇 / 待看"; box.appendChild(ni);
    ni.onkeydown = function (e) { e.stopPropagation(); };
    modalFoot(box, function () {
      var v = ni.value.trim() || pick.v;
      closeModal();
      for (var i = 0; i < SEL.length; i++) { var e2 = libEntry(SEL[i]); e2.categories = v ? [v] : []; }
      if (v && (LIBRARY.categories || []).indexOf(v) < 0) LIBRARY.categories = (LIBRARY.categories || []).concat([v]);
      libSave();
      var n = SEL.length; setSel([]);
      renderShelf();
      hint("已把 " + n + " 本移到「" + (v || "无分类") + "」");
    }, "移动");
  });
}
export function deleteMany(list, done) {
  if (!list || !list.length) return;
  // 选择删除执行器: 桌面版走 IPC, Web 模式走 HTTP
  var useWeb = false;
  if (!DISK || !DISK.deleteComic) {
    if (isWebMode()) useWeb = true;
    else { hint("删除需要桌面版：请用「启动书库.cmd」打开"); return; }
  }
  var n = list.length, arr = list.slice();
  askConfirm("删除这 " + n + " 本？", "会同时删除磁盘上的整个漫画文件夹（含全部话与图片）、书库条目和阅读进度。删除后无法恢复。", "全部删除", async function () {
    hint("正在删除 " + n + " 本…");
    var ok = 0, bad = [];
    for (var i = 0; i < arr.length; i++) {
      try {
        if (useWeb) {
          await webDeleteBook(arr[i]);
          ok++;
          if (LIBRARY && LIBRARY.comics) delete LIBRARY.comics[arr[i]];
        } else {
          var r = await DISK.deleteComic(arr[i]);
          if (r && r.ok) { ok++; if (LIBRARY && LIBRARY.comics) delete LIBRARY.comics[arr[i]]; } else bad.push(arr[i]);
        }
      } catch (e) { bad.push(arr[i]); }
    }
    // 从内存 COMICS 数组移除成功删除的(Web 模式下没有 DISK.rescan)
    if (ok > 0 && COMICS && COMICS.length) {
      var removed = {};
      for (var j = 0; j < arr.length; j++) {
        if (bad.indexOf(arr[j]) < 0) removed[arr[j]] = 1;
      }
      for (var k = COMICS.length - 1; k >= 0; k--) {
        if (removed[COMICS[k].dir]) COMICS.splice(k, 1);
      }
    }
    var gone = arr.filter(function (d) { return bad.indexOf(d) < 0; });
    if (DISK && DISK.rescan) { try { await DISK.rescan({ offline: true, dirs: gone }); } catch (e2) {} }
    arr.forEach(function (d) { invalidateCard(d); });
    renderShelf();
    hint("已删除 " + ok + " 本" + (bad.length ? "，" + bad.length + " 本失败" : ""));
    if (done) done(ok, bad);
  });
}

// 整合 / 追加: 输入的名字等于选中书里的某一本时自动按「追加到它」处理, 否则新建一本
export function selIntegrate() {
  if (SEL.length < 2) { hint("至少选 2 本再整合"); return; }
  if (!DISK || !DISK.integrateBooks) { hint("整合需要桌面版：请用「启动书库.cmd」打开"); return; }
  if (!LIBRARY) { hint("整合需要桌面版"); return; }
  var dirs = SEL.slice();
  // 只支持 漫画/ 目录内的书; 外部目录的书不参与
  for (var bi = 0; bi < dirs.length; bi++) {
    var bm = manifestOf(dirs[bi]);
    if (String(dirs[bi]).indexOf("漫画/") !== 0 || (bm && bm.ext)) {
      hint("只能整合「漫画」目录内的书，请取消选择：" + String(String(dirs[bi]).split("/").pop() || dirs[bi]));
      return;
    }
  }
  // 按当前书架显示顺序排(卡片与懒加载占位都按顺序挂在 #grid 下)
  var order = {};
  var nodes = document.querySelectorAll("#grid [data-dir]");
  for (var oi = 0; oi < nodes.length; oi++) {
    var od = nodes[oi].getAttribute("data-dir");
    if (od && order[od] === undefined) order[od] = oi;
  }
  dirs = dirs.map(function (d, i) { return { d: d, i: i }; }).sort(function (a, b) {
    var ia = order[a.d], ib = order[b.d];
    if (ia === undefined && ib === undefined) return a.i - b.i;
    if (ia === undefined) return 1;
    if (ib === undefined) return -1;
    return ia - ib;
  }).map(function (x) { return x.d; });

  function folderOf(d) { return String(d).split("/").pop(); }
  function findTarget(nm) {
    if (!nm) return null;
    for (var i = 0; i < dirs.length; i++) if (folderOf(dirs[i]) === nm) return dirs[i];
    return null;
  }
  function bookRow(d, idx, isTarget) {
    var mf = manifestOf(d);
    var row = document.createElement("div");
    var name = (mf && mf.name) || folderOf(d);
    var chn = mf && mf.chapters ? mf.chapters.length : 0;
    var pg = mf ? totalPages(mf) : 0;
    row.textContent = (idx + 1) + ". " + name + "　（" + chn + " 话 / " + pg + " 页）" + (isTarget ? "  目标：原有章节排最前" : "");
    row.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis" + (isTarget ? ";color:#7fb3ff" : "");
    row.title = d;
    return row;
  }

  showModal(function (box) {
    var h = document.createElement("h3"); box.appendChild(h);
    var sub = document.createElement("div"); sub.className = "sub";
    sub.textContent = "选中的书会合并成一本，按当前书架顺序排列；各书原有的话保留并统一编号为「01 话名」，重名的话自动加原书名区分。输入已选中的某本书名，则改为追加到那本书的末尾。";
    box.appendChild(sub);
    var list = document.createElement("div");
    list.style.cssText = "margin:8px 0 10px;max-height:220px;overflow:auto;display:flex;flex-direction:column;gap:4px;font-size:12.5px";
    box.appendChild(list);
    var l1 = document.createElement("label"); l1.textContent = "目标文件夹名（放在 漫画/ 下；填已选中的某本书名 = 追加到它）"; box.appendChild(l1);
    var inp = document.createElement("input"); inp.type = "text";
    // 默认用作者名：选中的书作者一致时取归一化作者名；不一致或没有作者则回退第一本书名
    var defAuthors = [];
    for (var di = 0; di < dirs.length; di++) {
      var de = entryOf(dirs[di]);
      var dm = manifestOf(dirs[di]);
      var dk = authorKey((de && de.author) || (dm && dm.author) || "");
      if (dk && defAuthors.indexOf(dk) < 0) defAuthors.push(dk);
    }
    inp.value = (defAuthors.length === 1) ? defAuthors[0] : folderOf(dirs[0]);
    box.appendChild(inp);
    var note = document.createElement("div"); note.className = "sub";
    note.style.marginTop = "8px";
    box.appendChild(note);
    var foot = modalFoot(box, async function () {
      var nm = inp.value.trim();
      if (!nm) { hint("请填写新文件夹名"); return; }
      var isAppend = !!findTarget(nm);
      closeModal();
      hint(isAppend ? "正在追加…" : ("正在整合 " + dirs.length + " 本…"));
      var r = null;
      try { r = await DISK.integrateBooks(dirs, nm); }
      catch (err) { r = { ok: false, msg: String(err && err.message ? err.message : err) }; }
      if (!r || !r.ok) { hint((isAppend ? "追加失败：" : "整合失败：") + ((r && r.msg) || "未知错误")); return; }
      // 专辑里引用的旧书换成目标书
      try {
        var albums = loadAlbums(), changed = false;
        for (var ak in albums) {
          var arr = albums[ak] || [], next = [];
          for (var ai = 0; ai < arr.length; ai++) {
            var v = dirs.indexOf(arr[ai]) >= 0 ? r.newDir : arr[ai];
            if (next.indexOf(v) < 0) next.push(v);
            if (v !== arr[ai]) changed = true;
          }
          albums[ak] = next;
        }
        if (changed) saveAlbums(albums);
      } catch (e3) {}
      setSel([]);
      hint((r.mode === "append" ? "已追加到「" : "已整合为「") + nm + "」，共 " + (r.chapters || 0) + " 章，正在更新书库…");
      if (DISK.rescan) {
        try {
          var rr = await DISK.rescan({ quiet: true, dirs: [r.newDir].concat(dirs) });
          if (rr && rr.ok === false) { hint("已写入磁盘，但更新书库失败：" + (rr.msg || "未知错误")); location.reload(); }
        } catch (e4) { try { location.reload(); } catch (e5) {} }
      } else { try { location.reload(); } catch (e6) {} }
    }, "整合");
    function refresh() {
      var nm = inp.value.trim();
      var tgt = findTarget(nm);
      var ordered = tgt ? [tgt].concat(dirs.filter(function (d) { return d !== tgt; })) : dirs.slice();
      list.innerHTML = "";
      ordered.forEach(function (d, i) { list.appendChild(bookRow(d, i, d === tgt)); });
      if (tgt) {
        h.textContent = "追加 " + (dirs.length - 1) + " 本到《" + folderOf(tgt) + "》";
        note.textContent = "目标书原有章节留在最前，新加的几本按当前书架顺序接在后面继续编号；保留目标书的收藏/备注/来源和阅读进度，新书的标签/分类合并去重，新书原条目删除。目标书文件夹不动，不能撤销。";
        foot.ok.textContent = "追加";
      } else {
        h.textContent = "整合 " + dirs.length + " 本为一本";
        note.textContent = "将新建文件夹 漫画/" + (nm || "…") + "：书架上由 " + dirs.length + " 本变成 1 本，保留排序第一本的收藏/备注/来源等条目和阅读进度，其余书标签/分类合并去重；原来的文件夹会从磁盘移除，不能撤销。";
        foot.ok.textContent = "整合";
      }
    }
    inp.oninput = refresh;
    inp.onkeydown = function (ev) { ev.stopPropagation(); if (ev.key === "Enter") foot.ok.click(); };
    refresh();
    setTimeout(function () { inp.focus(); inp.select(); }, 40);
  });
}// ---- 由 core 注入 ----
let DISK, COMICS;

export function initShelfSelect(ctx) {
  DISK = ctx.DISK; COMICS = ctx.COMICS
}
