// 设置面板
//
// 这是从 core.js 抽出来的第一个"域", 用的是"工厂 + 上下文"模式:
//   · 属于这个域的: SET_DEFAULT / SET / applySettings / autoCardW / cardWForCols / openSettings
//   · 它需要 core 提供的几个函数, 通过 initSettings(ctx) 注入, 用**同名模块级 let** 接住 ——
//     这样搬过来的代码可以逐字不变(裸标识符照样解析), 不用把调用点改成 ctx.xxx
//   · 通用件(模态框/提示/localStorage/文本)直接从 shared/ import
//
// SET 用 export let: 重置按钮会整体替换它, core 那边靠实时绑定始终看到最新对象。

import { hint, showModal, closeModal, modalFoot } from '../shared/ui.js';
import { CHANGELOG } from '../data/changelog.js';
import { getBgHist, setBgHist } from '../shared/storage.js';
import { normName } from '../shared/text.js';
import { showGuide } from '../shell/guide.js';
import { S } from '../app/state.js';
import { savePrefs } from '../reader/prefs.js';

// ---- 由 core 注入的同名依赖(别改名字, 改了搬来的代码就找不到) ----
let DISK = null, renderShelf, renderCatTabs, invalidateAllCards, authorGroups,
    saveAliasMap, mergeAuthorInto, mergeAuthorDialog, autoTagsAll, dupDialog;

export function initSettings(c) {
  const o = c || {};
  DISK = o.DISK || null;
  renderShelf = o.renderShelf;
  renderCatTabs = o.renderCatTabs;
  invalidateAllCards = o.invalidateAllCards;
  authorGroups = o.authorGroups;
  saveAliasMap = o.saveAliasMap;
  mergeAuthorInto = o.mergeAuthorInto;
  mergeAuthorDialog = o.mergeAuthorDialog;
  autoTagsAll = o.autoTagsAll;
  dupDialog = o.dupDialog;
}

export const SET_DEFAULT = {
flyAnim: true, cols: 10, acols: 2, author: true, cardW: 176, gap: 12, pad: 12, tScale: 0.072, radius: 16, fit: 'contain', sbw: 11, tags: true, src: true, prog: true, star: true, sticky: true, totop: true, note: true, autoFit: true, netAlias: false, iconOnly: false, catIcons: true, catLabels: true, barAutohide: false, dlPreview: false };

export let SET = (function () {
  try { return Object.assign({}, SET_DEFAULT, JSON.parse(localStorage.getItem('shelfSettings') || '{}')); }
  catch (e) { return Object.assign({}, SET_DEFAULT); }
})();

function autoCardW() {
  var w = (typeof window !== "undefined" && window.innerWidth) || 1280;
  var pad = typeof SET.pad === "number" ? SET.pad : 12;
  var gap = typeof SET.gap === "number" ? SET.gap : 12;
  var autoCols = w < 1200 ? 5 : (w < 1600 ? 6 : (w < 2000 ? 7 : 8));
  var maxCols = typeof SET.cols === "number" ? SET.cols : 99;
  var targetCols = Math.min(autoCols, maxCols);
  var cw = Math.floor((w - 2 * pad) / targetCols) - gap;
  return Math.max(120, Math.min(260, cw));
}

function cardWForCols() {
  var w = (typeof window !== "undefined" && window.innerWidth) || 1280;
  var pad = typeof SET.pad === "number" ? SET.pad : 12;
  var gap = typeof SET.gap === "number" ? SET.gap : 12;
  var cols = typeof SET.cols === "number" ? SET.cols : 8;
  var cw = Math.floor((w - 2 * pad - (cols - 1) * gap) / cols);
  return Math.max(120, Math.min(260, cw));
}

export function applySettings() {
  var r = document.documentElement.style;
  r.setProperty('--cols', String(SET.cols));
  r.setProperty('--acols', String(SET.acols));
  var cw = SET.autoFit ? autoCardW() : cardWForCols();
  r.setProperty('--card-w', cw + 'px');
  r.setProperty('--gap', SET.gap + 'px');
  r.setProperty('--pad', SET.pad + 'px');
  r.setProperty('--t-scale', String(SET.tScale));
  r.setProperty('--radius', SET.radius + 'px');
  r.setProperty('--fit', SET.fit);
  r.setProperty('--sbw', SET.sbw + 'px');
  var b = document.body;
  b.classList.toggle('no-author', !SET.author);
  b.classList.toggle('no-tags', !SET.tags);
  b.classList.toggle('no-src', !SET.src);
  b.classList.toggle('no-prog', !SET.prog);
  b.classList.toggle('no-star', !SET.star);
  b.classList.toggle('no-sticky', !SET.sticky);
  b.classList.toggle('no-totop', !SET.totop);
  b.classList.toggle('icon-only', !!SET.iconOnly);
  b.classList.toggle('bar-autohide', !!SET.barAutohide);
  if (typeof renderCatTabs === 'function') renderCatTabs();
  try { localStorage.setItem('shelfSettings', JSON.stringify(SET)); } catch (e) {}
}

