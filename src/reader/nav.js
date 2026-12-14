// 阅读器的翻页与阅读环境: 上下页/上下话 / 阅读主题对话框 / 背景视差
// 还带着 3 个阅读器小工具: cur(当前话) / pages(当前话的页列表) / clamp(页码夹取)
//
// 从 core.js 的 IIFE 闭包里搬出来的(渐进式重构 · 阅读器域第 6 批)。
// bgParRaf(视差 rAF 句柄)只在 bgParallax 里用, 一起搬走。

import { S } from '../app/state.js';
import { isBigPlat } from '../library/store.js';
import { chStep, renderChapters } from '../reader/panel.js';
import { render, stripJump, animateScrollX, maybePromoteNext } from '../reader/render.js';
import { comic } from '../reader/state.js';
import { applyReaderTheme, spreads, spreadIndex, saveReaderDefaults, applyImgFilter, applyEdgeFx, updateEdgeFxDynamic, fxDef } from '../reader/view.js';
import { pageList, chLabel, nOf } from '../shared/chapter.js';
import { enc } from '../shared/text.js';
import { showModal, closeModal, hint } from '../shared/ui.js';

let bgParRaf = 0;   // 背景视差的 rAF 句柄(只在 bgParallax 里用)

export function cur() { return comic ? comic.chapters[S.ci] : null; }
export function clamp() { var n = pages().length; if (!n) { S.pi = 0; return; } if (S.pi < 0) S.pi = 0; if (S.pi > n - 1) S.pi = n - 1; }
export function bgParallax(y) {
  if (!BG_PARALLAX) return;   // 视差强度(0=关: 用户反馈滚起来看晕了)
  if (!document.body.classList.contains('bgimg')) return;
  if (bgParRaf) return;
  bgParRaf = requestAnimationFrame(function () {
    bgParRaf = 0;
    var py = parseFloat(localStorage.getItem('bgPosY') || '50');
    document.body.style.backgroundPositionY = 'calc(' + py + '% + ' + Math.round(y * 0.18) + 'px)';
  });
}
export function pages() {
  // comic 可能已被关闭（回到书架、切书），这里不能直接摸 comic.chapters
  if (!comic || !comic.chapters) return [];
  return pageList(comic, comic.chapters[S.ci]);
}
export function openThemeDialog() {
  showModal(function (box) {
    var h = document.createElement("h3"); h.textContent = "阅读设置"; box.appendChild(h);
    var sub = document.createElement("div"); sub.className = "sub";
    sub.textContent = "预设是整套换肤（画面 + 侧栏 + 工具栏 + 按钮，每种都带纹理）；亮度调的是画面背景（图片本身亮度不变），工具栏和侧栏始终清晰。";
    box.appendChild(sub);
    var sw = document.createElement("div"); sw.id = "rtswatch"; box.appendChild(sw);
    THEMES.forEach(function (t) {
      var b2 = document.createElement("button");
      b2.textContent = t[1];
      b2.style.background = t[2]; b2.style.color = t[3];
      b2.className = (S.theme === t[0]) ? "on" : "";
      b2.onclick = function () {
        S.theme = t[0]; applyReaderTheme(); saveReaderDefaults();   // 配色也要落盘，否则下次进来又是默认
        Array.prototype.forEach.call(sw.children, function (x) { x.className = (x === b2) ? "on" : ""; });
      };
      sw.appendChild(b2);
    });
    var lb = document.createElement("label"); lb.textContent = "画面背景亮度（图片本身不变）"; box.appendChild(lb);
    var rg = document.createElement("input"); rg.type = "range"; rg.min = "10"; rg.max = "100"; rg.step = "5";
    rg.value = String(Math.round(((typeof S.bright === "number") ? S.bright : 1) * 100));
    var val = document.createElement("div"); val.className = "stat"; val.textContent = rg.value + "%";
    var brightTimer = 0;
    rg.oninput = function () {
      S.bright = Number(rg.value) / 100; val.textContent = rg.value + "%"; applyReaderTheme();
      if (brightTimer) clearTimeout(brightTimer);
      brightTimer = setTimeout(function () { brightTimer = 0; saveReaderDefaults(); }, 400);   // 拖动时防抖，别每像素写一次盘
    };
    box.appendChild(rg); box.appendChild(val);

    // ---- 图片调色：13 条滑杆，两列排布（替代原来的"5 档锐化 + 一键风格"）----
    var fx = S.imgfx || {};
    var FX_GROUPS = [
      ["基础", [["bright", "亮度", 0, 200, 100], ["contrast", "对比度", 0, 200, 100], ["saturate", "饱和度", 0, 200, 100], ["warmth", "色温", -100, 100, 0], ["tint", "色调", -100, 100, 0]]],
      ["细节", [["sharpen", "锐化", 0, 100, 0], ["clarity", "清晰度", 0, 100, 0], ["denoise", "降噪", 0, 100, 0]]],
      ["明暗", [["highlights", "高光", -100, 100, 0], ["shadows", "阴影", -100, 100, 0], ["curve", "曲线", -100, 100, 0]]],
      ["风格", [["fade", "褪色", 0, 100, 0], ["grain", "颗粒", 0, 100, 0], ["noise", "杂色", 0, 100, 0]]]
    ];
    // ---- 一键风格：把常用组合打包，点一下套用（滑杆会跟着动，还能继续微调）----
    var STYLES = [
      ["原图", "全部归零", {}],
      ["高清", "网图提脆（默认推荐）", { contrast: 106, saturate: 108, sharpen: 45, clarity: 22 }],
      ["柔和", "降对比降饱和，久看不累", { contrast: 96, saturate: 90, sharpen: 12, denoise: 16 }],
      ["浓烈", "对比饱和一起拉", { contrast: 112, saturate: 122, sharpen: 55, clarity: 30 }],
      ["线稿", "黑白稿去灰提黑", { contrast: 132, bright: 106, saturate: 88, sharpen: 30 }]
    ];
    var lbSty2 = document.createElement("label"); lbSty2.textContent = "一键风格"; box.appendChild(lbSty2);
    var swSty2 = document.createElement("div");
    swSty2.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 4px";
    box.appendChild(swSty2);

    var fxSliders = {};        // k -> { rg, vv, dv }，"恢复默认"要同步它们
    var fxSaveTimer = 0;
    var fxSave = function () {
      if (fxSaveTimer) clearTimeout(fxSaveTimer);
      fxSaveTimer = setTimeout(function () { fxSaveTimer = 0; saveReaderDefaults(); }, 400);
    };
    var setFx = function (k, v) {
      S.imgfx = S.imgfx || {};
      S.imgfx[k] = v;
      applyImgFilter(); fxSave();
    };
    // ---- 滑杆全部收进折叠栏（默认收起，只留上面的 5 个预设）----
    var fxFoldHead = document.createElement("div");
    fxFoldHead.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;padding:8px 0 6px;font-size:12.5px;font-weight:600;opacity:.85";
    var fxFoldArrow = document.createElement("span");
    fxFoldArrow.textContent = "▸";
    fxFoldArrow.style.cssText = "display:inline-block;transition:transform .15s";
    var fxFoldTxt = document.createElement("span");
    fxFoldTxt.textContent = "手动微调（14 项）";
    fxFoldHead.appendChild(fxFoldArrow); fxFoldHead.appendChild(fxFoldTxt);
    box.appendChild(fxFoldHead);
    var fxFoldBody = document.createElement("div");
    fxFoldBody.style.cssText = "display:grid;grid-template-rows:0fr;overflow:hidden;transition:grid-template-rows .22s ease";
    var fxFoldInner = document.createElement("div");
    fxFoldInner.style.cssText = "overflow:hidden;min-height:0;padding-left:4px";
    fxFoldBody.appendChild(fxFoldInner);
    box.appendChild(fxFoldBody);
    fxFoldHead.onclick = function () {
      var open = fxFoldBody.style.gridTemplateRows === "1fr";
      fxFoldBody.style.gridTemplateRows = open ? "0fr" : "1fr";
      fxFoldArrow.style.transform = open ? "" : "rotate(90deg)";
      __foldSet("fx", !open);
    };
    // 上次是什么状态就恢复什么（默认收起）
    if (__foldGet("fx", false)) {
      fxFoldBody.style.transition = "none";
      fxFoldBody.style.gridTemplateRows = "1fr";
      fxFoldArrow.style.transform = "rotate(90deg)";
      requestAnimationFrame(function () { fxFoldBody.style.transition = "grid-template-rows .22s ease"; });
    }

    FX_GROUPS.forEach(function (g) {
      var h = document.createElement("div");
      h.textContent = g[0];
      h.style.cssText = "margin:10px 0 4px;font-size:12px;font-weight:600;opacity:.75;letter-spacing:.5px";
      fxFoldInner.appendChild(h);
      var wrap = document.createElement("div");
      wrap.style.cssText = "display:flex;flex-wrap:wrap;gap:6px 14px";
      fxFoldInner.appendChild(wrap);
      g[1].forEach(function (it) {
        var k = it[0], name = it[1], lo = it[2], hi = it[3], dv = it[4];
        var cell = document.createElement("div");
        cell.style.cssText = "flex:1 1 calc(50% - 14px);min-width:150px;display:flex;align-items:center;gap:6px";
        var lb = document.createElement("span");
        lb.textContent = name;
        lb.style.cssText = "font-size:12px;opacity:.85;white-space:nowrap;width:44px";
        var rg = document.createElement("input");
        rg.type = "range"; rg.min = String(lo); rg.max = String(hi); rg.step = "1";
        rg.value = String((typeof fx[k] === "number") ? fx[k] : dv);
        rg.style.cssText = "flex:1 1 auto;min-width:50px";
        rg.title = name + "：双击滑杆恢复默认 " + dv;
        var vv = document.createElement("span");
        vv.className = "stat";
        vv.style.cssText = "font-size:12px;min-width:34px;text-align:right";
        vv.textContent = rg.value;
        rg.oninput = function () { vv.textContent = rg.value; setFx(k, Number(rg.value)); };
        rg.ondblclick = function () { rg.value = String(dv); vv.textContent = String(dv); setFx(k, dv); };
        fxSliders[k] = { rg: rg, vv: vv, dv: dv };
        cell.appendChild(lb); cell.appendChild(rg); cell.appendChild(vv);
        wrap.appendChild(cell);
      });
    });
    // 预设按钮（此时 fxSliders 已建好，可以同步滑杆位置）
    STYLES.forEach(function (st) {
      var b = document.createElement("button");
      b.className = "btn ghost";
      b.textContent = st[0];
      b.title = st[1];
      b.style.cssText = "padding:3px 10px;font-size:12px";
      b.onclick = function () {
        var base = fxDef();
        Object.keys(st[2]).forEach(function (k) { base[k] = st[2][k]; });
        S.imgfx = base;
        applyImgFilter();
        Object.keys(fxSliders).forEach(function (k) {
          var sl = fxSliders[k];
          sl.rg.value = String(base[k]);
          sl.vv.textContent = String(base[k]);
        });
        saveReaderDefaults();
        hint("已套用风格：" + st[0]);
      };
      swSty2.appendChild(b);
    });

    // ---- 防剧透：横排两侧渐变毛玻璃 ----
    var ef = S.edgefx || {};
    var sepEf = document.createElement("div");
    sepEf.style.cssText = "margin:14px 0 6px;font-size:12px;font-weight:600;opacity:.75;letter-spacing:.5px";
    // ---- 防剧透：折进自己的折叠栏 ----
    var efFoldHead = document.createElement("div");
    efFoldHead.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;padding:10px 0 6px;font-size:12.5px;font-weight:600;opacity:.85;border-top:1px solid var(--border);margin-top:10px";
    var efFoldArrow = document.createElement("span");
    efFoldArrow.textContent = "▸";
    efFoldArrow.style.cssText = "display:inline-block;transition:transform .18s";
    var efFoldTxt = document.createElement("span");
    efFoldTxt.textContent = "防剧透（仅横排）";
    efFoldHead.appendChild(efFoldArrow); efFoldHead.appendChild(efFoldTxt);
    box.appendChild(efFoldHead);
    var efBody = document.createElement("div");
    efBody.style.cssText = "display:grid;grid-template-rows:0fr;overflow:hidden;transition:grid-template-rows .22s ease";
    var efBodyInner = document.createElement("div");
    efBodyInner.style.cssText = "overflow:hidden;min-height:0";
    efBody.appendChild(efBodyInner);
    box.appendChild(efBody);
    var efOpen = false;
    function setEfOpen(v, silent) {
      efOpen = v;
      efBody.style.transition = silent ? "none" : "grid-template-rows .22s ease";
      efBody.style.gridTemplateRows = v ? "1fr" : "0fr";
      efFoldArrow.style.transform = v ? "rotate(90deg)" : "";
      if (silent) requestAnimationFrame(function () { efBody.style.transition = "grid-template-rows .22s ease"; });
      else __foldSet("ef", v);
    }
    if (__foldGet("ef", false)) setEfOpen(true, true);
    efFoldHead.onclick = function () { setEfOpen(!efOpen); };
    efBodyInner.appendChild(sepEf);
    var efNote = document.createElement("div");
    efNote.className = "sub";
    efNote.style.cssText = "margin-bottom:8px";
    efNote.textContent = "横排两侧会渐变模糊变暗，只看清中间那一页。自动挡会跟随当前页的宽度，并在首尾两端关掉没有内容那一侧。";
    efBodyInner.appendChild(efNote);

    var efSaveT = 0;
    var efSave = function () {
      if (efSaveT) clearTimeout(efSaveT);
      efSaveT = setTimeout(function () { efSaveT = 0; saveReaderDefaults(); }, 300);
    };
    var setEf = function (k, v) {
      S.edgefx = S.edgefx || {};
      S.edgefx[k] = v;
      applyEdgeFx();
      refreshEfUI();
      efSave();
    };
    // 一组三态按钮
    var mkSeg = function (opts, cur, onPick) {
      var row = document.createElement("div");
      row.style.cssText = "display:flex;gap:4px";
      opts.forEach(function (o) {
        var b = document.createElement("button");
        b.className = "btn ghost" + (o.v === cur ? " on" : "");
        b.textContent = o.t;
        b.title = o.d || "";
        b.style.cssText = "padding:3px 10px;font-size:12px";
        b.setAttribute("data-v", o.v);
        if (o.v === cur) b.style.background = "var(--accent, #2f6df6)", b.style.color = "#fff", b.style.borderColor = "transparent";
        b.onclick = function () { onPick(o.v); };
        row.appendChild(b);
      });
      row.__set = function (v) {
        Array.prototype.forEach.call(row.children, function (b) {
          var on = b.getAttribute("data-v") === v;
          b.style.background = on ? "var(--accent, #2f6df6)" : "";
          b.style.color = on ? "#fff" : "";
          b.style.borderColor = on ? "transparent" : "";
        });
      };
      return row;
    };
    var mkRow = function (label, control) {
      var row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:10px;margin:6px 0";
      var lb = document.createElement("span");
      lb.textContent = label;
      lb.style.cssText = "font-size:12.5px;opacity:.85;width:64px;flex:0 0 auto";
      row.appendChild(lb); row.appendChild(control);
      return row;
    };

    var modeSeg = mkSeg([
      { v: "auto", t: "自动", d: "清晰区跟随当前页宽度；左右按位置自动开关（到头那一侧不糊）" },
      { v: "manual", t: "手动", d: "清晰区用下面的滑杆；左右可以各自设成自动/开/关" }
    ], ef.mode || "auto", function (v) { setEf("mode", v); });
    efBodyInner.appendChild(mkRow("模式", modeSeg));

    // 左右两行的容器：自动挡只有「跟随 / 关」两档，
    // 手动挡才给「自动 / 开 / 关」三档 —— 自动挡下"始终开"没意义
    // （第一页左边本来没内容，强制开就是糊着空的）。
    var leftRow = document.createElement("div");
    var rightRow = document.createElement("div");
    efBodyInner.appendChild(leftRow); efBodyInner.appendChild(rightRow);
    var leftSeg = null, rightSeg = null;

    function buildSideRows() {
      var isAuto = ((S.edgefx && S.edgefx.mode) || "auto") !== "manual";
      var optsL = isAuto
        ? [{ v: "auto", t: "跟随", d: "非最左端时开启" }, { v: "off", t: "关", d: "始终关闭" }]
        : [{ v: "auto", t: "自动", d: "非最左端时开启" }, { v: "on", t: "开", d: "始终开启" }, { v: "off", t: "关", d: "始终关闭" }];
      var optsR = isAuto
        ? [{ v: "auto", t: "跟随", d: "非最右端时开启" }, { v: "off", t: "关", d: "始终关闭" }]
        : [{ v: "auto", t: "自动", d: "非最右端时开启" }, { v: "on", t: "开", d: "始终开启" }, { v: "off", t: "关", d: "始终关闭" }];
      var curL = (S.edgefx && S.edgefx.left) || "auto";
      var curR = (S.edgefx && S.edgefx.right) || "auto";
      // 自动挡下若存着"开"，显示成"跟随"（切回手动时才看得到"开"）
      if (isAuto && curL === "on") curL = "auto";
      if (isAuto && curR === "on") curR = "auto";
      leftRow.innerHTML = ""; rightRow.innerHTML = "";
      leftSeg = mkSeg(optsL, curL, function (v) { setEf("left", v); });
      rightSeg = mkSeg(optsR, curR, function (v) { setEf("right", v); });
      leftRow.appendChild(mkRow("左侧", leftSeg));
      rightRow.appendChild(mkRow("右侧", rightSeg));
    }
    buildSideRows();
    // 模式一变就重建左右两行
    var _origSetEf = setEf;
    setEf = function (k, v) {
      _origSetEf(k, v);
      if (k === "mode") buildSideRows();
    };

    // 三条滑杆
    var efWrap = document.createElement("div");
    efWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:6px";
    efBodyInner.appendChild(efWrap);
    var efSliders = {};
    [["clear", "清晰区", 30, 90, 50, "%"], ["blur", "模糊强度", 0, 30, 12, "px"], ["dim", "边缘压暗", 0, 80, 28, "%"], ["speed", "切换速度", 0, 400, 120, "ms"]].forEach(function (it) {
      var k = it[0], name = it[1], lo = it[2], hi = it[3], dv = it[4], unit = it[5];
      var cell = document.createElement("div");
      cell.style.cssText = "flex:1 1 calc(50% - 14px);min-width:150px;display:flex;align-items:center;gap:6px";
      var lb = document.createElement("span");
      lb.textContent = name;
      lb.style.cssText = "font-size:12px;opacity:.85;white-space:nowrap;width:52px";
      var rg = document.createElement("input");
      rg.type = "range"; rg.min = String(lo); rg.max = String(hi);
      rg.step = (k === "speed") ? "10" : "1";
      rg.value = String((typeof ef[k] === "number") ? ef[k] : dv);
      rg.style.cssText = "flex:1 1 auto;min-width:50px";
      rg.title = (k === "speed")
        ? "换页时模糊边界收放的过渡时长：0 最干脆，400 最柔和。双击恢复 " + dv + unit
        : name + "：双击恢复默认 " + dv + unit;
      var vv = document.createElement("span");
      vv.className = "stat";
      vv.style.cssText = "font-size:12px;min-width:" + (k === "speed" ? "52px" : "42px") + ";text-align:right";
      vv.textContent = rg.value + unit;
      rg.oninput = function () { vv.textContent = rg.value + unit; setEf(k, Number(rg.value)); };
      rg.ondblclick = function () { rg.value = String(dv); vv.textContent = dv + unit; setEf(k, dv); };
      cell.appendChild(lb); cell.appendChild(rg); cell.appendChild(vv);
      efWrap.appendChild(cell);
      efSliders[k] = { rg: rg, vv: vv, dv: dv, unit: unit };
    });

    // 过渡开关
    var smoothLab = document.createElement("label");
    smoothLab.className = "chk";
    smoothLab.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12.5px;margin-top:8px";
    var smoothCb = document.createElement("input");
    smoothCb.type = "checkbox";
    smoothCb.checked = (ef.smooth !== 0);
    smoothCb.onchange = function () { setEf("smooth", smoothCb.checked ? 1 : 0); };
    smoothLab.appendChild(smoothCb);
    smoothLab.appendChild(document.createTextNode("切页时渐变平滑过渡（0.2 秒）"));
    efBodyInner.appendChild(smoothLab);

    // ---- 自动翻页间隔（横排用）----
    var apRow2 = document.createElement("div");
    apRow2.style.cssText = "display:flex;align-items:center;gap:10px;margin:10px 0 2px";
    var apLb2 = document.createElement("span");
    apLb2.textContent = "翻页间隔";
    apLb2.style.cssText = "font-size:12.5px;opacity:.85;width:64px;flex:0 0 auto";
    var apRg2 = document.createElement("input");
    apRg2.type = "range"; apRg2.min = "0"; apRg2.max = "60"; apRg2.step = "1";
    apRg2.id = "apRgReader";
    apRg2.value = String((typeof S.autoplay === "number") ? S.autoplay : 0);
    apRg2.style.cssText = "flex:1 1 auto;min-width:80px";
    apRg2.title = "自动翻页的间隔：点工具栏「自动翻页」或在阅读器里按鼠标前进键后，每隔这么多秒翻一页；0 表示关闭（按前进键时会先提示你设间隔）";
    var apVv2 = document.createElement("span");
    apVv2.className = "stat";
    apVv2.style.cssText = "font-size:12px;min-width:46px;text-align:right";
    function apText2() { return apRg2.value === "0" ? "关闭" : apRg2.value + " 秒"; }
    apVv2.textContent = apText2();
    apRg2.oninput = function () {
      S.autoplay = Number(apRg2.value) || 0;
      apVv2.textContent = apText2();
      saveReaderDefaults();
    };
    apRow2.appendChild(apLb2); apRow2.appendChild(apRg2); apRow2.appendChild(apVv2);
    box.appendChild(apRow2);
    var apHint2 = document.createElement("div");
    apHint2.className = "sub";
    apHint2.textContent = "点工具栏「自动翻页」开始，或在阅读器里按鼠标前进键开始；按此间隔翻页（单页/长条/横排都行），翻到本话最后一页自动停止。自动阅读开着时按鼠标后退键只会停掉自动，不会退回书架；停了以后再按后退才退回书架。";
    apHint2.style.cssText = "margin:2px 0 0 74px";
    box.appendChild(apHint2);

    // 自动挡下清晰区滑杆置灰 + 显示「跟随图片」
    function refreshEfUI() {
      var m = (S.edgefx && S.edgefx.mode === "manual") ? "manual" : "auto";
      var s1 = efSliders.clear;
      if (s1) {
        s1.rg.disabled = (m === "auto");
        s1.rg.style.opacity = (m === "auto") ? ".45" : "";
        s1.vv.textContent = (m === "auto") ? "跟随图片" : (s1.rg.value + "%");
        s1.vv.style.opacity = (m === "auto") ? ".5" : "";
      }
      if (modeSeg.__set) modeSeg.__set(S.edgefx && S.edgefx.mode || "auto");
      if (leftSeg.__set) leftSeg.__set(S.edgefx && S.edgefx.left || "auto");
      if (rightSeg.__set) rightSeg.__set(S.edgefx && S.edgefx.right || "auto");
    }
    refreshEfUI();

    var fxFootRow = document.createElement("div");
    fxFootRow.style.cssText = "display:flex;align-items:center;gap:10px;margin:10px 0 2px";
    var resetFx = document.createElement("button");
    resetFx.className = "btn ghost";
    resetFx.textContent = "恢复默认";
    resetFx.title = "把上面 13 项全部恢复默认（亮度/对比/饱和 = 100%，其余 = 0）";
    resetFx.onclick = function () {
      S.imgfx = fxDef();
      applyImgFilter();
      S.edgefx = { left: 1, right: 1, clear: 50, blur: 12, dim: 28 };
      applyEdgeFx();
      Object.keys(efSliders).forEach(function (k) {
        var el = efSliders[k];
        if (el && el.type === "checkbox") el.checked = true;
      });
      if (efWrap) {
        Array.prototype.forEach.call(efWrap.querySelectorAll("input[type=range]"), function (r) {
          var d = { clear: 50, blur: 12, dim: 28 };
          var lb = r.parentElement.querySelector("span");
          var key = { "清晰区": "clear", "模糊强度": "blur", "边缘压暗": "dim" }[lb ? lb.textContent : ""];
          if (key) { r.value = String(d[key]); var vv = r.parentElement.querySelector(".stat"); if (vv) vv.textContent = String(d[key]) + (key === "blur" ? "px" : "%"); }
        });
      }
      Object.keys(fxSliders).forEach(function (k) {
        var s = fxSliders[k];
        s.rg.value = String(s.dv);
        s.vv.textContent = String(s.dv);
      });
      saveReaderDefaults();
      hint("调色已恢复默认");
    };
    fxFootRow.appendChild(resetFx);
    var tip = document.createElement("span");
    tip.className = "sub";
    tip.style.cssText = "opacity:.6;font-size:11.5px";
    tip.textContent = "双击任意滑杆 = 单项恢复默认";
    fxFootRow.appendChild(tip);
    box.appendChild(fxFootRow);

    var foot = document.createElement("div"); foot.id = "mfoot"; box.appendChild(foot);
    var done = document.createElement("button"); done.className = "btn"; done.textContent = "完成";
    done.onclick = closeModal; foot.appendChild(done);
  });
}
export function nextPage() {
  var n = pages().length;
  if (S.mode === "scroll") {
    var imgs = elStage.querySelectorAll(".scrollimg");
    if (S.prevRev) { if (S.pi - 1 >= 0) imgs[S.pi - 1].scrollIntoView({ behavior: "smooth", block: "start" }); else nextChapter(); return; }
    if (S.pi + 1 < imgs.length) imgs[S.pi + 1].scrollIntoView({ behavior: "smooth", block: "start" }); else nextChapter();
    return;
  }
  // 横向条带：按键走"一页"，到头直接进下一话（和滚轮一致）
  if (S.mode === "hscroll" || S.mode === "hspread") {
    if (stripJump(1)) { preloadNextChapter(); setTimeout(checkChBreak, 90); return; }
    if (elStage.querySelector(".chbreak")) {                  // 末尾有中割：逐页对齐预接页，走到头就转正/进下一话
      var nx3 = nextExtraCenterX();
      if (nx3 != null) { animateScrollX(nx3); setTimeout(checkChBreak, 90); return; }
      if (maybePromoteNext()) { resetChPreload(); try { renderChapters(); } catch (e) {} return; }
      resetChPreload(); nextChapter(); return;
    }
    resetChPreload(); nextChapter();
    return;
  }
  if (S.mode === "double" && !S.prevRev) { var sp = spreads(), k = spreadIndex(S.pi); if (k + 1 < sp.length) { S.pi = sp[k + 1][0]; render(); } else nextChapter(); return; }
  if (S.prevRev) { if (S.pi - 1 >= 0) { S.pi--; render(); } else nextChapter(); return; }   // 倒序: 往后翻 = 页码减小(到第一页再往后=下一话)
  if (S.pi + 1 < n) { S.pi++; render(); } else nextChapter();
}
export function prevPage() {
  var n = pages().length;
  if (S.mode === "scroll") {
    var imgs = elStage.querySelectorAll(".scrollimg");
    if (S.prevRev) { if (S.pi + 1 < imgs.length) imgs[S.pi + 1].scrollIntoView({ behavior: "smooth", block: "start" }); else prevChapter(true); return; }
    if (S.pi - 1 >= 0) imgs[S.pi - 1].scrollIntoView({ behavior: "smooth", block: "start" }); else prevChapter(true);
    return;
  }
  if (S.mode === "hscroll" || S.mode === "hspread") {
    if (!stripJump(-1)) { resetChPreload(); prevChapter(true); }
    return;
  }
  if (S.mode === "double" && !S.prevRev) { var sp = spreads(), k = spreadIndex(S.pi); if (k - 1 >= 0) { S.pi = sp[k - 1][0]; render(); } else prevChapter(true); return; }
  if (S.prevRev) { if (S.pi + 1 < n) { S.pi++; render(); } else prevChapter(true); return; }   // 倒序: 往回看 = 页码增大(到最后一页再往回=上一话)
  if (S.pi - 1 >= 0) { S.pi--; render(); } else prevChapter(true);
}
export function nextChapter() {
  if (!comic) return;
  var nx = chStep(1);
  if (nx >= 0) { S.ci = nx; S.pi = 0; render(); renderChapters(); hint(chLabel(cur())); }
  else hint(S.rev ? ("已经是最早的那一" + (comic && isBigPlat(comic.dir) ? "篇了" : "话了")) : ((comic && isBigPlat(comic.dir)) ? "已经是最后一篇了" : "已经是最后一话了"));
}
export function prevChapter(atEnd) {
  if (!comic) return;
  var pv = chStep(-1);
  if (pv >= 0) {
    S.ci = pv;
    var n = nOf(comic.chapters[S.ci]);
    S.pi = atEnd ? Math.max(0, n - 1) : 0;
    render(); renderChapters(); hint(chLabel(cur()));
  } else hint(S.rev ? ("已经是最新的一" + (comic && isBigPlat(comic.dir) ? "篇了" : "话了")) : ((comic && isBigPlat(comic.dir)) ? "已经是第一篇了" : "已经是第一话了"));
}

