"""Image processing of the homework cleaner: scan a photographed worksheet, propose handwriting zones, clean zones.

Pure functions on numpy images (OpenCV BGR), no I/O: app.py wraps them in an HTTP service.

Principle: the page is never redrawn. A scan only straightens and whitens it; cleaning changes pixels only inside the
zones the user approved, and even there keeps the printed structure (ruled and dotted lines, box borders, filled
shapes such as header bars). Zone proposals (from the local model here, or from the AI in the app) are only proposals.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from skimage.filters import threshold_sauvola

PAGE_WIDTH = 1654  # A4 at 200 dpi: 1654 x 2339
A4 = 2339 / 1654
MAX_PIXELS = 50_000_000


@dataclass
class Zone:
    """A rectangle in page fractions (0..1). `mode`: "clear" erases everything but printed structure, "color" only
    coloured ink (a teacher's mark over printed text)."""
    x: float
    y: float
    w: float
    h: float
    mode: str = "clear"

    def px(self, shape: tuple[int, ...]) -> tuple[int, int, int, int]:
        H, W = shape[:2]
        x0, y0 = max(0, int(self.x * W)), max(0, int(self.y * H))
        x1, y1 = min(W, int(round((self.x + self.w) * W))), min(H, int(round((self.y + self.h) * H)))
        return x0, y0, x1, y1


def decode(data: bytes) -> np.ndarray:
    # IMREAD_COLOR applies the EXIF orientation of phone photos, as browsers do when they show them.
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("not an image")
    if img.shape[0] * img.shape[1] > MAX_PIXELS:
        raise ValueError("image too large")
    return img


def _order(p: np.ndarray) -> np.ndarray:
    p = p.reshape(4, 2).astype(np.float32)
    s, d = p.sum(1), np.diff(p, axis=1).ravel()
    return np.array([p[s.argmin()], p[d.argmin()], p[s.argmax()], p[d.argmax()]], np.float32)


def guess_corners(img: np.ndarray) -> tuple[list[list[float]], bool]:
    """The page's corners (TL, TR, BR, BL) in fractions, and whether a page was found (else the whole photo, inset).
    A guess only: the user drags the corners into place."""
    h, w = img.shape[:2]
    full = [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]]
    k = 800 / max(h, w)
    small = cv2.resize(img, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
    L = cv2.GaussianBlur(cv2.cvtColor(small, cv2.COLOR_BGR2LAB)[:, :, 0], (7, 7), 0)
    _, m = cv2.threshold(L, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
    # dark shapes enclosed by paper (header bars, pictures) are page too: fill the holes of every bright region
    cs, hier = cv2.findContours(m, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hier is not None:
        for i, c in enumerate(cs):
            if hier[0][i][3] >= 0:
                cv2.drawContours(m, cs, i, 255, -1)
    # cut thin bridges to bright background (hands, cloth) and keep the largest bright region...
    opened = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((31, 31), np.uint8))
    n, lbl, st, _ = cv2.connectedComponentsWithStats(opened, connectivity=8)
    if n < 2:
        return full, False
    big = (lbl == 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))).astype(np.uint8) * 255
    # ...then take back its sharp corners, which the opening rounded off
    page = m & cv2.dilate(big, np.ones((33, 33), np.uint8))
    cs, _ = cv2.findContours(page, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    c = max(cs, key=cv2.contourArea)
    area = cv2.contourArea(c) / (small.shape[0] * small.shape[1])
    if area < 0.2 or area > 0.97:
        return full, False
    hull = cv2.convexHull(c)
    peri = cv2.arcLength(hull, True)
    quad = None
    for eps in np.linspace(0.01, 0.08, 15):
        a = cv2.approxPolyDP(hull, eps * peri, True)
        if len(a) == 4:
            quad = a
            break
    if quad is None:
        quad = cv2.boxPoints(cv2.minAreaRect(hull))
    q = _order(np.asarray(quad)) / k
    return [[float(x / w), float(y / h)] for x, y in q], True


def flatten_light(img: np.ndarray) -> np.ndarray:
    """Whitens the paper and removes the light's colour and shadows, keeping ink colours: each channel is divided by
    the paper estimated at 1/8 size (a max filter wider than any printed shape removes the ink, then smoothing)."""
    h, w = img.shape[:2]
    small = cv2.resize(img, (max(1, w // 8), max(1, h // 8)), interpolation=cv2.INTER_AREA)
    out = np.empty_like(img)
    for i in range(3):
        bg = cv2.dilate(small[:, :, i], np.ones((13, 13), np.uint8))
        bg = cv2.medianBlur(bg, 21)
        bg = cv2.GaussianBlur(bg, (0, 0), 3)
        bg = cv2.resize(bg, (w, h), interpolation=cv2.INTER_CUBIC).astype(np.float32)
        out[:, :, i] = np.clip(img[:, :, i].astype(np.float32) / np.maximum(bg, 1) * 255, 0, 255).astype(np.uint8)
    return out


def scan(img: np.ndarray, corners: list[list[float]] | None) -> np.ndarray:
    """Straighten the page between `corners` (fractions; None = whole photo) to PAGE_WIDTH, A4 proportions when the
    page is close to A4, then whiten it."""
    h, w = img.shape[:2]
    if corners is None:
        q = np.array([[0, 0], [w, 0], [w, h], [0, h]], np.float32)
    else:
        q = np.array([[x * w, y * h] for x, y in corners], np.float32)
    top, bottom = np.linalg.norm(q[1] - q[0]), np.linalg.norm(q[2] - q[3])
    left, right = np.linalg.norm(q[3] - q[0]), np.linalg.norm(q[2] - q[1])
    ratio = ((left + right) / 2) / max(1.0, (top + bottom) / 2)
    if abs(ratio - A4) / A4 < 0.12:
        ratio = A4
    W, H = PAGE_WIDTH, int(round(PAGE_WIDTH * min(max(ratio, 0.3), 3.0)))
    M = cv2.getPerspectiveTransform(q, np.array([[0, 0], [W, 0], [W, H], [0, H]], np.float32))
    page = cv2.warpPerspective(img, M, (W, H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    return flatten_light(page)


def ink_mask(img: np.ndarray) -> np.ndarray:
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255
    return ((g < threshold_sauvola(g, window_size=31)) & (g < 0.85)).astype(np.uint8) * 255


def _thin_runs(m: np.ndarray, kernel: np.ndarray, max_thickness: int) -> np.ndarray:
    o = cv2.morphologyEx(m, cv2.MORPH_OPEN, kernel)
    n, lbl, st, _ = cv2.connectedComponentsWithStats(o, connectivity=8)
    ok = np.zeros(n, bool)
    ok[1:] = np.minimum(st[1:, cv2.CC_STAT_HEIGHT], st[1:, cv2.CC_STAT_WIDTH]) <= max_thickness
    return (ok[lbl] * 255).astype(np.uint8)


def structure(ink: np.ndarray) -> np.ndarray:
    """Printed structure kept even inside zones: long thin straight lines (ruled lines, table and box borders),
    dotted lines, and large filled shapes (header bars, badges) with their edges."""
    hl = _thin_runs(ink, cv2.getStructuringElement(cv2.MORPH_RECT, (120, 1)), 7)
    vl = _thin_runs(ink, cv2.getStructuringElement(cv2.MORPH_RECT, (1, 120)), 7)
    dots = _thin_runs(cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((1, 9), np.uint8)),
                      cv2.getStructuringElement(cv2.MORPH_RECT, (160, 1)), 5) & ink
    filled = cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones((13, 13), np.uint8))
    filled = cv2.dilate(filled, np.ones((9, 9), np.uint8))
    return cv2.dilate(hl | vl | dots, np.ones((3, 3), np.uint8)) | filled


def colour_pixels(img: np.ndarray) -> np.ndarray:
    """Clearly coloured pixels and their soft edges, never the dark neutral core of black print they cross."""
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32)
    chroma = np.hypot(lab[:, :, 1] - 128, lab[:, :, 2] - 128)
    col = cv2.dilate((chroma > 22).astype(np.uint8) * 255, np.ones((3, 3), np.uint8))
    neutral_dark = ((chroma < 12) & (lab[:, :, 0] < 110)).astype(np.uint8) * 255
    return col & ~neutral_dark


def coloured_ink(img: np.ndarray, ink: np.ndarray) -> np.ndarray:
    """Ink strokes drawn in a clearly coloured ink, judged per stroke (mean colour), so colour fringes of black print
    in photos don't count."""
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32)
    chroma = np.hypot(lab[:, :, 1] - 128, lab[:, :, 2] - 128)
    n, lbl, st, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    idx = lbl.ravel()
    on = idx > 0
    cnt = np.maximum(np.bincount(idx[on], minlength=n), 1).astype(np.float32)
    mean = np.bincount(idx[on], weights=chroma.ravel()[on], minlength=n) / cnt
    light = np.bincount(idx[on], weights=lab[:, :, 0].ravel()[on], minlength=n) / cnt
    # a pen stroke: clearly coloured and dark enough (lamp-tinted grey print and glare are neither)
    keep = (mean > 28) & (light < 190)
    keep[0] = False
    return (keep[lbl] * 255).astype(np.uint8)


def paper(img: np.ndarray) -> np.ndarray:
    """The paper around ink (a max filter removes strokes, a median smooths): what an erased pixel becomes."""
    return cv2.medianBlur(cv2.dilate(img, np.ones((25, 25), np.uint8)), 21)


def clean(img: np.ndarray, zones: list[Zone]) -> np.ndarray:
    """Erase handwriting inside the zones only. Pixels outside every zone are returned unchanged."""
    if not zones:
        return img.copy()
    ink = ink_mask(img)
    keep = cv2.erode(structure(ink), np.ones((3, 3), np.uint8))
    colour = None
    erase = np.zeros(img.shape[:2], np.uint8)
    for z in zones:
        x0, y0, x1, y1 = z.px(img.shape)
        if x1 <= x0 or y1 <= y0:
            continue
        if z.mode == "color":
            if colour is None:
                colour = colour_pixels(img)
            erase[y0:y1, x0:x1] |= colour[y0:y1, x0:x1]
        else:
            erase[y0:y1, x0:x1] = 255
    erase &= ~keep
    out = img.copy()
    fill = paper(img)
    sel = erase > 0
    out[sel] = fill[sel]
    return out


class Detector:
    """Local handwriting proposals: the PHTI-WS model (printed-hw-segmentation, MIT, Dutly et al. 2019), converted to
    ONNX at build time from its published weights. Runs on 256 px tiles of the Sauvola-binarised page."""
    TILE, STRIDE = 256, 246

    def __init__(self, model: Path, threads: int = 2):
        import onnxruntime as ort
        o = ort.SessionOptions()
        o.intra_op_num_threads = threads
        o.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(model), o, providers=["CPUExecutionProvider"])

    def handwriting_prob(self, img: np.ndarray) -> np.ndarray:
        B, S = self.TILE, self.STRIDE
        binim = (ink_mask(img) > 0).astype(np.float32)
        H = int(np.ceil(binim.shape[0] / B) * B) + B
        W = int(np.ceil(binim.shape[1] / B) * B) + B
        pad = np.ones((H, W), np.float32)
        pad[: binim.shape[0], : binim.shape[1]] = binim
        out = np.zeros((H, W), np.float32)
        tiles, pos = [], []
        for y in range(0, H - B + 1, S):
            for x in range(0, W - B + 1, S):
                t = pad[y:y + B, x:x + B]
                s = t.std() or 1.0
                tiles.append(np.repeat(((t - t.mean()) / s)[:, :, None], 3, 2))
                pos.append((y, x))
        for i in range(0, len(tiles), 16):
            pred = self.session.run(None, {"input": np.array(tiles[i:i + 16], np.float32)})[0]
            for (y, x), p in zip(pos[i:i + 16], pred):
                out[y:y + B, x:x + B] = p[:, :, 1]
        return out[: binim.shape[0], : binim.shape[1]]

    def propose(self, img: np.ndarray) -> list[Zone]:
        return zones_from_strokes(img, self.handwriting_prob(img))


def zones_from_strokes(img: np.ndarray, hw_prob: np.ndarray) -> list[Zone]:
    """Group the strokes judged handwritten (most of a stroke predicted handwritten, or coloured ink) into zones."""
    ink = ink_mask(img)
    free = ink & ~structure(ink)
    n, lbl, st, _ = cv2.connectedComponentsWithStats(free, connectivity=8)
    idx = lbl.ravel()
    on = idx > 0
    cnt = np.maximum(np.bincount(idx[on], minlength=n), 1).astype(np.float32)
    frac = np.bincount(idx[on], weights=(hw_prob.ravel()[on] > 0.5), minlength=n) / cnt
    hw = (frac > 0.6) & (st[:, cv2.CC_STAT_AREA] >= 12)
    hw[0] = False
    written = (hw[lbl] * 255).astype(np.uint8)
    coloured = coloured_ink(img, free) & free
    strokes = written | coloured
    # words of one answer join along the line; separate lines stay apart
    grouped = cv2.dilate(strokes, cv2.getStructuringElement(cv2.MORPH_RECT, (41, 15)))
    n, glbl, st, _ = cv2.connectedComponentsWithStats(grouped, connectivity=8)
    # a zone needs real handwriting (an answer: enough strokes, some width) or a coloured mark (a teacher's tick):
    # isolated printed letters the model mistakes for handwriting are left alone
    g = glbl.ravel()
    hw_px = np.bincount(g, weights=(written.ravel() > 0), minlength=n)
    col_px = np.bincount(g, weights=(coloured.ravel() > 0), minlength=n)
    H, W = img.shape[:2]
    zones = []
    for i in range(1, n):
        x, y, w, h, area = st[i]
        if not ((hw_px[i] >= 700 and w >= 90) or col_px[i] >= 120):
            continue
        pad = 6
        x0, y0 = max(0, x - pad), max(0, y - pad)
        x1, y1 = min(W, x + w + pad), min(H, y + h + pad)
        zones.append(Zone(x0 / W, y0 / H, (x1 - x0) / W, (y1 - y0) / H))
    return zones


def to_pdf(img: np.ndarray | list[np.ndarray]) -> bytes:
    """Pages as a PDF, each sized to A4 width (A4 for A4-shaped pages), for printing."""
    from io import BytesIO
    from PIL import Image
    imgs = img if isinstance(img, list) else [img]
    pages = [Image.fromarray(cv2.cvtColor(i, cv2.COLOR_BGR2RGB)) for i in imgs]
    dpi = pages[0].width / (210 / 25.4)
    buf = BytesIO()
    pages[0].save(buf, "PDF", resolution=dpi, save_all=True, append_images=pages[1:])
    return buf.getvalue()