export function openSettings() {
  showModal(function (box) {
    var mbox = box.closest('#mbox'); if (mbox) mbox.classList.add('wide', 'settings');
    var h = document.createElement('h3'); h.textContent = '书架设置'; box.appendChild(h);

    // 页签
    var tabs = document.createElement('div');
    tabs.className = 'set-tabs';
    box.appendChild(tabs);
    var setScroll = document.createElement('div');
    setScroll.className = 'set-scroll';
    box.appendChild(setScroll);
    var tabContents = [];
    var tabBtns = [];
    function makeTab(name) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'set-tab';
      btn.textContent = name;
      tabs.appendChild(btn);
      var panel = document.createElement('div');
      panel.className = 'tabpanel';
      panel.style.display = 'none';
      setScroll.appendChild(panel);
      btn.onclick = function() {
        tabContents.forEach(function(p){ p.style.display='none'; });
        tabBtns.forEach(function(b){ b.classList.remove('on'); });
        panel.style.display = 'block';
        btn.classList.add('on');
        setScroll.scrollTop = 0;
      };
      tabContents.push(panel);
      tabBtns.push(btn);
      return panel;
    }
    // 使用引导入口(随时重看首次引导)
    var guideRow = document.createElement('div');
    guideRow.style.cssText = 'margin:-4px 0 10px'
    var guideBtn = document.createElement('button');
    guideBtn.className = 'btn ghost';
    guideBtn.textContent = '使用引导（怎么加书 / 怎么操作）';
    guideBtn.onclick = function () { closeModal(); setTimeout(function () { showGuide(true); }, 200); };
    guideRow.appendChild(guideBtn);
    // 版本 + 检查更新
    var verRow = document.createElement('div');
    verRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin:-6px 0 10px;font-size:12px;color:var(--fg2)'
    var verTxt = document.createElement('span'); verTxt.textContent = '版本 …';
    var updBtn = document.createElement('button'); updBtn.className = 'btn ghost'; updBtn.textContent = '检查更新';
    updBtn.onclick = async function () {
      updBtn.disabled = true; updBtn.textContent = '检查中…';
      var r = null;
      try { r = await DISK.checkUpdate(); } catch (e) {}
      updBtn.disabled = false; updBtn.textContent = '检查更新';
      if (!r || !r.ok) { hint('检查更新失败：' + ((r && r.msg) || '网络不可用')); return; }
      if (!r.hasUpdate) { hint('已是最新版本 ' + r.current); return; }
      hint('发现新版本 ' + r.latest);
      try { await DISK.promptUpdate(); } catch (e) {}
    };
    verRow.appendChild(verTxt); verRow.appendChild(updBtn);
    if (DISK && DISK.appVersion) {
      try { DISK.appVersion().then(function (v) { verTxt.textContent = '版本 ' + v; }).catch(function () {}); } catch (e) {}
    }
    // ---- 仓库直链 + 更新日志（折叠栏）----
    var pAppearance = makeTab('外观');
    var pDisplay = makeTab('显示');
    var pAdvanced = makeTab('高级');
    var pUpdate = makeTab('更新');
    // 引导 + 版本/检查更新 单独一个页签
    pUpdate.appendChild(guideRow);
    pUpdate.appendChild(verRow);
    var repoUrl = 'https://github.com/1960125129h-ctrl/manga-library';
    var repoRow = document.createElement('div');
    repoRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin:2px 0 8px;font-size:12px;color:var(--fg2)';
    var repoLab = document.createElement('span'); repoLab.textContent = '仓库';
    var repoLink = document.createElement('a');
    repoLink.href = repoUrl;
    repoLink.textContent = repoUrl;
    repoLink.style.cssText = 'color:var(--accent);text-decoration:none;word-break:break-all';
    repoLink.onclick = function (ev) {
      ev.preventDefault();
      try { window.open(repoUrl, '_blank'); } catch (e) {}
    };
    repoRow.appendChild(repoLab); repoRow.appendChild(repoLink);
    pUpdate.appendChild(repoRow);

    // 折叠栏：点标题展开/收起，内容来自 src/data/changelog.js（热更新会同步这个文件）
    var logHead = document.createElement('div');
    logHead.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;padding:6px 0;font-size:13px;font-weight:600;opacity:.9';
    var logArrow = document.createElement('span');
    logArrow.textContent = '▸';
    logArrow.style.cssText = 'display:inline-block;transition:transform .15s';
    var logTitle = document.createElement('span'); logTitle.textContent = '更新日志';
    logHead.appendChild(logArrow); logHead.appendChild(logTitle);
    pUpdate.appendChild(logHead);
    var logBody = document.createElement('div');
    logBody.style.cssText = 'display:none;max-height:340px;overflow:auto;padding:2px 2px 6px 16px;border-left:2px solid var(--border2)';
    pUpdate.appendChild(logBody);
    var logBuilt = false;
    function buildLog() {
      if (logBuilt) return;
      logBuilt = true;
      CHANGELOG.forEach(function (rel) {
        var h = document.createElement('div');
        h.style.cssText = 'margin:10px 0 4px;font-size:12.5px;font-weight:600';
        h.textContent = 'v' + rel.v + '　' + rel.d + (rel.tag ? '　·　' + rel.tag : '');
        logBody.appendChild(h);
        (rel.items || []).forEach(function (it) {
          var row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:6px;font-size:12px;line-height:1.55;margin:3px 0;opacity:.92';
          var tag = document.createElement('span');
          tag.textContent = it.t;
          tag.className = 'log-tag ' + ({ '修复': 't-fix', '新增': 't-new', '改进': 't-imp' }[it.t] || 't-other');
          var txt = document.createElement('span');
          txt.textContent = it.x;
          txt.style.cssText = 'flex:1 1 auto;word-break:break-word';
          row.appendChild(tag); row.appendChild(txt);
          logBody.appendChild(row);
        });
      });
    }
    logHead.onclick = function () {
      var open = logBody.style.display !== 'none';
      if (!open) buildLog();
      logBody.style.display = open ? 'none' : 'block';
      logArrow.style.transform = open ? '' : 'rotate(90deg)';
    };

    var updHint = document.createElement('div');
    updHint.className = 'sub';
    updHint.textContent = '启动时会自动检查一次；发现新版本会弹窗，你也可以随时点上面的「检查更新」。';
    pUpdate.appendChild(updHint);
    // 已跳过的版本(点过弹窗里的「跳过这个版本」) + 一键恢复提示
    var skipRow = document.createElement('div');
    skipRow.className = 'sub';
    skipRow.style.cssText = 'display:none;align-items:center;gap:8px;margin:6px 0 0';
    var skipTxt = document.createElement('span');
    var skipBtn = document.createElement('button'); skipBtn.className = 'btn ghost'; skipBtn.textContent = '恢复提示';
    skipRow.appendChild(skipTxt); skipRow.appendChild(skipBtn);
    pUpdate.appendChild(skipRow);
    function refreshSkip() {
      if (!DISK || !DISK.skipVersion) return;
      try {
        DISK.skipVersion().then(function (v) {
          if (v) { skipTxt.textContent = '已跳过版本 ' + v + '（该版本不再提示）'; skipRow.style.display = 'flex'; }
          else { skipRow.style.display = 'none'; }
        }).catch(function () {});
      } catch (e) {}
    }
    skipBtn.onclick = async function () {
      try { await DISK.clearSkipVersion(); } catch (e) {}
      hint('已恢复更新提示');
      refreshSkip();
    };
    refreshSkip();

    // ---- 界面与站点脚本热更新 ----
    var hotSep = document.createElement('div');
    hotSep.className = 'set-sec-title';
    hotSep.textContent = '界面与站点脚本（热更新）';
    pUpdate.appendChild(hotSep);

    var hotHint = document.createElement('div'); hotHint.className = 'sub';
    hotHint.style.cssText = 'line-height:1.6';
    hotHint.textContent = '同步界面代码与各站点适配器，不用重装应用、不用重启。界面文件刷新窗口后生效，适配器下一次下载生效。';
    pUpdate.appendChild(hotHint);

    var hotRow = document.createElement('div'); hotRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin:8px 0 4px';
    var hotBtn = document.createElement('button'); hotBtn.className = 'btn ghost'; hotBtn.textContent = '立即同步';
    var hotTxt = document.createElement('span'); hotTxt.style.cssText = 'font-size:12px;color:var(--fg2)';
    hotRow.appendChild(hotBtn); hotRow.appendChild(hotTxt);
    pUpdate.appendChild(hotRow);

    var hotDetail = document.createElement('div');
    hotDetail.style.cssText = 'display:none;margin:6px 0;padding:8px 10px;background:var(--surface2);border-radius:6px;font-size:12px;line-height:1.7;color:var(--fg2)';
    pUpdate.appendChild(hotDetail);

    var hotBanner = document.createElement('div');
    hotBanner.className = 'hot-banner';
    pUpdate.appendChild(hotBanner);

    var hotBox = document.createElement('div'); pUpdate.appendChild(hotBox);
    var hotLab = document.createElement('label'); hotLab.className = 'chk';
    var hotChk = document.createElement('input'); hotChk.type = 'checkbox'; hotChk.checked = true;
    hotLab.appendChild(hotChk); hotLab.appendChild(document.createTextNode('启动时自动检查更新（每 1 小时一次）'));
    hotBox.appendChild(hotLab);

    function fmtTime(ts) {
      if (!ts) return '还没同步过';
      var d = new Date(ts); function p2(n) { return (n < 10 ? '0' : '') + n; }
      return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    }
    function latestVersion() {
      try { var c = (window.CHANGELOG || [])[0]; return c ? c.v : ''; } catch (e) { return ''; }
    }
    function shortName(p) { var s2 = String(p || ''); var i2 = s2.lastIndexOf('/'); return i2 >= 0 ? s2.slice(i2 + 1) : s2; }
    function showDetail(r) {
      var nS2 = (r.changed || []).length, nU2 = (r.changedSrc || []).length;
      if (!nS2 && !nU2) { hotDetail.style.display = 'none'; return; }
      var lines2 = [];
      if (nU2) lines2.push('界面文件 ' + nU2 + ' 个：' + (r.changedSrc || []).slice(0, 6).map(shortName).join('、') + (nU2 > 6 ? ' 等' : ''));
      if (nS2) lines2.push('站点脚本 ' + nS2 + ' 个：' + (r.changed || []).slice(0, 6).map(shortName).join('、') + (nS2 > 6 ? ' 等' : ''));
      if ((r.failed || []).length) lines2.push('写入失败 ' + r.failed.length + ' 个');
      hotDetail.textContent = lines2.join('\n');
      hotDetail.style.display = 'block';
    }
    function showBanner(kind) {
      if (!kind) { hotBanner.style.display = 'none'; return; }
      hotBanner.style.display = 'block';
      hotBanner.textContent = (kind === 'ui')
        ? '有界面更新可用，刷新窗口后生效。'
        : '站点适配器已更新，下一次下载自动使用新版本。';
      if (kind === 'ui') {
        var bb = document.createElement('button');
        bb.className = 'btn'; bb.textContent = '点此刷新';
        bb.style.cssText = 'margin-top:6px;display:block';
        bb.onclick = doReload;
        hotBanner.appendChild(document.createElement('br'));
        hotBanner.appendChild(bb);
      }
    }
    function refreshHot() {
      if (!DISK || !DISK.hotStatus) return;
      try {
        DISK.hotStatus().then(function (st) {
          hotChk.checked = !!st.enabled;
          hotTxt.textContent = '上次同步：' + fmtTime(st.last) + (st.lastResult ? '（' + st.lastResult + '）' : '');
          if (st.needsReload) showBanner('ui');
        }).catch(function () {});
      } catch (e) {}
    }
    hotChk.onchange = function () { try { DISK.hotSetEnabled(hotChk.checked); } catch (e) {} };

    async function doReload() {
      var rr = null;
      try { rr = await DISK.hotReload(); } catch (e) {}
      if (rr && rr.ok === false) hint((rr && rr.msg) || '刷新失败');
      else { hotBanner.style.display = 'none'; hint('已刷新'); }
      refreshHot();
    }

    hotBtn.onclick = async function () {
      hotBtn.disabled = true; hotBtn.textContent = '同步中…';
      var r = null;
      try { r = await DISK.hotSync(); } catch (e) {}
      hotBtn.disabled = false; hotBtn.textContent = '立即同步';
      if (!r || !r.ok) { hint('同步失败：' + ((r && r.msg) || '网络不可用')); refreshHot(); return; }
      var nS = (r.changed || []).length, nU = (r.changedSrc || []).length;
      showDetail(r);
      if (r.blocked && r.blocked.length) {
        hint('这版界面需要更新应用（依赖了新接口：' + r.blocked.slice(0, 3).join(', ') + '）');
        showBanner(null);
      } else if (nU > 0) {
        var v = latestVersion();
        hint('已更新 ' + nU + ' 个界面文件' + (v ? '（当前 ' + v + '）' : '') + '，刷新窗口后生效');
        showBanner('ui');
      } else if (nS > 0) {
        hint('已更新 ' + nS + ' 个站点脚本，下一次下载生效');
        showBanner('scripts');
      } else {
        hint('已是最新，无需更新');
        showBanner(null);
      }
      refreshHot();
    };
    tabBtns[0].click();

    function normalizeNum(i, k, min, max, step) {
      var v = parseFloat(i.value);
      if (!isFinite(v)) v = parseFloat(SET[k]) || 0;
      var st = parseFloat(step) || 1;
      var lo = parseFloat(min), hi = parseFloat(max);
      v = Math.min(hi, Math.max(lo, v));
      v = Math.round(v / st) * st;
      v = parseFloat(v.toFixed(4));
      v = Math.min(hi, Math.max(lo, v));
      i.value = v; SET[k] = v; applySettings();
      return v;
    }
    function num(parent, k, label, min, max, step, unit) {
      var wrap = document.createElement('div'); wrap.className = 'set-field';
      var l = document.createElement('label'); l.textContent = label + (unit ? '（' + unit + '）' : ''); wrap.appendChild(l);
      var i = document.createElement('input'); i.type = 'number'; i.min = min; i.max = max; i.step = step; i.value = (SET[k] !== '' && isFinite(+SET[k])) ? String(+Number(SET[k]).toFixed(4)) : SET[k];
      i.oninput = function () { var v = parseFloat(i.value); if (isFinite(v)) { SET[k] = v; applySettings(); } };
      i.addEventListener('change', function () { normalizeNum(i, k, min, max, step); });
      i.addEventListener('wheel', function (ev) {
        ev.preventDefault();
        var v = parseFloat(i.value); if (!isFinite(v)) v = parseFloat(min) || 0;
        var st = parseFloat(step) || 1;
        v = v + (ev.deltaY < 0 ? st : -st);
        i.value = v;
        normalizeNum(i, k, min, max, step);
      }, { passive: false });
      wrap.appendChild(i);
      parent.appendChild(wrap);
      return i;
    }
    function setSection(parent, title) {
      var sec = document.createElement('section'); sec.className = 'set-sec';
      if (title) { var t = document.createElement('div'); t.className = 'set-sec-title'; t.textContent = title; sec.appendChild(t); }
      parent.appendChild(sec);
      return sec;
    }
    function chk(parent, k, label) {
      var lab = document.createElement('label'); lab.className = 'chk';
      var c = document.createElement('input'); c.type = 'checkbox'; c.checked = !!SET[k];
      c.onchange = function () { SET[k] = c.checked; applySettings(); };
      lab.appendChild(c); lab.appendChild(document.createTextNode(label)); parent.appendChild(lab);
      return c;
    }

    // === 外观 tab ===
    var PRESETS = [
      { name: '紧凑', desc: '小卡片 · 多列', vals: { autoFit: false, cols: 12, gap: 8, pad: 8, radius: 12, tScale: 0.062 } },
      { name: '标准', desc: '默认比例', vals: { autoFit: true, cols: 10, gap: 12, pad: 12, radius: 16, tScale: 0.072 } },
      { name: '宽松', desc: '大卡片 · 多留白', vals: { autoFit: false, cols: 7, gap: 18, pad: 16, radius: 18, tScale: 0.082 } }
    ];
    function presetActive(p) { return Object.keys(p.vals).every(function (k) { return String(SET[k]) === String(p.vals[k]); }); }
    var presetSec = setSection(pAppearance, '快速预设');
    var presetRow = document.createElement('div'); presetRow.className = 'set-presets';
    PRESETS.forEach(function (p) {
      var pb = document.createElement('button'); pb.type = 'button'; pb.className = 'set-preset' + (presetActive(p) ? ' on' : '');
      var pn = document.createElement('b'); pn.textContent = p.name;
      var pd = document.createElement('span'); pd.textContent = p.desc;
      pb.appendChild(pn); pb.appendChild(pd);
      pb.onclick = function () { Object.assign(SET, p.vals); applySettings(); closeModal(); setTimeout(openSettings, 0); };
      presetRow.appendChild(pb);
    });
    presetSec.appendChild(presetRow);

    var layoutSec = setSection(pAppearance, '布局');
    var layoutGrid = document.createElement('div'); layoutGrid.className = 'set-grid'; layoutSec.appendChild(layoutGrid);
    num(layoutGrid, 'acols', '按作者分组每行作者数', 1, 9, 1, '默认 2');
    num(layoutGrid, 'cols', '每行本数上限', 1, 40, 1, '窄窗自动减列');
    var afChk = chk(layoutGrid, 'autoFit', '自动适配界面宽度');
    afChk.closest('label').classList.add('chk-cell');
    var cardWInput = num(layoutGrid, 'cardW', '缩略图宽度', 60, 400, 2, 'px');
    function syncCardWEnabled() { if (cardWInput) cardWInput.disabled = !!SET.autoFit; }
    syncCardWEnabled();
    afChk.onchange = function () { SET.autoFit = afChk.checked; syncCardWEnabled(); applySettings(); };
    cardWInput.addEventListener('input', function () {
      if (SET.autoFit) { SET.autoFit = false; afChk.checked = false; syncCardWEnabled(); }
    });
    num(layoutGrid, 'gap', '卡片间距', 0, 40, 1, 'px');
    num(layoutGrid, 'pad', '网格内边距', 0, 40, 1, 'px');
    num(layoutGrid, 'radius', '卡片圆角', 0, 20, 1, 'px');
    num(layoutGrid, 'sbw', '滚动条宽度', 6, 24, 1, 'px');
    num(layoutGrid, 'tScale', '文字缩放', 0.04, 0.12, 0.002, '乘以缩略图宽度');

    var lookSec = setSection(pAppearance, '封面与卡片');
    var lookGrid = document.createElement('div'); lookGrid.className = 'set-grid'; lookSec.appendChild(lookGrid);
    var lfWrap = document.createElement('div'); lfWrap.className = 'set-field';
    var lf = document.createElement('label'); lf.textContent = '封面显示方式'; lfWrap.appendChild(lf);
    var sf = document.createElement('select');
    [['contain', '完整显示（不裁切）'], ['cover', '填满卡片（裁两边）']].forEach(function (o) {
      var op = document.createElement('option'); op.value = o[0]; op.textContent = o[1]; if (SET.fit === o[0]) op.selected = true; sf.appendChild(op);
    });
    sf.onchange = function () { SET.fit = sf.value; applySettings(); };
    lfWrap.appendChild(sf); lookGrid.appendChild(lfWrap);
    var hChk = chk(lookGrid, 'cardH', '横向卡片布局');
    hChk.closest('label').classList.add('chk-cell');
    hChk.onchange = function(){ SET.cardH = hChk.checked; invalidateAllCards(); applySettings(); renderShelf(); };

    // === 显示 tab ===
    var homeSep = document.createElement('div'); homeSep.className = 'set-sec-title first';
    homeSep.textContent = '主页';
    pDisplay.appendChild(homeSep);

    // 体积统计开关：默认关。开着的时候重建要给每个图片文件 stat 一次，
    // 实测 9 万个文件多花 8.8 秒（占整个重建时间的一半），所以做成可选。
    var szChk = chk(pDisplay, 'showSize', '显示书籍体积（开启后书库重建变慢）');
    szChk.onchange = function () {
      SET.showSize = szChk.checked;
      applySettings();
      try { DISK.setShowSize(szChk.checked); } catch (e) {}
      hint(szChk.checked ? '已开启：下次重建会统计体积，耗时会明显增加' : '已关闭：重建不再统计体积');
    };
    try {
      if (DISK && DISK.getShowSize) {
        DISK.getShowSize().then(function (v) { SET.showSize = !!v; szChk.checked = !!v; }).catch(function () {});
      }
    } catch (e) {}

    var chkGrid = document.createElement('div');
    chkGrid.className = 'chk-grid';
    pDisplay.appendChild(chkGrid);
    function chkGridItem(k, label) {
      var lab = document.createElement('label'); lab.className = 'chk';
      var c = document.createElement('input'); c.type = 'checkbox'; c.checked = !!SET[k];
      c.onchange = function () { SET[k] = c.checked; applySettings(); };
      lab.appendChild(c); lab.appendChild(document.createTextNode(label)); chkGrid.appendChild(lab);
    }
    chkGridItem('star', '收藏星标');
    chkGridItem('prog', '阅读进度条');
    chkGridItem('author', '作者');
    chkGridItem('src', '来源');
    chkGridItem('tags', '标签');
    chkGridItem('note', '备注');
    chkGridItem('sticky', '顶栏吸顶');
    chkGridItem('totop', '回到顶部按钮');
    chkGridItem('iconOnly', '顶栏仅显示图标');
    chkGridItem('catIcons', '分类栏显示图标');
    chkGridItem('catLabels', '分类栏显示文字');
    chkGridItem('flyAnim', '封面飞入/飞回动效（点书封面时飞进阅读器）');

    // 阅读页
    var rdSep = document.createElement('div'); rdSep.className = 'set-sec-title';
    rdSep.textContent = '阅读页';
    pDisplay.appendChild(rdSep);
    chk(pDisplay, 'barAutohide', '顶栏自动隐藏（鼠标移到顶部才显示）');

    // 2.0 施工项 C：预加载页数（原来写死 4 页）
    var plField = document.createElement('div'); plField.className = 'set-field'; plField.style.cssText = 'margin:10px 0 4px';
    var plLb = document.createElement('label'); plLb.textContent = '阅读预加载页数';
    plField.appendChild(plLb);
    var plRow = document.createElement('div');
    plRow.style.cssText = 'display:flex;gap:10px;align-items:center';
    plField.appendChild(plRow);
    pDisplay.appendChild(plField);
    var plRg = document.createElement('input'); plRg.type = 'range'; plRg.min = '1'; plRg.max = '8'; plRg.step = '1'; plRg.style.flex = '1'; plRg.style.minWidth = '0';
    plRg.value = String((typeof S.preload === 'number') ? S.preload : 4);
    var plVal = document.createElement('span'); plVal.textContent = plRg.value + ' 页';
    plRg.oninput = function () {
      S.preload = Number(plRg.value);
      plVal.textContent = plRg.value + ' 页';
      savePrefs();
    };
    plRow.appendChild(plLb); plRow.appendChild(plRg); plRow.appendChild(plVal);
    // 背景图
    var bgSep = document.createElement('div'); bgSep.className = 'set-sec-title';
    bgSep.textContent = '背景图';
    pDisplay.appendChild(bgSep);
    var bgRow = document.createElement('div'); bgRow.style.cssText = 'margin:6px 0;display:flex;gap:8px;align-items:center';
    var bgBtn = document.createElement('button'); bgBtn.className = 'btn ghost'; bgBtn.textContent = '选择背景图';
    var bgClear = document.createElement('button'); bgClear.className = 'btn ghost'; bgClear.textContent = '清除背景';
    var bgInput = document.createElement('input'); bgInput.type = 'file'; bgInput.accept = 'image/*'; bgInput.style.display = 'none';
    bgRow.appendChild(bgBtn); bgRow.appendChild(bgClear); bgRow.appendChild(bgInput);
    pDisplay.appendChild(bgRow);
    bgBtn.onclick = function(){ bgInput.click(); };
    function renderBgThumbs(){
      var old = document.getElementById('bg-thumbs'); if (old) old.remove();
      var hist = getBgHist();
      if (!hist.length) return;
      var row = document.createElement('div'); row.id = 'bg-thumbs';
      row.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin:8px 0';
      var cur = localStorage.getItem('bgImg');
      hist.forEach(function(data, idx){
        var b = document.createElement('button');
        b.style.cssText = 'height:72px;border:2px solid ' + (data === cur ? 'var(--accent)' : 'var(--border)') + ';border-radius:6px;background-size:cover;background-position:center;cursor:pointer;padding:0;overflow:hidden';
        b.style.backgroundImage = 'url(' + data + ')';
        b.title = idx === 0 ? '当前背景' : '切换为该背景';
        b.onclick = function(){
          document.body.style.backgroundImage = 'url(' + data + ')';
          document.body.classList.add('bgimg');
          try { localStorage.setItem('bgImg', data); } catch(e){}
          renderBgThumbs();
        };
        row.appendChild(b);
      });
      bgRow.insertAdjacentElement('afterend', row);
    }
    bgInput.onchange = function(){
      var f = bgInput.files[0]; if (!f) return;
      var r = new FileReader();
      r.onload = function(e){
        var data = e.target.result;
        var hist = getBgHist().filter(function(x){ return x !== data; });
        hist.unshift(data);
        hist = hist.slice(0,5);
        setBgHist(hist);
        document.body.style.backgroundImage = 'url(' + data + ')';
        document.body.classList.add('bgimg');
        try { localStorage.setItem('bgImg', data); } catch(e){}
        renderBgThumbs();
      };
      r.readAsDataURL(f);
      bgInput.value = '';
    };
    bgClear.onclick = function(){
      document.body.style.backgroundImage = 'none';
      document.body.classList.remove('bgimg');
      try { localStorage.removeItem('bgImg'); } catch(e){}
      renderBgThumbs();
    };
    try {
      var saved = localStorage.getItem('bgImg');
      if (saved) {
        document.body.style.backgroundImage = 'url(' + saved + ')';
        document.body.classList.add('bgimg');
      }
    } catch(e){}
    renderBgThumbs();
    var bgSliders = document.createElement('div'); bgSliders.className = 'set-grid';
    function rangeField(labelText, el) {
      var f = document.createElement('div'); f.className = 'set-field';
      var l = document.createElement('label'); l.textContent = labelText; f.appendChild(l);
      el.style.width = '100%';
      f.appendChild(el); bgSliders.appendChild(f); return f;
    }
    var posX = document.createElement('input'); posX.type = 'range'; posX.min = 0; posX.max = 100; posX.value = (localStorage.getItem('bgPosX') !== null) ? localStorage.getItem('bgPosX') : 50;
    rangeField('背景图位置（左右）', posX);
    var posY = document.createElement('input'); posY.type = 'range'; posY.min = 0; posY.max = 100; posY.value = (localStorage.getItem('bgPosY') !== null) ? localStorage.getItem('bgPosY') : 50;
    rangeField('背景图位置（上下）', posY);
    function applyPos(){
      document.body.style.backgroundPosition = posX.value + '% ' + posY.value + '%';
      try { localStorage.setItem('bgPosX', posX.value); localStorage.setItem('bgPosY', posY.value); } catch(e){}
    }
    applyPos();
    posX.oninput = applyPos;
    posY.oninput = applyPos;

    // 卡片半透度
    var opRange = document.createElement('input'); opRange.type = 'range'; opRange.min = 20; opRange.max = 100; opRange.value = localStorage.getItem('bgOpacity') || 50;
    rangeField('卡片半透度', opRange);
    function applyOp(v){
      document.documentElement.style.setProperty('--bg-op', v + '%');
      try { localStorage.setItem('bgOpacity', v); } catch(e){}
    }
    applyOp(opRange.value);
    opRange.oninput = function(){ applyOp(opRange.value); };
    // 模糊度
    var blRange = document.createElement('input'); blRange.type = 'range'; blRange.min = 0; blRange.max = 30; blRange.value = localStorage.getItem('bgBlur') || 12;
    rangeField('毛玻璃模糊度', blRange);
    function applyBl(v){
      document.documentElement.style.setProperty('--bg-blur', v + 'px');
      try { localStorage.setItem('bgBlur', v); } catch(e){}
    }
    applyBl(blRange.value);
    blRange.oninput = function(){ applyBl(blRange.value); };
    pDisplay.appendChild(bgSliders);
    // 封面不透明
    var coverOpaque = document.createElement('label'); coverOpaque.className = 'chk';
    var coverChk = document.createElement('input'); coverChk.type = 'checkbox'; coverChk.checked = localStorage.getItem('bgCoverOpaque') === '1';
    function applyCoverOpaque(v){
      document.body.classList.toggle('cover-opaque', v);
      try { localStorage.setItem('bgCoverOpaque', v ? '1' : '0'); } catch(e){}
    }
    coverChk.onchange = function(){ applyCoverOpaque(coverChk.checked); };
    coverOpaque.appendChild(coverChk); coverOpaque.appendChild(document.createTextNode('封面图不透明'));
    pDisplay.appendChild(coverOpaque);
    applyCoverOpaque(coverChk.checked);

    // === 高级 tab ===
    // 网络代理（原来只能去改 config.json 的 proxy 字段，界面上没入口）
    var pxSep = document.createElement('div');
    pxSep.className = 'set-sec-title';
    pxSep.textContent = '网络代理';
    pAdvanced.appendChild(pxSep);

    var pxRow = document.createElement('div'); pxRow.style.cssText = 'display:flex;gap:8px;align-items:center;margin:6px 0';
    var pxLbl = document.createElement('span'); pxLbl.textContent = '代理地址:';
    var pxInput = document.createElement('input'); pxInput.type = 'text'; pxInput.placeholder = '127.0.0.1:7890';
    pxInput.style.cssText = 'flex:1;padding:6px 8px;border:1px solid var(--border2);border-radius:6px;background:var(--surface2);color:var(--fg)';
    var pxBtn = document.createElement('button'); pxBtn.className = 'btn ghost'; pxBtn.textContent = '保存并检测';
    pxRow.appendChild(pxLbl); pxRow.appendChild(pxInput); pxRow.appendChild(pxBtn);
    pAdvanced.appendChild(pxRow);

    var pxStatus = document.createElement('div'); pxStatus.className = 'sub'; pxStatus.style.cssText = 'line-height:1.7';
    pAdvanced.appendChild(pxStatus);

    var pxHint = document.createElement('div'); pxHint.className = 'hint';
    pxHint.textContent = '所有站点下载、浏览器标签、封面抓取都按这里走。填本机代理端口（例如 127.0.0.1:7890、7897），留空或填 off 走直连。保存后立刻探测一次：填的端口没人在监听时，会自动在常见端口和 Windows 系统代理里找一个能用的，下一次下载就用新值，不用重启应用。';
    pAdvanced.appendChild(pxHint);

    var PX_SRC_TEXT = { config: '设置里的地址', auto: '自动探测到的端口', system: 'Windows 系统代理', direct: '直连（没找到可用代理）' };
    function showPx(st) {
      var active = (st && st.active) ? st.active : '';
      pxStatus.textContent = '当前实际使用：' + (active || '直连') + '（' + (PX_SRC_TEXT[(st && st.source) || ''] || (st && st.source) || '直连') + '）';
    }
    function refreshPx() {
      if (!DISK || !DISK.proxyGet) {
        pxInput.disabled = true; pxBtn.disabled = true;
        pxStatus.textContent = '当前应用版本还没有代理设置接口，需要更新应用后才能在界面里改（接口加了就要发版）。';
        return;
      }
      pxInput.disabled = false; pxBtn.disabled = false;
      DISK.proxyGet().then(function (st) {
        pxInput.value = (st && st.cfg) || '';
        showPx(st);
      }).catch(function () {});
    }
    pxBtn.onclick = async function () {
      if (!DISK || !DISK.proxySet) return;
      pxBtn.disabled = true; var pold = pxBtn.textContent; pxBtn.textContent = '检测中…';
      var r = null;
      try { r = await DISK.proxySet(pxInput.value.trim()); } catch (e) {}
      pxBtn.disabled = false; pxBtn.textContent = pold;
      if (!r || r.ok === false) { hint('保存失败：' + ((r && r.msg) || '未知错误')); return; }
      if (typeof r.cfg === 'string') pxInput.value = r.cfg;
      showPx(r);
      if (!r.active) hint('已保存，但当前没有可用代理，走的是直连：nhentai、pixiv、X 这类站会连不上');
      else hint('已保存，下一次下载就用 ' + r.active);
    };
    refreshPx();

    // 下载
    var dlSep = document.createElement('div');
    dlSep.className = 'set-sec-title';
    dlSep.textContent = '下载';
    pAdvanced.appendChild(dlSep);
    var ehLbl = document.createElement('label'); ehLbl.textContent = 'E-Hentai 画质档位'; pAdvanced.appendChild(ehLbl);
    var ehSel = document.createElement('select');
    [['standard', '降级档（站点压缩版，快，默认）'], ['original', '原图（按站点标注的原始尺寸，单张几 MB~十几 MB，很慢）']].forEach(function (o) {
      var op = document.createElement('option'); op.value = o[0]; op.textContent = o[1]; ehSel.appendChild(op);
    });
    pAdvanced.appendChild(ehSel);
    var ehHint = document.createElement('div'); ehHint.className = 'hint';
    ehHint.textContent = 'EH 对高频 IP 只给压缩过的降级档；选原图会走 /fullimg 拿上传者原本的文件 —— 每张的尺寸和体积都不一样（站点在页面上标注），速度约慢 5~10 倍。原图拿不到时自动退回降级档。只影响 EH。';
    pAdvanced.appendChild(ehHint);
    (function () {
      var api = (window.mangaLib && window.mangaLib.downloadPrefs);
      if (!api) { ehSel.disabled = true; ehHint.textContent += '（需要桌面版）'; return; }
      api.get().then(function (j) { ehSel.value = (j && j.ehQuality === 'original') ? 'original' : 'standard'; }).catch(function () {});
      ehSel.onchange = function () { api.set({ ehQuality: ehSel.value }); ehHint.textContent = (ehSel.value === 'original' ? '已切到原图：按站点标注的原始尺寸下载，会明显变慢。' : '已切回降级档：下载快，画质是站点压缩过的版本。') + '（对下一本生效）'; };
    })();

    // 工具（原来靠根目录的两个 .cmd）
    var toolSep = document.createElement('div');
    toolSep.className = 'set-sec-title';
    toolSep.textContent = '工具';
    pAdvanced.appendChild(toolSep);
    var toolRow = document.createElement('div');
    toolRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin:4px 0';
    var impBtn = document.createElement('button'); impBtn.className = 'btn ghost'; impBtn.textContent = '扫描下载文件夹并收录';
    impBtn.title = '扫 Downloads 里的 <id>.zip，自动反查书名后入库（需要调试浏览器，会自动拉起来）';
    var clrBtn = document.createElement('button'); clrBtn.className = 'btn ghost'; clrBtn.textContent = '清理浏览器缓存';
    clrBtn.title = '只删缓存目录，不会动 Cookies / 登录态';
    toolRow.appendChild(impBtn); toolRow.appendChild(clrBtn);
    pAdvanced.appendChild(toolRow);
    var toolOut = document.createElement('div'); toolOut.className = 'hint';
    toolOut.style.cssText = 'white-space:pre-wrap;max-height:120px;overflow-y:auto;display:none;margin-top:6px';
    pAdvanced.appendChild(toolOut);
    (function () {
      var api = (window.mangaLib && window.mangaLib.tools);
      if (!api) { impBtn.disabled = true; clrBtn.disabled = true; toolOut.style.display = 'block'; toolOut.textContent = '（需要桌面版）'; return; }
      function show(txt, bad) {
        toolOut.style.display = 'block';
        toolOut.style.color = bad ? 'var(--danger)' : '';
        toolOut.textContent = txt;
      }
      function tail(s, n) { return String(s || '').split(/\r?\n/).filter(Boolean).slice(-(n || 6)).join('\n'); }
      impBtn.onclick = async function () {
        impBtn.disabled = true; var old = impBtn.textContent; impBtn.textContent = '扫描中…';
        show('正在扫描下载文件夹…（第一次会先把调试浏览器拉起来，可能要几十秒）');
        var r2 = await api.importZips();
        impBtn.disabled = false; impBtn.textContent = old;
        show(((r2 && r2.ok) ? '完成。' : '未成功（退出码 ' + (r2 && r2.code) + '）。') +
          (r2 && r2.dir ? '\n目录: ' + r2.dir : '') + (r2 && r2.browser ? '' : '\n注意: 调试浏览器没起来，反查书名会失败') +
          (tail(r2 && r2.out) ? '\n' + tail(r2 && r2.out) : ''), !(r2 && r2.ok));
      };
      clrBtn.onclick = async function () {
        clrBtn.disabled = true; var old2 = clrBtn.textContent; clrBtn.textContent = '清理中…';
        show('正在清理缓存目录（不会动登录态）…');
        var r2 = await api.clearProfile();
        clrBtn.disabled = false; clrBtn.textContent = old2;
        show(((r2 && r2.ok) ? '完成。' : '未完成。') + (tail(r2 && r2.out) ? '\n' + tail(r2 && r2.out) : ''), !(r2 && r2.ok));
      };
    })();

    var netChk = chk(pAdvanced, 'netAlias', '联网刷新别名');
    netChk.title = '更新书库时补日/英别名';
    var netHint = document.createElement('div'); netHint.className = 'sub';
    netHint.textContent = '联网刷新：新书名第一次出现时补日/英别名，之后缓存。';
    pAdvanced.appendChild(netHint);

    if (DISK && DISK.webStatus) {
    var webSep = document.createElement('div'); webSep.className = 'set-sec-title';
    webSep.textContent = '局域网访问（手机看书库）';
    pAdvanced.appendChild(webSep);
    var webPwRow = document.createElement('div'); webPwRow.style.cssText = 'margin:6px 0;display:flex;gap:8px;align-items:center';
    var webPwLbl = document.createElement('span'); webPwLbl.textContent = '密码:';
    var webPwInput = document.createElement('input'); webPwInput.type = 'password'; webPwInput.placeholder = '设置访问密码';
    webPwInput.style.cssText = 'flex:1;padding:6px 8px;border:1px solid var(--border2);border-radius:6px;background:var(--surface2);color:var(--fg)';
    webPwRow.appendChild(webPwLbl); webPwRow.appendChild(webPwInput);
    pAdvanced.appendChild(webPwRow);

    var webPortRow = document.createElement('div'); webPortRow.style.cssText = 'margin:6px 0;display:flex;gap:8px;align-items:center';
    var webPortLbl = document.createElement('span'); webPortLbl.textContent = '端口:';
    var webPortInput = document.createElement('input'); webPortInput.type = 'number'; webPortInput.min = '1024'; webPortInput.max = '65535'; webPortInput.value = '9580';
    webPortInput.title = '自定义局域网访问端口';
    webPortInput.style.cssText = 'width:120px;padding:6px 8px;border:1px solid var(--border2);border-radius:6px;background:var(--surface2);color:var(--fg)';
    webPortRow.appendChild(webPortLbl); webPortRow.appendChild(webPortInput);
    pAdvanced.appendChild(webPortRow);
    var webPortHint = document.createElement('div'); webPortHint.className = 'sub';
    webPortHint.textContent = '端口修改后，服务运行中点“重启应用”生效。';
    pAdvanced.appendChild(webPortHint);

    var webBtnRow = document.createElement('div'); webBtnRow.style.cssText = 'display:flex;gap:8px;margin:8px 0';
    var webBtn = document.createElement('button'); webBtn.className = 'btn ghost'; webBtn.textContent = '开启';
    var webApplyBtn = document.createElement('button'); webApplyBtn.className = 'btn ghost'; webApplyBtn.textContent = '重启应用'; webApplyBtn.style.display = 'none';
    webBtnRow.appendChild(webBtn); webBtnRow.appendChild(webApplyBtn);
    pAdvanced.appendChild(webBtnRow);
    var webInfo = document.createElement('div'); webInfo.className = 'web-info';
    pAdvanced.appendChild(webInfo);
    var webCurrent = null;

    function validPort() {
      var port = Number.parseInt(webPortInput.value, 10);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        hint('端口需为 1024 到 65535 之间的整数');
        return null;
      }
      return port;
    }
    function showWebInfo(st) {
      webInfo.style.display = 'block';
      webInfo.innerHTML = '已开启<br>手机浏览器打开:<br><b class="web-url">http://' + st.ip + ':' + st.port + '</b><br>密码: ' + (st.password || '无密码');
    }
    function setRunningUI(st) {
      webCurrent = st;
      webBtn.textContent = '关闭';
      webApplyBtn.style.display = 'inline-block';
      webPwInput.value = st.password || '';
      webPortInput.value = st.port || 9580;
      showWebInfo(st);
    }
    function setStoppedUI() {
      webCurrent = null;
      webBtn.textContent = '开启';
      webApplyBtn.style.display = 'none';
      webInfo.style.display = 'none';
    }
    async function startWeb() {
      var pw = webPwInput.value.trim();
      var port = validPort(); if (!port) return;
      var r = await DISK.webStart({ password: pw, port: port });
      if (r.ok) setRunningUI({ ip: r.ip, port: r.port, password: pw });
      else hint('启动失败: ' + r.msg);
    }
    async function restartWeb() {
      var pw = webPwInput.value.trim() || (webCurrent && webCurrent.password) || '';
      var port = validPort(); if (!port) return;
      var r = await DISK.webStart({ password: pw, port: port });
      if (r.ok) setRunningUI({ ip: r.ip, port: r.port, password: pw });
      else hint('重启失败: ' + r.msg);
    }
    async function webToggle() {
      if (webBtn.textContent === '开启') await startWeb();
      else { await DISK.webStop(); setStoppedUI(); }
    }
    webBtn.onclick = webToggle;
    webApplyBtn.onclick = restartWeb;
    DISK.webStatus().then(function (st) {
      if (st.running) setRunningUI(st);
      else { webPortInput.value = st.port || 9580; webPwInput.value = st.password || ''; }
    });
    // 这一段排到「高级」的第一项: 先把刚挂上去的几块摘下来, 再倒序插到最前面
    var lanNodes = [webSep, webPwRow, webPortRow, webPortHint, webBtnRow, webInfo];
    lanNodes.forEach(function (n) { try { if (n && n.parentNode) n.parentNode.removeChild(n); } catch (e) {} });
    for (var li = lanNodes.length - 1; li >= 0; li--) { try { pAdvanced.insertBefore(lanNodes[li], pAdvanced.firstChild); } catch (e) {} }
    }


    // batch tools
    var ltool = document.createElement('label'); ltool.textContent = '批量工具'; pAdvanced.appendChild(ltool);
    var trow = document.createElement('div'); trow.className = 'toolrow'; pAdvanced.appendChild(trow);
    var btag = document.createElement('button'); btag.className = 'btn ghost'; btag.textContent = '全库自动打标签';
    btag.onclick = function () { autoTagsAll(); };
    var bdup = document.createElement('button'); bdup.className = 'btn ghost'; bdup.textContent = '检查重复书目';
    bdup.onclick = function () { closeModal(); dupDialog(); };
    trow.appendChild(btag); trow.appendChild(bdup);

    // alias
    var lh = document.createElement('label'); lh.textContent = '作者名合并'; pAdvanced.appendChild(lh);
    var sh = document.createElement('div'); sh.className = 'sub';
    sh.textContent = '改的写进 author-alias.json，重建后仍有效。';
    pAdvanced.appendChild(sh);
    var aw = document.createElement('div'); aw.id = 'aliasbox'; pAdvanced.appendChild(aw);
    function renderAliasBox() {
      aw.innerHTML = '';
      var gs = authorGroups();
      var info = document.createElement('div'); info.className = 'stat'; info.style.display = 'block';
      info.textContent = '当前 ' + gs.length + ' 位作者（按合并后的名字算）';
      aw.appendChild(info);
      gs.forEach(function (g) {
        var row = document.createElement('div'); row.className = 'arow';
        var nm2 = document.createElement('span'); nm2.className = 'aname';
        nm2.textContent = g.key;
        if (g.raws.length) { nm2.title = '原始写法: ' + g.raws.join(' / '); }
        var cnt = document.createElement('span'); cnt.className = 'acnt';
        cnt.textContent = g.n + ' 本' + (g.raws.length ? ' · 合并了 ' + g.raws.length + ' 种写法' : '');
        var bm = document.createElement('button'); bm.className = 'tab'; bm.textContent = '合并到…';
        if (g.key !== '未标注') bm.onclick = function () { closeModal(); mergeAuthorDialog(g.key, g.raws); };
        else bm.disabled = true;
        var bn = document.createElement('button'); bn.className = 'tab'; bn.textContent = '改名';
        if (g.key !== '未标注') bn.onclick = function () {
          var v = prompt('「' + g.key + '」改成:', g.key);
          if (v && normName(v) && normName(v) !== g.key) mergeAuthorInto(g.key, normName(v), function () { renderShelf(); closeModal(); openSettings(); });
        };
        row.appendChild(nm2); row.appendChild(cnt); row.appendChild(bm); row.appendChild(bn);
        aw.appendChild(row);
      });
      var l3 = document.createElement('div'); l3.className = 'stat'; l3.style.cssText = 'display:block;margin-top:8px';
      l3.textContent = '手动指定：原始写法 → 正式作者名';
      aw.appendChild(l3);
      var mrow = document.createElement('div'); mrow.className = 'arow';
      var i1 = document.createElement('input'); i1.type = 'text'; i1.placeholder = 'Original（如 毎日健康生活 (ヘルシーマン)）'; i1.style.flex = '2';
      var i2 = document.createElement('input'); i2.type = 'text'; i2.placeholder = '正式名（如 ヘルシーマン）'; i2.style.flex = '2';
      var bok = document.createElement('button'); bok.className = 'tab'; bok.textContent = '保存';
      bok.onclick = function () {
        var a1 = normName(i1.value), a2 = normName(i2.value);
        if (!a1) { hint('原始写法不能为空'); return; }
        var m = {}; m[a1] = a2;
        saveAliasMap(m, function () { renderShelf(); closeModal(); openSettings(); });
      };
      mrow.appendChild(i1); mrow.appendChild(i2); mrow.appendChild(bok);
      aw.appendChild(mrow);
    }
    renderAliasBox();

    var foot = document.createElement('div'); foot.id = 'mfoot'; box.appendChild(foot);
    var reset = document.createElement('button'); reset.className = 'btn ghost'; reset.textContent = '恢复默认'; reset.style.marginRight = 'auto';
    var close = document.createElement('button'); close.className = 'btn'; close.textContent = '完成';
    foot.appendChild(reset); foot.appendChild(close);
    reset.onclick = function () { SET = Object.assign({}, SET_DEFAULT); applySettings(); closeModal(); openSettings(); };
    close.onclick = closeModal;
  });
}