// ---- 由 core 注入 ----
let BG_PARALLAX, THEMES, elStage;

/* ---------- 横向模式的滚轮：连续滚动 ----------
   横排要的是"像长条一样一路划过去"，不是一页一格的分页器：
   deltaY 直接换成 scrollLeft 位移，不累积、不加冷却、不吸附。
   倍率 2.0 是因为鼠标一格只有 120px，而一页宽 500~800px，1:1 会慢得像卡住。
   触控板本来就有 deltaX，直通不拦。
   passive 必须显式 false，否则 preventDefault 无效（Chromium 对 wheel 默认 passive）。 */
const H_WHEEL_GAIN = 2.0;
let hWheelBound = false;

/* ---------- 章节中割 ----------
   横排把"下一话的开头"直接接在本话后面，中间插一条显示章节号的竖条。
   滚过这条竖条 = 换话（此时用户已经在看下一话的图了，切过去不会跳内容）。
   这样一话读完是"顺下去"，不是"卡在末尾再点一下"。 */
let chBreakLock = 0;
const CH_STEP = 12;         // 每话预接 12 页：转正后还要靠它接着往下读，转正时再补齐剩下的
const CH_LAND_PAGE = 1;     // 转正落点：第 2 页（0 基）。原来是第 4 页
const CH_KEEP_PREV = 3;     // 转正后保留上一话最后 3 页

