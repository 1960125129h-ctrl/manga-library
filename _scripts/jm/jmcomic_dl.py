#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
jmcomic_dl.py —— 用 jmcomic 官方 Python API 直取禁漫图片

替代老链路：Chrome 调试端口 + 过 CF + 点「免等待」+ 关广告页 + 会话级验证码 OCR
         + 表单提交 + 收 <id>.zip + tar 解压。
新链路：curl_cffi(TLS 指纹) + 禁漫 APP/网页接口 + 图片直取 + 内置乱序解码 + 章节/图片多线程。

用法:
  python _scripts\jm\jmcomic_dl.py JM1452133
  python _scripts\jm\jmcomic_dl.py 1452133 427413 "https://18comic.vip/album/123456"
  python _scripts\jm\jmcomic_dl.py 1452133 --from 1 --to 20 --photo-workers 4 --image-workers 16
  python _scripts\jm\jmcomic_dl.py 1452133 --dry          # 只看章节表，不下载

输出:
  漫画\<书名>\第NN話\*.jpg|webp ，外加一行 __JSON__{...} 结果清单（给 Node 侧收尾）。
"""
import argparse
import json
import os
import re
import socket
import sys
import threading
import time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

IMG_EXTS = (".webp", ".jpg", ".jpeg", ".png", ".gif")
DEFAULT_LIB = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
PROXY_PORTS = (7890, 7891, 7897, 7892, 1080, 10808, 20171)


def log(msg):
    print(msg, flush=True)


# 图片级进度：before_photo 重置，after_image 累加，心跳线程读它报进度。
_PROGRESS = {"idx": 0, "done": 0, "total": 0}
_PROGRESS_LOCK = threading.Lock()


def port_open(port, host="127.0.0.1", timeout=0.25):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def find_proxy():
    for p in PROXY_PORTS:
        if port_open(p):
            return "http://127.0.0.1:%d" % p
    return None


def safe_name(s, limit=120):
    s = re.sub(r'[\\/:*?"<>|]', "_", str(s or "").strip())
    s = re.sub(r"[\s.]+$", "", s)
    return (s[:limit] or "未命名")


def lev(a, b):
    """编辑距离：用来把简/繁、全/半角造成的目录名差异认成同一本。"""
    if a == b:
        return 0
    la, lb = len(a), len(b)
    if not la:
        return lb
    if not lb:
        return la
    prev = list(range(lb + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[-1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


_BOOK_CACHE = {}


_VOL_RE = re.compile(r"[0-9０-９]+|[一二三四五六七八九十百千]+")


def _vol_key(s):
    """抽出书名里的数字标记，用来区分第 1 卷 / 第 2 卷这类同系列不同本。
    之前只看编辑距离：'〜世界 [DL版]' 和 '〜世界 ２[DL版]' 距离是 1，
    被当成同一本书，第 2 卷的内容直接覆盖到第 1 卷目录里。"""
    return tuple(_VOL_RE.findall(s or ""))


_LIB_ID_INDEX = {}


def lib_book_by_id(base, album_id):
    """album id -> 库内已有的书目录名。

    换通道之后站点给的书名会变（简/繁、全/半角都有），编辑距离认不出来，
    同一本会被拆成两个目录。id 不会变，library.json 里每条都记了 source.url，用它兜底。
    """
    key = str(album_id or "").strip()
    if not key:
        return None
    if not _LIB_ID_INDEX:
        try:
            with open(os.path.join(os.path.dirname(base), "library.json"), encoding="utf-8") as fp:
                data = json.load(fp)
            for k, v in (data.get("comics") or {}).items():
                url = str(((v or {}).get("source") or {}).get("url") or "")
                m = re.search(r"/(?:album|photo)/(\d+)", url)
                if m:
                    _LIB_ID_INDEX[m.group(1)] = k
        except Exception:
            pass
    hit = _LIB_ID_INDEX.get(key)
    if not hit:
        return None
    # 按 "漫画/" 前缀切，不能用 split("/", 1)：书名里本身可能带斜杠（如「送妻檔案 2/3」）
    prefix = os.path.basename(base.rstrip("\\/")) + "/"
    if not hit.startswith(prefix):
        return None
    name = hit[len(prefix):]
    return name if os.path.isdir(os.path.join(base, name)) else None


def resolve_book_name(base, title, album_id=None):
    """库里有同名（含简繁差异）目录就沿用，避免同一本被拆成两个目录。"""
    by_id = lib_book_by_id(base, album_id)
    if by_id:
        return by_id
    want = safe_name(title)
    key = (base, want)
    if key in _BOOK_CACHE:
        return _BOOK_CACHE[key]
    if os.path.isdir(os.path.join(base, want)):
        _BOOK_CACHE[key] = want
        return want
    try:
        cands = [d for d in os.listdir(base) if os.path.isdir(os.path.join(base, d))]
    except Exception:
        _BOOK_CACHE[key] = want
        return want
    best, bd = None, 999
    wantVol = _vol_key(want)
    for d in cands:
        if abs(len(d) - len(want)) > 2:
            continue
        # 数字标记不同 = 不同的一本（第 2 卷不能被并进第 1 卷）。
        # 宁可多建一个目录也不要并错——并错会覆盖内容。
        if _vol_key(d) != wantVol:
            continue
        dist = lev(d, want)
        if dist < bd:
            best, bd = d, dist
    if best and bd <= 2:
        log("[匹配] 沿用库里已有的目录: %s（新解析名: %s）" % (best, want))
        _BOOK_CACHE[key] = best
        return best
    _BOOK_CACHE[key] = want
    return want


def pick_ids(texts):
    """从任意文本里抠出 ID：JM1452133 / jm-1452133 / 纯数字 / album|photo 链接。
    注意：URL 里 18comic 的 "18" 也会被 \d+ 抓到，所以链接必须优先按 /album/<id> 取。"""
    out = []
    for t in texts:
        s = str(t)
        m = re.search(r"/(?:album|photo)/(\d+)", s, re.I)
        aid = m.group(1) if m else "".join(re.findall(r"\d+", s))
        if not aid:
            log("[跳过] 抓不到数字: %s" % s)
            continue
        if aid not in out:
            out.append(aid)
    return out


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("ids", nargs="+", help="专辑/单话 ID 或链接，可多个")
    ap.add_argument("--lib", default=DEFAULT_LIB)
    ap.add_argument("--cat", default="漫画")
    ap.add_argument("--from", dest="start", type=int, default=0)
    ap.add_argument("--to", dest="end", type=int, default=0)
    ap.add_argument("--photo-workers", type=int, default=4)
    ap.add_argument("--image-workers", type=int, default=16)
    ap.add_argument("--impl", default="api", choices=["api", "html"],
                    help="api=APP接口(/chapter)，html=网页接口(/photo)。2026-12-03 起网页端 403/域名 SSL 被掐，默认 api")
    ap.add_argument("--proxy", default="")
    ap.add_argument("--no-proxy", action="store_true")
    ap.add_argument("--suffix", default="", help="图片格式转换，如 .webp；留空=保留原格式")
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--verbose", action="store_true", help="打开 jmcomic 自身日志（排查图片下载失败用）")
    ap.add_argument("--json", default="")
    args = ap.parse_args()

    from jmcomic import (
        JmOption, JmModuleConfig, JmDownloader,
        MissingAlbumPhotoException, JmcomicException,
    )

    # 站点现在对默认域名 www.cdnutc.club 只回「空 images」：
    # 2026-12-03 实测 cdnutc.club 0/3 全空，cdngwc.club / cdnhjk.net 6/6 满页。
    # jmcomic 的 auto_update_domain 会把域名换成 cdnutc.club，正是空图的来源，
    # 所以这里关掉自动更新，改用实测能用的域名轮换（上游 2.7.13 走的是另一条路：
    # 空图下沉到响应校验后自动换域名重试）。
    API_DOMAINS = ["www.cdngwc.club", "www.cdnhjk.net", "www.cdngwc.net", "www.cdnutc.cc"]
    JmModuleConfig.FLAG_API_CLIENT_AUTO_UPDATE_DOMAIN = False

    base_dir = os.path.join(os.path.abspath(args.lib), args.cat)
    os.makedirs(base_dir, exist_ok=True)

    proxy = "" if args.no_proxy else (args.proxy or find_proxy())
    proxies = {"http": proxy, "https": proxy} if proxy else None

    # ---- 目录规则: 200 行就能对齐现有库结构 漫画\<书名>\第NN話\ ----
    JmModuleConfig.AFIELD_ADVICE["folder"] = (
        lambda album: resolve_book_name(base_dir, album.name, getattr(album, "album_id", None))
    )
    JmModuleConfig.PFIELD_ADVICE["folder"] = lambda photo: "第%02d話" % max(1, photo.album_index or 1)

    def build_option(impl_name, api_domain=None):
        """按通道名造 option。
        换通道重试必须新建：client 是绑在 option 上的，复用旧 option 等于还在旧通道里。
        api_domain 指定本次只用哪个 API 域名（空/多域名时 jmcomic 自己轮询）。"""
        dom = []
        if impl_name == "api":
            dom = [api_domain] if api_domain else list(API_DOMAINS)
        return JmOption.construct({
            "log": bool(args.verbose),
            "dir_rule": {"rule": "Bd/Afolder/Pfolder", "base_dir": base_dir},
            "client": {
                "impl": impl_name,
                "retry_times": 5,
                "domain": dom,
                "postman": {
                    "type": "curl_cffi",
                    "meta_data": {
                        "impersonate": "chrome",
                        "headers": None,
                        "proxies": proxies,
                        # 代理(Clash 之类)会做 TLS 中间人，curl_cffi 的 chrome 指纹 + 代理证书链
                        # 经常对不上，报 "curl: (77) error adding CA certificates"。关掉校验绕开。
                        "verify": False,
                        # 不给 timeout，curl_cffi 遇到半死的连接会一直挂着：
                        # 表现就是「一张图下不动、整本不动、心跳一直刷解析中」。
                        "timeout": 25,
                    },
                },
            },
            "download": {
                "cache": True,
                "image": {"decode": True, "suffix": (args.suffix or None)},
                "threading": {"image": max(1, args.image_workers), "photo": max(1, args.photo_workers)},
            },
        })

    option = build_option(args.impl)
    log("[配置] 库=%s | 客户端=%s | 代理=%s | 章节并发=%d 图片并发=%d"
        % (base_dir, args.impl, proxy or "直连", args.photo_workers, args.image_workers))

    def photo_dir(album, idx):
        """自己按目录规则算话目录，不依赖 jmcomic 内部 save_path 状态。
        书名走 resolve_book_name，保证与 dir_rule 写盘的位置一致（含简繁匹配）。"""
        name = resolve_book_name(base_dir, album.name, getattr(album, "album_id", None))
        return os.path.join(base_dir, name, "第%02d話" % max(1, int(idx or 1)))

    def count_images(d):
        if not d or not os.path.isdir(d):
            return 0
        return len([f for f in os.listdir(d) if f.lower().endswith(IMG_EXTS)])

    def album_empty(album, downloader):
        """这本的每一话页列表都是空的 → 判定成「接口返回了空 images」。
        只要有任意一话拿到页名，就不算通道问题，按正常流程走。"""
        try:
            photos = list(album)
        except Exception:
            return False
        if not photos:
            return False
        try:
            return all(len(p) == 0 for p in photos)
        except Exception:
            return False

    class RangeDownloader(JmDownloader):
        """区间过滤：在 album 层裁掉不下载的话（不在 photo 层逐个发请求）。"""

        def before_album(self, album):
            # 必须走父类：父类在这里 download_success_dict.setdefault(album, {})，
            # 漏掉它会让 after_image 里 self.download_success_dict[album] 直接 KeyError，
            # 每张图下完都被记成「图片下载失败」。
            super().before_album(album)
            self.empty_photos = []   # 页列表为空的话（APP 接口返回空 images 时的唯一证据）
            if args.start or args.end:
                keep = []
                for e in getattr(album, "episode_list", []) or []:
                    try:
                        idx = int(e[1])
                    except Exception:
                        idx = 0
                    if args.start and idx < args.start:
                        continue
                    if args.end and idx > args.end:
                        continue
                    keep.append(e)
                album.episode_list = keep
                log("  [区间] 只下 %s..%s，共 %d 话" % (args.start or 1, args.end or "末", len(keep)))

        def before_photo(self, photo):
            # 同上：父类在这里登记 download_success_dict[album][photo]。
            super().before_photo(photo)
            idx = max(1, photo.album_index or 1)
            # 进话之前先看目录里已经有几张：已有全部就明说"跳过"，
            # 别像以前那样一声不吭让 jmcomic 的 cache 静默过一遍（用户会以为卡死）
            try:
                al = getattr(photo, "from_album", None) or album_ref[0]
                have = count_images(photo_dir(al, idx))
            except Exception:
                have = 0
            try:
                pages = len(photo)
            except Exception:
                pages = 0
            try:
                meta_pages = int(getattr(photo, "page_count", 0) or 0)
            except Exception:
                meta_pages = 0
            # pages=0 但 meta_pages>0 = 接口给了空 images，不是这本真的没图。
            # 这两种必须分开显示，否则日志上看起来完全一样。
            total = pages or meta_pages
            if pages == 0 and meta_pages:
                log("  !!  第%02d話 页列表为空（接口返回空 images；专辑元数据 %d 页）" % (idx, meta_pages))
            with _PROGRESS_LOCK:
                _PROGRESS.update(idx=idx, done=0, total=total)
            if total and have >= total:
                log("  ==  第%02d話 已存在 %d/%d 张，跳过" % (idx, have, total))
            else:
                log("  -> 第%02d話 开始（已有 %d 张%s）" % (idx, have, ("，共 %d 页" % total) if total else ""))

        def after_image(self, image, img_save_path):
            # 兜底登记：即便别的钩子被覆盖漏了 super()，这里也不会再 KeyError
            photo = getattr(image, "from_photo", None)
            al = getattr(photo, "from_album", None) if photo is not None else None
            if al is not None:
                self.download_success_dict.setdefault(al, {})
                self.download_success_dict[al].setdefault(photo, [])
            with _PROGRESS_LOCK:
                _PROGRESS["done"] += 1
            super().after_image(image, img_save_path)

        def after_photo(self, photo):
            super().after_photo(photo)
            idx = max(1, photo.album_index or 1)
            try:
                if len(photo) == 0:
                    # 页列表为空：jmcomic 不报错、图片迭代 0 次就直接到这里，
                    # 不记下来的话整本会被当成「下完了 0 张」，上层完全看不出异常。
                    if not hasattr(self, "empty_photos"):
                        self.empty_photos = []
                    self.empty_photos.append(photo.photo_id)
            except Exception:
                pass
            try:
                al = getattr(photo, "from_album", None) or album_ref[0]
                n = count_images(photo_dir(al, idx))
            except Exception:
                n = -1
            log("  <- 第%02d話 完成 %s 张" % (idx, n if n >= 0 else "?"))

    album_ref = [None]   # 供 after_photo 取书名（单话下载时 photo.from_album 可能为空）
    result = {"lib": os.path.abspath(args.lib), "cat": args.cat, "proxy": proxy or "", "albums": [], "failed": {}}

    for aid in pick_ids(args.ids):
        log("")
        log("[专辑] JM%s" % aid)
        # 解析心跳：解析一本要 60~130 秒，期间原来一个字都不打，界面上跟死了一样
        _hb_stop = threading.Event()
        with _PROGRESS_LOCK:
            _PROGRESS.update(idx=0, done=0, total=0)
        _t0 = time.time()
        def _heartbeat():
            last, last_done = time.time(), 0
            while not _hb_stop.wait(10):
                now = time.time()
                with _PROGRESS_LOCK:
                    idx, done, total = _PROGRESS["idx"], _PROGRESS["done"], _PROGRESS["total"]
                if idx:
                    log("    …第%02d話 %d/%s 张（近 %.0f 秒 +%d 张，本专辑累计 %.0f 秒）"
                        % (idx, done, total or "?", now - last, max(0, done - last_done), now - _t0))
                else:
                    log("    …解析中（已 %.0f 秒）" % (now - _t0))
                last, last_done = now, done
        _hb = threading.Thread(target=_heartbeat, daemon=True)
        _hb.start()
        try:
            # 解析重试：代理抖动时 /setting 一次失败就整本报废太脆，多试两次
            client = None
            for _try in range(3):
                try:
                    client = option.new_jm_client()
                    break
                except Exception as _e0:
                    if _try < 2:
                        log("  [解析重试 %d/3] %s" % (_try + 1, str(_e0)[:100]))
                        time.sleep(1.2)
            if client is None:
                client = option.new_jm_client()
            if args.dry:
                album = client.get_album_detail(aid)
                log("  书名: %s" % album.name)
                log("  作者: %s" % (", ".join(album.authors) if album.authors else "未标注"))
                log("  页数: %s | 章节: %d" % (getattr(album, "page_count", "?"), len(album)))
                for p in album:
                    log("    第%02d話  %s" % (max(1, p.album_index or 1), p.title))
                result["albums"].append({
                    "id": aid, "title": album.name,
                    "author": " / ".join(album.authors) if album.authors else "",
                    "chapters": [{"index": max(1, p.album_index or 1), "title": p.title, "id": p.photo_id} for p in album],
                    "dry": True,
                })
                continue

            # 两个通道各有各的盲区：html 看不到「仅登录用户可见」的本子（直接报不存在），
            # api 会间歇性返回空 images。按顺序都试一遍，谁先给出真页数就用谁。
            album = None
            downloader = None
            last_err = None
            impl_used = args.impl
            impl_order = [args.impl] + [x for x in ("html", "api") if x != args.impl]
            for impl_try in impl_order:
                # api 的空图列表是随机的（同一天实测 2/16 到 10/10 都出现过），
                # 单次空不代表这本拿不到，多刷几轮再判死。
                rounds = max(5, len(API_DOMAINS)) if impl_try == "api" else 1
                for r_i in range(1, rounds + 1):
                    dom_pick = None
                    if impl_try == "api":
                        dom_pick = API_DOMAINS[(r_i - 1) % len(API_DOMAINS)]
                        log("  [api 域名] %s（第 %d/%d 轮）" % (dom_pick, r_i, rounds))
                    opt_used = build_option(impl_try, dom_pick)
                    al_try = None
                    dl_try = None
                    for attempt in range(1, 4):
                        try:
                            album_ref[0] = None
                            dl_try = RangeDownloader(opt_used)
                            al_try = dl_try.download_album(aid)
                            album_ref[0] = al_try
                            last_err = None
                            break
                        except Exception as e:
                            # 不能只捕 JmcomicException：html 通道拿域名那步失败是 curl_cffi 的
                            # SSLError，漏掉它整本就直接判死，根本不会切到 api 通道。
                            last_err = e
                            al_try = None
                            log("  [%s 第%d次失败] %s: %s" % (impl_try, attempt, type(e).__name__, str(e)[:100].replace("\n", " ")))
                            time.sleep(2 * attempt)
                    if al_try is None:
                        break
                    if album_empty(al_try, dl_try):
                        log("  [降级] %s 通道页列表全空（返回空 images）第 %d/%d 轮" % (impl_try, r_i, rounds))
                        continue
                    album, downloader, impl_used = al_try, dl_try, impl_try
                    break
                if album is not None:
                    break
            _hb_stop.set()   # 不管成没成，都停掉解析心跳
            if album is None:
                if last_err is not None:
                    raise last_err
                # JmcomicException 在 2.7.12 里要 context 参数，这里只是个「没结果」的哨兵，
                # 用 RuntimeError，外层 except Exception 会把它记成 failed。
                raise RuntimeError("两个通道的页列表都为空（接口返回空 images）")
            if downloader.download_failed_photo:
                log("  [警告] 失败的话: %s" % downloader.download_failed_photo)
            if downloader.download_failed_image:
                log("  [警告] %d 张图片最终失败，前 3 条原因: %s"
                    % (len(downloader.download_failed_image),
                       " | ".join(str(e)[:100] for _, e in downloader.download_failed_image[:3])))
            chapters = []
            for p in album:
                idx = max(1, p.album_index or 1)
                d = photo_dir(album, idx)
                chapters.append({
                    "index": idx,
                    "title": p.title or "",
                    "id": p.photo_id,
                    "dir": d,
                    "images": count_images(d),
                })
            book_dir = os.path.join(base_dir, resolve_book_name(base_dir, album.name, getattr(album, "album_id", None)))
            result["albums"].append({
                "id": aid,
                "title": album.name,
                "dir": book_dir,
                "author": " / ".join(album.authors) if album.authors else "",
                "tags": list(getattr(album, "tags", []) or []),
                "page_count": getattr(album, "page_count", 0),
                "impl": impl_used,
                "chapters": chapters,
            })
            log("[完成] %s -> %s (%d 话, %d 话有图)"
                % (album.name, book_dir, len(chapters), sum(1 for c in chapters if c["images"] > 0)))
        except MissingAlbumPhotoException as e:
            log("[失败] JM%s 不存在: %s" % (aid, e))
            result["failed"][aid] = "missing"
        except JmcomicException as e:
            log("[失败] JM%s: %s" % (aid, str(e)[:200]))
            result["failed"][aid] = str(e)[:200]
        except Exception as e:
            log("[失败] JM%s 未预期异常: %r" % (aid, e))
            result["failed"][aid] = repr(e)[:200]

    line = "__JSON__" + json.dumps(result, ensure_ascii=False)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            f.write(json.dumps(result, ensure_ascii=False, indent=2))
    log(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
