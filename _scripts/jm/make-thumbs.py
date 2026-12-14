import os, sys, hashlib
from PIL import Image
Image.MAX_IMAGE_PIXELS = None

LIB = sys.argv[1]
W = int(sys.argv[2]) if len(sys.argv) > 2 else 200
# 增量构建会带上要处理的相对目录(漫画/书名 ...); 不传就处理整库。
ONLY = set(sys.argv[3:]) if len(sys.argv) > 3 else None
IMGS = ('.webp', '.jpg', '.jpeg', '.png', '.gif')
outdir = os.path.join(LIB, '_thumbs')
os.makedirs(outdir, exist_ok=True)

def natkey(s):
    import re
    return [int(t) if t.isdigit() else t for t in re.split(r'(\d+)', s)]

books = []
for base in (os.path.join(LIB, '漫画'), LIB):
    if not os.path.isdir(base):
        continue
    for name in sorted(os.listdir(base)):
        p = os.path.join(base, name)
        if not os.path.isdir(p) or name.startswith('_') or name.startswith('.'):
            continue
        if base == LIB and name == '漫画':
            continue
        rel = ('漫画/' + name) if base != LIB else name
        books.append((rel, p))
books = list({rel: p for rel, p in books}.items())
if ONLY:
    books = [(rel, p) for rel, p in books if rel in ONLY]

def make_thumb(rel, src, dst):
    """按 sha1(相对路径) 落一张 webp。调用方负责缓存判断。"""
    try:
        with Image.open(src) as im:
            im = im.convert('RGB')
            w, hh = im.size
            nw = min(W, w)
            nh = max(1, int(hh * nw / w))
            if nh > W * 2:
                nh = W * 2
            im = im.resize((nw, nh), Image.LANCZOS)
            im.save(dst, 'WEBP', quality=82, method=5)
        return True
    except Exception:
        return False


def thumb_path(rel):
    h = hashlib.sha1(rel.encode('utf-8')).hexdigest()[:16]
    return os.path.join(outdir, h + '-w' + str(W) + '.webp')


def fresh(dst, src):
    return os.path.exists(dst) and os.path.getmtime(dst) >= os.path.getmtime(src)


new = cached = miss = 0
for rel, path in books:
    chs = sorted([d for d in os.listdir(path) if os.path.isdir(os.path.join(path, d))], key=natkey)
    src = None
    for ch in chs:
        files = sorted([f for f in os.listdir(os.path.join(path, ch)) if f.lower().endswith(IMGS)], key=natkey)
        if files:
            src = os.path.join(path, ch, files[0])
            break
    if not src:
        miss += 1
        continue
    dst = thumb_path(rel)
    if fresh(dst, src):
        cached += 1
        continue
    if make_thumb(rel, src, dst):
        new += 1
    else:
        miss += 1

# 作品集: 每个作品(话)各出一张缩略图 —— 合集主页里一个作品一张卡片要用。
# 只给「… 作品集」生成, 普通书不铺开(否则一次性多出几千张)。
def img_dirs(root, relroot, depth=0):
    """递归收集"直接含图片"的目录 -> [(相对路径, 第一张图)]。
    作品集里有的作品自己是多话的(01 作品名/01 作品名/图), 只扫一层会漏掉这些。"""
    out = []
    try:
        ents = os.listdir(root)
    except Exception:
        return out
    files = sorted([x for x in ents if x.lower().endswith(IMGS) and os.path.isfile(os.path.join(root, x))], key=natkey)
    if files:
        out.append((relroot, os.path.join(root, files[0])))
    if depth >= 3:
        return out
    for sub in sorted([x for x in ents if os.path.isdir(os.path.join(root, x))], key=natkey):
        out += img_dirs(os.path.join(root, sub), relroot + '/' + sub, depth + 1)
    return out


cnew = ccached = cmiss = 0
for rel, path in books:
    if not rel.endswith('作品集'):
        continue
    for ch in sorted([d for d in os.listdir(path) if os.path.isdir(os.path.join(path, d))], key=natkey):
        for crel, src in img_dirs(os.path.join(path, ch), rel + '/' + ch):
            dst = thumb_path(crel)
            if fresh(dst, src):
                ccached += 1
                continue
            if make_thumb(crel, src, dst):
                cnew += 1
            else:
                cmiss += 1

print(f'thumbs: 新生成 {new}, 命中缓存 {cached}, 跳过 {miss} | 作品集作品图: 新生成 {cnew}, 命中 {ccached}, 跳过 {cmiss}')