function makeChapterBreak(idx) {
  var mk = document.createElement("div");
  mk.className = "chbreak";
  var arrow = document.createElement("span"); arrow.className = "cbt"; arrow.textContent = "▸";
  var name = document.createElement("span"); name.className = "cbn";
  try { name.textContent = chLabel(comic.chapters[idx]) || ("第 " + (idx + 1) + " 话"); } catch (e) { name.textContent = "下一话"; }
  mk.appendChild(arrow); mk.appendChild(name);
  return mk;
}

function appendNextChapterStrip(container) {
  if (!comic) return null;
  var chain = [];
  var cur = S.ci;
  var step = S.rev ? -1 : 1;
  var total = (comic.chapters || []).length;

  // 最多往后接 3 个章节：不足 4 页的短章节（番外/特典）也接上，继续找够 4 页的当落点
  for (var guard = 0; guard < 5; guard++) {
    var nx = cur + step;
    if (nx < 0 || nx >= total) break;
    var list = pageList(comic, comic.chapters[nx]) || [];
    if (!list.length) break;

    var mk = makeChapterBreak(nx);
    container.appendChild(mk);

    var n = Math.min(CH_STEP, list.length);
    var pages = [];
    for (var i = 0; i < n; i++) {
      var im = document.createElement("img");
      im.className = "pageimg hstripimg extra";
      im.setAttribute("data-x", String(i));
      im.setAttribute("data-ch", String(nx));
      im.loading = i < 4 ? "eager" : "lazy";
      im.decoding = "async";
      im.src = enc(list[i]);
      container.appendChild(im);
      pages.push(im);
    }
    chain.push({ idx: nx, count: list.length, marker: mk, pages: pages });

    if (list.length > CH_LAND_PAGE) break;   // 这一话有第 2 页 → 它就是落点，不再往后接
    cur = nx;                                // 否则继续接下一话
  }
  return chain.length ? { chain: chain } : null;
}
try { window.__stripAppendNext = appendNextChapterStrip; } catch (e) {}

