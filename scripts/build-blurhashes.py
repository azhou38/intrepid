#!/usr/bin/env python3
"""Blurhash placeholders for every photo in the image manifest.

The app shows a photo's blurhash (a ~30-character code for a blurred version of it) the moment a card or header
appears, and fades the real photo in over it when it arrives, so a slow network shows the photo's colours and shape
instead of an empty box. This script computes them ahead of time, like the manifest itself.

    python3 scripts/build-blurhashes.py            # only photos not yet hashed (incremental; run after build-image-manifest.ts)
    python3 scripts/build-blurhashes.py --full     # recompute every photo

Writes src/data/blurhashes.json: { "<photo id>": ["<blurhash>", <aspect ratio>] }. A photo's id is its manifest entry's
thumbnail template (`t`), or its original URL (`o`) when it has no template, so places that share a photo share one hash
and a hash is never reused for a different photo. Ids no longer in the manifest are dropped.

Each hash is computed from the photo's smallest thumbnail (120 px), so a full run is ~4,000 small downloads.
"""
import io
import json
import math
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / 'src/data/imageManifest.json'
OUT = ROOT / 'src/data/blurhashes.json'

COMPONENTS_X, COMPONENTS_Y = 4, 3
SAMPLE_W = 32                      # the thumbnail is shrunk to this width before hashing: plenty for 4x3 components
THUMB_STEPS = [120, 250, 500, 960, 1280, 1920]   # mirror of src/utils/imageUrl.ts
UA = 'IntrepidBlurhashBuilder/1.0 (offline placeholder generation; python-urllib)'
WORKERS = 3

B83 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~'


def encode83(value: int, length: int) -> str:
    return ''.join(B83[(value // (83 ** (length - i - 1))) % 83] for i in range(length))


def srgb_to_linear(a: np.ndarray) -> np.ndarray:
    v = a / 255.0
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(v: float) -> int:
    v = max(0.0, min(1.0, v))
    return int(v * 12.92 * 255 + 0.5) if v <= 0.0031308 else int((1.055 * v ** (1 / 2.4) - 0.055) * 255 + 0.5)


def sign_pow(v: float, e: float) -> float:
    return math.copysign(abs(v) ** e, v)


def blurhash(img: Image.Image) -> str:
    """The reference blurhash encoding (github.com/woltapp/blurhash), vectorised."""
    rgb = srgb_to_linear(np.asarray(img.convert('RGB'), dtype=np.float64))   # h x w x 3
    h, w, _ = rgb.shape
    xs, ys = np.arange(w), np.arange(h)
    factors = []
    for j in range(COMPONENTS_Y):
        for i in range(COMPONENTS_X):
            basis = np.outer(np.cos(math.pi * j * ys / h), np.cos(math.pi * i * xs / w))   # h x w
            norm = 1.0 if i == 0 and j == 0 else 2.0
            factors.append((basis[:, :, None] * rgb).sum(axis=(0, 1)) * norm / (w * h))
    dc, ac = factors[0], factors[1:]
    out = encode83((COMPONENTS_X - 1) + (COMPONENTS_Y - 1) * 9, 1)
    actual_max = max(abs(c) for f in ac for c in f)
    quant_max = max(0, min(82, int(math.floor(actual_max * 166 - 0.5))))
    max_value = (quant_max + 1) / 166
    out += encode83(quant_max, 1)
    out += encode83((linear_to_srgb(dc[0]) << 16) + (linear_to_srgb(dc[1]) << 8) + linear_to_srgb(dc[2]), 4)
    for f in ac:
        q = [max(0, min(18, int(math.floor(sign_pow(c / max_value, 0.5) * 9 + 9.5)))) for c in f]
        out += encode83(q[0] * 19 * 19 + q[1] * 19 + q[2], 2)
    return out


def small_url(entry: dict) -> str:
    """The entry's 120 px thumbnail (the same width rule as buildThumbUrl), else its original."""
    t, ow = entry.get('t'), entry.get('ow') or 0
    fit = [s for s in THUMB_STEPS if s <= ow]
    if t and fit:
        return t.replace('{w}', str(fit[0]))
    # A Commons original with no thumbnail template: Wikimedia throttles scripts that download originals, and asks for a
    # thumbnail instead, which any original wider than 120 px has at /thumb/<path>/120px-<name>.
    m = re.match(r'https://upload\.wikimedia\.org/wikipedia/commons/(\w/\w\w)/([^?]+)', entry['o'])
    if m and ow > 120:
        name = m.group(2)
        return f'https://upload.wikimedia.org/wikipedia/commons/thumb/{m.group(1)}/{name}/120px-{name}' + ('.png' if name.lower().endswith(('.svg', '.tif', '.tiff')) else '')
    return entry['o']


def fetch(url: str) -> bytes:
    delay = 2.0
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code not in (429, 500, 502, 503, 504) or attempt == 5:
                raise
        except (urllib.error.URLError, TimeoutError):
            if attempt == 5:
                raise
        time.sleep(delay)
        delay *= 2
    raise RuntimeError('unreachable')


def hash_entry(entry: dict):
    img = Image.open(io.BytesIO(fetch(small_url(entry))))
    img.draft('RGB', (SAMPLE_W * 2, SAMPLE_W * 2))   # JPEG: decode at a reduced size straight away
    w, h = img.size
    aspect = round(w / h, 3) if h else 1.0
    img = img.convert('RGB').resize((SAMPLE_W, max(1, round(SAMPLE_W / aspect))), Image.BILINEAR)
    return blurhash(img), aspect


def main() -> None:
    full = '--full' in sys.argv
    entries = json.loads(MANIFEST.read_text())['entries']
    photos: dict[str, dict] = {}
    for e in entries.values():
        photos.setdefault(e.get('t') or e['o'], e)
    old = {} if full or not OUT.exists() else json.loads(OUT.read_text())
    result = {k: v for k, v in old.items() if k in photos}
    todo = [(pid, e) for pid, e in photos.items() if pid not in result]
    print(f'{len(photos)} photos, {len(result)} already hashed, {len(todo)} to do', flush=True)

    def save():
        OUT.write_text(json.dumps(dict(sorted(result.items())), ensure_ascii=False, separators=(',', ':')) + '\n')

    failed = []
    with ThreadPoolExecutor(WORKERS) as pool:
        futures = {pool.submit(hash_entry, e): pid for pid, e in todo}
        for n, fut in enumerate(as_completed(futures), 1):
            pid = futures[fut]
            try:
                h, aspect = fut.result()
                result[pid] = [h, aspect]
            except Exception as ex:   # a photo that cannot be fetched just has no placeholder (the plain grey box)
                failed.append((pid, str(ex)))
            if n % 200 == 0:
                save()
                print(f'  {n}/{len(todo)}', flush=True)
    save()
    print(f'done: {len(result)} hashed, {len(failed)} failed', flush=True)
    for pid, err in failed[:20]:
        print(f'  FAILED {pid}: {err}')


if __name__ == '__main__':
    main()