/* 转正后补齐这一话剩下的页：预接只有 8 页，31 页的话后面 23 页得补上，不然滚到第 9 页就断了 */
function fillRestPages(container, chIdx, fromIdx) {
  if (!comic) return 0;
  var list = pageList(comic, comic.chapters[chIdx]) || [];
  var n = 0;
  for (var i = fromIdx; i < list.length; i++) {
    var im = document.createElement("img");
    im.className = "pageimg hstripimg";
    im.setAttribute("data-i", String(i));
    im.loading = "lazy";
    im.decoding = "async";
    im.src = enc(list[i]);
    container.appendChild(im);
    n++;
  }
  return n;
}
try { window.__stripFillRest = fillRestPages; } catch (e) {}

/* 中割区（预接页）也要逐页对齐：找"中心在当前视口中心右侧最近的 extra 页"，
   返回让那一页居中的 scrollLeft；没有就返回 null。
   不这么做的话，中割条那 150px 会让预接页停在半页上，看起来就是"没居中"。 */
function nextExtraCenterX() {
  var st = elStage.getBoundingClientRect();
  var cx = st.left + st.width / 2;
  var ims = elStage.querySelectorAll(".hstripimg.extra");
  var best = null, bestD = 1e9;
  for (var i = 0; i < ims.length; i++) {
    var a = ims[i].getBoundingClientRect();
    if (!a.width) continue;
    var c = a.left + a.width / 2;
    // 至少要"再往前半页"才算下一页 —— 否则当前居中那页会被当成最近目标，
    // 结果就是滚一格原地不动、再滚一格才跳（用户感觉"滚了没反应"）
    if (c <= cx + a.width * 0.5) continue;
    var d = c - cx;
    if (d < bestD) { bestD = d; best = a; }
  }
  if (!best) return null;
  return elStage.scrollLeft + Math.round((best.left + best.width / 2) - cx);
}

/* 中割什么时候算"过去"：交给 render.js 的 maybePromoteNext 判定 ——
   条件是「落点章节的第 4 页跑到视口中线上」，防重复与冷却也在那边。 */
function checkChBreak() {
  if (S.mode !== "hscroll" && S.mode !== "hspread") return;
  if (maybePromoteNext()) { resetChPreload(); try { renderChapters(); } catch (e) {} }
}

/* 预加载下一话的前几页：横排能一路滚进下一话，先把头几页解码好，切过去就是顺的。
   每话只预取一次（preloadedCh 记着），切话/换章时清掉。 */
let preloadedCh = -1;
export function resetChPreload() { preloadedCh = -1; }
function preloadNextChapter() {
  if (!comic) return;
  var nx = chStep(1);
  if (nx < 0) return;
  if (nx === preloadedCh) return;
  preloadedCh = nx;
  var list = pageList(comic, comic.chapters[nx]) || [];
  var n = Math.min(3, list.length);
  for (var i = 0; i < n; i++) {
    try { var im = new Image(); im.decoding = "async"; im.src = enc(list[i]); } catch (e) {}
  }
}

/* ---------- 横向滚轮：一格翻一页，而且是"滚过去"（动画），不是瞬移 ----------
   为什么不用 1:1 连续 + 事后吸附：那套用户实测"拉扯感又回来了"——
   吸附是第二段运动，方向和滚轮相反时最难受。这里一格直接滚到下一页中心，一次运动到位。 */
let hWheelAcc = 0;
let hWheelAt = 0;

function bindHScrollWheel() {
  if (hWheelBound || !elStage) return;
  hWheelBound = true;
  elStage.addEventListener("wheel", function (e) {
    if (S.zoom) return;                                    // 放大态交还原生
    if (S.mode !== "hscroll" && S.mode !== "hspread") return;
    if (!S.wheel) return;                                  // 关掉"滚轮翻页"就直通
    try { window.__stripScrollAt = Date.now(); } catch (e) {}   // 短章节兜底要用：确认用户真的在滚，而不是刚打开

    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;    // 触控板横滑直通
    e.preventDefault();
    var dy = (e.deltaMode === 1) ? e.deltaY * 16 : e.deltaY;   // 行滚动单位换算成像素
    hWheelAcc += dy;
    if (Math.abs(hWheelAcc) < 55) return;                     // 触控板小步也累积到能翻一页
    var dStep = hWheelAcc > 0 ? 1 : -1;
    hWheelAcc = 0;
    var nowW = Date.now();
    if (nowW - hWheelAt < 50) return;                         // 冷却 50ms：连滚更跟手
    hWheelAt = nowW;
    if (stripJump(dStep)) {
      preloadNextChapter();                                   // 顺手把下一话头几页解码好
      setTimeout(checkChBreak, 90);                           // 滚完这一格立刻判一次：到第 4 页就当场转正
      return;
    }
    // 到头了。如果末尾有中割（= 已经预渲染了下一话开头），就继续让画面往前滑，
    // 转正交给 checkChBreak —— 这样是"顺下去"，不是重建画布后跳过去。
    if (dStep > 0 && elStage.querySelector(".chbreak")) {
      var nx2 = nextExtraCenterX();
      if (nx2 != null && Math.abs(nx2 - elStage.scrollLeft) > 6) { animateScrollX(nx2); setTimeout(checkChBreak, 90); return; }
      // 目标点已经贴边（滚不动了）：继续走下面的转正/换话兜底，别原地空转
      // 预接页已经走到最后一个：先试着转正，转不了就直接进下一话（绝不卡在最右端）
      if (maybePromoteNext()) { resetChPreload(); try { renderChapters(); } catch (e) {} return; }
      resetChPreload(); nextChapter(); return;
    }
    resetChPreload();
    if (dStep > 0) nextChapter(); else prevChapter(true);
  }, { passive: false });

  // 滚动停下后看一眼中割有没有被滚过去（用 scroll 而不是 IO：中割不是 img）
  let chCheckTimer = 0;
  let ebRaf = 0;
  elStage.addEventListener("scroll", function () {
    if (S.mode !== "hscroll" && S.mode !== "hspread") return;
    try { window.__stripScrollAt = Date.now(); } catch (e) {}   // 触控板横滑/拖滚动条也走这里
    if (chCheckTimer) clearTimeout(chCheckTimer);
    chCheckTimer = setTimeout(function () { chCheckTimer = 0; checkChBreak(); }, 50);
    // 防剧透：清晰区跟随当前页宽度、左右按位置开关（用 rAF 合并成每帧最多一次）
    if (!ebRaf) ebRaf = requestAnimationFrame(function () {
      ebRaf = 0;
      try { updateEdgeFxDynamic(); } catch (e) {}
    });
  }, { passive: true });
}


/* ---------- 自动翻页 ----------
   逻辑和按方向键完全一样：每次调 stripJump(1)。
   间隔取自偏好 S.autoplay（秒，0=关闭）。
   到底了就停（不循环——看完一话还在自动滚会很怪）。 */
/* ---------- 折叠栏状态记忆 ----------
   纯界面状态，放 localStorage 就够：不需要主进程校验，也不用跟别的机器同步。 */
var FOLD_KEY = 'readerFoldState';
function __foldAll() {
  try { return JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function __foldGet(name, dv) {
  var o = __foldAll();
  return (typeof o[name] === 'boolean') ? o[name] : dv;
}
function __foldSet(name, v) {
  try { var o = __foldAll(); o[name] = !!v; localStorage.setItem(FOLD_KEY, JSON.stringify(o)); } catch (e) {}
}

var autoTimer = 0;
export function isAutoPlaying() { return !!autoTimer; }
export function stopAutoPlay() {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = 0; }
  S.autoplayOn = false;
  syncAutoBtn();
}
function syncAutoBtn() {
  var btn = document.getElementById("bauto");
  if (!btn) return;
  var on = !!autoTimer;
  btn.classList.toggle("on", on);
  btn.textContent = on ? "停止自动" : "自动翻页";
  btn.title = on
    ? ("正在自动翻页，间隔 " + (S.autoplay || 0) + " 秒。再点一次停止")
    : "自动翻页：按间隔自动往下翻一页，翻页动作与方向键完全相同";
}
export function startAutoPlay(sec) {
  stopAutoPlay();
  var n = Math.round(Number(sec) || 0);
  if (!(n >= 1)) { hint("先把「翻页间隔」设成大于 0 的秒数（阅读设置 → 防剧透下方）"); return; }
  S.autoplay = n;
  S.autoplayOn = true;
  autoTimer = setInterval(function () {
    if (S.mode === "hscroll" || S.mode === "hspread") {
      var ok = false;
      try { ok = stripJump(1); } catch (e) { ok = false; }
      if (!ok) { stopAutoPlay(); hint("已经是最后一页，自动翻页已停止"); }
      return;
    }
    // 单页 / 长条也支持: 走 nextPage(); 到本话最后一页就停, 不自动连着跳下一话
    var tot = 0;
    try { tot = pages().length; } catch (e) {}
    if (tot && S.pi >= tot - 1) { stopAutoPlay(); hint("已经是本话最后一页，自动翻页已停止"); return; }
    try { nextPage(); } catch (e) {}
  }, n * 1000);
  syncAutoBtn();
}
export function toggleAutoPlay() {
  if (autoTimer) stopAutoPlay();
  else startAutoPlay(S.autoplay || 0);
}

/* 有人介入就停：键盘、滚轮、点/触摸、切章节都算。
   不监听 scroll —— 自动翻页自己就在滚，监听它会刚启动就停。
   stripJump 不产生这些事件，所以不会误伤自己。 */
var autoStopBound = false;
export function bindAutoStopOnInteract() {
  if (autoStopBound) return;
  autoStopBound = true;
  var stop = function (ev) {
    if (!autoTimer) return;
    // 点「自动翻页」按钮本身不算介入：那个按钮有自己的开关逻辑，
    // 不排除的话 pointerdown 先停、click 又启，等于关不掉。
    var t = ev && ev.target;
    if (t && t.closest && t.closest("#bauto")) return;
    stopAutoPlay();
  };
  ["keydown", "wheel", "pointerdown", "touchstart"].forEach(function (ev) {
    try { document.addEventListener(ev, stop, { passive: true, capture: true }); } catch (e) {
      try { document.addEventListener(ev, stop, true); } catch (e2) {}
    }
  });
}

export function initReaderNav(ctx) {
  BG_PARALLAX = ctx.BG_PARALLAX; THEMES = ctx.THEMES; elStage = ctx.elStage;
  bindHScrollWheel();
  var autoBtn = document.getElementById("bauto");
  if (autoBtn) autoBtn.onclick = function () { toggleAutoPlay(); };
  bindAutoStopOnInteract();
}