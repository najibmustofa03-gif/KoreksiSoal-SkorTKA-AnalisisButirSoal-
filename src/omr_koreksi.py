"""
OMR Lembar Jawab Pilihan Ganda (OpenCV - Tanpa AI)
Pipeline: PDF Hal-1 -> SIFT + RANSAC Homography -> Deteksi Paket (IoU) -> Ukur Gelembung -> CSV + Overlay
"""
import csv
import glob
import os
import re
import subprocess
import tempfile

import cv2
import numpy as np

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

CONFIG = {
    "PDF_DIR": os.path.join(BASE_DIR, "data", "pdf"),
    "TEMPLATE_A": os.path.join(BASE_DIR, "templates", "LJ-A.jpg"),
    "TEMPLATE_B": os.path.join(BASE_DIR, "templates", "LJ-B.jpg"),
    "OUT_DIR": os.path.join(BASE_DIR, "output", "omr"),
    "DPI": 200,
    "JUMLAH_SOAL": 20,
    "KOMPLEKS": {2, 3, 8, 11, 13, 15, 17},  # Nomor PG kompleks
    "THR_MARK": 0.10,                       # Ambang minimal tanda terisi
    "THR_STRONG": 0.30,                     # Ambang isian tegas (di bawah ini = samar/coretan)
    "STYLE_WEAK_MEDIAN": 0.45,              # Deteksi gaya silang (X) / arsiran tipis
    "MIN_INLIER": 60,
    "PAKET_MARGIN": 0.15,
}

HEADER = (
    ["ID_Siswa", "Nama_File", "Paket"]
    + [f"No_{i}" for i in range(1, CONFIG["JUMLAH_SOAL"] + 1)]
    + ["Nama_Siswa", "Kelas", "Catatan"]
)


def gray(im):
    return cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)


def render_halaman1(pdf_path, dpi):
    try:
        import fitz
        doc = fitz.open(pdf_path)
        pix = doc[0].get_pixmap(dpi=dpi, alpha=False)
        img = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, pix.n)
        return cv2.cvtColor(img, cv2.COLOR_RGB2BGR) if pix.n == 3 else cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    except ImportError:
        pass
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(["pdftoppm", "-f", "1", "-l", "1", "-r", str(dpi), "-png", pdf_path, os.path.join(d, "p")], check=True)
        return cv2.imread(sorted(glob.glob(os.path.join(d, "p*.png")))[0])


def kalibrasi(tpl):
    """Deteksi koordinat pusat 50x5 gelembung dari template kosong menggunakan HoughCircles + K-Means."""
    H, W = tpl.shape[:2]
    sx, sy = W / 1698.0, H / 2526.0
    g = cv2.medianBlur(gray(tpl), 5)
    c = cv2.HoughCircles(
        g, cv2.HOUGH_GRADIENT, dp=1, minDist=30 * sx, param1=120, param2=22,
        minRadius=int(14 * sx), maxRadius=int(26 * sx)
    )
    if c is None:
        raise RuntimeError("Lingkaran gelembung tidak terdeteksi di template.")
    c = c[0]
    c = c[(c[:, 1] > 780 * sy) & (c[:, 1] < 1300 * sy)]
    bounds = [(150, 430), (430, 740), (740, 1030), (1030, 1330), (1330, 1698)]
    centers = {}
    for blk, (x0, x1) in enumerate(bounds):
        s = c[(c[:, 0] >= x0 * sx) & (c[:, 0] < x1 * sx)]
        Z = s[:, 0].astype(np.float32).reshape(-1, 1)
        _, lab, cen = cv2.kmeans(
            Z, 5, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 50, 0.1), 5, cv2.KMEANS_PP_CENTERS
        )
        for oi, k in enumerate(np.argsort(cen[:, 0])):
            col = s[lab.ravel() == k]
            col = col[np.argsort(col[:, 1])]
            if len(col) != 10:
                raise RuntimeError(f"Kalibrasi gagal: blok {blk+1} kolom {oi+1} berisi {len(col)} lingkaran.")
            for ri, (x, y, _) in enumerate(col):
                centers.setdefault(blk * 10 + ri + 1, [None] * 5)[oi] = (float(x), float(y))
    return centers, float(np.median(c[:, 2]))


class Aligner:
    """Penyelarasan perspektif berbasis SIFT + RANSAC Homography serta klasifikasi Kode Soal via IoU."""
    LETTER_ROI = (1260, 1580, 470, 650)

    def __init__(self, tplA, tplB):
        self.tplA = tplA
        self.sift = cv2.SIFT_create(4000)
        self.clahe = cv2.createCLAHE(2.0, (8, 8))
        self.kdA = self._feats(gray(tplA))
        HB, _ = self._homog(gray(tplB), self.kdA)
        if HB is None:
            raise RuntimeError("Template B gagal diselaraskan ke Template A.")
        wB = cv2.warpPerspective(tplB, HB, (tplA.shape[1], tplA.shape[0]))
        self.mA = self._letter_mask(tplA)
        self.mB = self._letter_mask(wB)

    def _feats(self, g):
        return self.sift.detectAndCompute(self.clahe.apply(g), None)

    def _homog(self, g, kd_dst):
        k1, d1 = self._feats(g)
        k2, d2 = kd_dst
        if d1 is None or d2 is None:
            return None, 0
        m = cv2.BFMatcher().knnMatch(d1, d2, k=2)
        good = [a for a, b in (x for x in m if len(x) == 2) if a.distance < 0.75 * b.distance]
        if len(good) < 12:
            return None, 0
        p1 = np.float32([k1[a.queryIdx].pt for a in good])
        p2 = np.float32([k2[a.trainIdx].pt for a in good])
        H, mask = cv2.findHomography(p1, p2, cv2.RANSAC, 4.0)
        return (H, int(mask.sum())) if H is not None else (None, 0)

    def _letter_mask(self, im):
        x0, x1, y0, y1 = self.LETTER_ROI
        return (gray(im)[y0:y1, x0:x1] < 110).astype(np.uint8)

    def align(self, img):
        H, n = self._homog(gray(img), self.kdA)
        if H is None:
            return None, 0
        h, w = self.tplA.shape[:2]
        return cv2.warpPerspective(img, H, (w, h), borderValue=(255, 255, 255)), n

    def paket(self, warped):
        x0, x1, y0, y1 = self.LETTER_ROI
        ink = (gray(warped)[y0:y1, x0:x1] < 110).astype(np.uint8)
        iou = lambda m: (ink & m).sum() / max(1, (ink | m).sum())
        return iou(self.mA), iou(self.mB)


def ukur(warped, centers, radius):
    g = gray(warped)
    f = np.zeros((50, 5))
    r = int(radius * 0.8)
    for q in range(1, 51):
        for o in range(5):
            x, y = centers[q][o]
            m = np.zeros(g.shape, np.uint8)
            cv2.circle(m, (int(round(x)), int(round(y))), r, 255, -1)
            f[q - 1, o] = (g[m > 0] < 130).mean()
    return f


def putuskan(f, cfg):
    """Estimasi noise adaptif dari gelembung kosong (No 21-50) lalu klasifikasi jawaban."""
    N = cfg["JUMLAH_SOAL"]
    noise = float(f[20:].max())
    thr = max(cfg["THR_MARK"], noise + 0.05)
    faint = noise + 0.03
    best = f[:N].max(axis=1)
    kuat = best[best >= thr]
    gaya_tipis = len(kuat) > 0 and float(np.median(kuat)) < cfg["STYLE_WEAK_MEDIAN"]

    jawaban, catatan, info = [], [], []
    if noise > 0.08:
        catatan.append(f"scan kotor (noise {noise:.2f})")
    for q in range(N):
        cand = [o for o in range(5) if f[q, o] >= thr]
        marks, ignored, ragu = [], [], False
        if not cand:
            if f[q].max() >= faint:
                ragu = True
                catatan.append(f"No{q+1}: tanda sangat samar")
        elif gaya_tipis:
            marks = cand
        else:
            kuat_q = [o for o in cand if f[q, o] >= cfg["THR_STRONG"]]
            if kuat_q:
                marks = kuat_q
                ignored = [o for o in cand if o not in kuat_q]
                if ignored:
                    catatan.append(f"No{q+1}: tanda tipis {''.join('ABCDE'[o] for o in ignored)} diabaikan")
            else:
                ragu = True
                catatan.append(f"No{q+1}: hanya tanda tipis")

        if len(marks) > 1 and (q + 1) not in cfg["KOMPLEKS"]:
            catatan.append(f"No{q+1}: >1 jawaban pada PG biasa")
        jawaban.append("RAGU" if ragu else ("KOSONG" if not marks else ",".join("ABCDE"[o] for o in marks)))
        info.append((marks, ignored, ragu))
    return jawaban, catatan, info


def gambar_overlay(warped, centers, radius, jawaban, info, path):
    im = warped.copy()
    for q in range(CONFIG["JUMLAH_SOAL"]):
        marks, ignored, ragu = info[q]
        for o in range(5):
            x, y = map(int, centers[q + 1][o])
            if o in marks:
                cv2.circle(im, (x, y), int(radius) + 3, (0, 170, 0), 3)
            elif o in ignored:
                cv2.circle(im, (x, y), int(radius) + 3, (0, 140, 255), 3)
        if ragu:
            x, y = map(int, centers[q + 1][0])
            cv2.circle(im, (x - 38, y), 9, (0, 0, 255), -1)
    crop = im[780:1300, 90:740].copy()
    teks1 = "1-10: " + " ".join(f"{i+1}={jawaban[i].replace('KOSONG','-')}" for i in range(10))
    teks2 = "11-20: " + " ".join(f"{i+1}={jawaban[i].replace('KOSONG','-')}" for i in range(10, 20))
    strip = np.full((70, crop.shape[1], 3), 255, np.uint8)
    cv2.putText(strip, teks1, (6, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1, cv2.LINE_AA)
    cv2.putText(strip, teks2, (6, 56), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1, cv2.LINE_AA)
    cv2.imwrite(path, np.vstack([crop, strip]), [cv2.IMWRITE_JPEG_QUALITY, 85])


def cari_kelas(teks):
    m = re.search(r"(?<![A-Z])(XII|XI|X)-\d+", str(teks).upper())
    return m.group(0) if m else ""


def proses_file(pdf_path, ctx, cfg, overlay_dir):
    nama_file = os.path.basename(pdf_path)
    id_siswa = re.sub(r"\.pdf$", "", nama_file, flags=re.I)
    kelas = cari_kelas(nama_file) or cari_kelas(os.path.basename(os.path.dirname(pdf_path)))
    img = render_halaman1(pdf_path, cfg["DPI"])
    warped, n = ctx["aligner"].align(img)
    if warped is None or n < cfg["MIN_INLIER"]:
        return [id_siswa, nama_file, "", *(["RAGU"] * cfg["JUMLAH_SOAL"]), "", kelas,
                f"PENYELARASAN GAGAL (inlier {n})"], ["gagal"]

    a, b = ctx["aligner"].paket(warped)
    catatan = []
    if abs(a - b) < cfg["PAKET_MARGIN"]:
        paket = ""
        catatan.append(f"Paket tidak yakin (A={a:.2f}, B={b:.2f})")
    else:
        paket = "A" if a > b else "B"

    f = ukur(warped, ctx["centers"], ctx["radius"])
    jawaban, cat2, info = putuskan(f, cfg)
    catatan += cat2
    gambar_overlay(warped, ctx["centers"], ctx["radius"], jawaban, info, os.path.join(overlay_dir, id_siswa + ".jpg"))
    row = [id_siswa, nama_file, paket, *jawaban, "", kelas, "; ".join(catatan)]
    perlu_cek = [c for c in catatan] + (["RAGU"] if "RAGU" in jawaban else [])
    return row, perlu_cek


def kumpulkan_pdf(folder):
    hasil = []
    for root, _, files in os.walk(folder):
        hasil += [os.path.join(root, fn) for fn in files if fn.lower().endswith(".pdf")]
    return sorted(hasil, key=lambda p: [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", os.path.basename(p))])


def main(cfg=None):
    cfg = dict(CONFIG, **(cfg or {}))
    os.makedirs(cfg["OUT_DIR"], exist_ok=True)
    overlay_dir = os.path.join(cfg["OUT_DIR"], "overlay")
    os.makedirs(overlay_dir, exist_ok=True)

    tplA, tplB = cv2.imread(cfg["TEMPLATE_A"]), cv2.imread(cfg["TEMPLATE_B"])
    if tplA is None or tplB is None:
        raise FileNotFoundError("Template LJ-A.jpg / LJ-B.jpg tidak ditemukan.")
    centers, radius = kalibrasi(tplA)
    ctx = {"aligner": Aligner(tplA, tplB), "centers": centers, "radius": radius}

    pdfs = kumpulkan_pdf(cfg["PDF_DIR"])
    rows, cek = [], []
    for i, p in enumerate(pdfs, 1):
        try:
            row, perlu = proses_file(p, ctx, cfg, overlay_dir)
        except Exception as e:
            fn = os.path.basename(p)
            row = [re.sub(r"\.pdf$", "", fn, flags=re.I), fn, "", *(["RAGU"] * cfg["JUMLAH_SOAL"]), "", cari_kelas(fn), f"ERROR: {e}"]
            perlu = ["error"]
        rows.append(row)
        print(f"[{i}/{len(pdfs)}] {row[1]} paket={row[2] or '?'} {'PERLU CEK' if perlu else 'ok'}")
        if perlu:
            cek.append([row[1], row[-1]])

    csv_path = os.path.join(cfg["OUT_DIR"], "Hasil_Scan.csv")
    with open(csv_path, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.writer(fh)
        w.writerow(HEADER)
        w.writerows(rows)
    with open(os.path.join(cfg["OUT_DIR"], "perlu_dicek.csv"), "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.writer(fh)
        w.writerow(["Nama_File", "Catatan"])
        w.writerows(cek)
    print(f"Selesai -> {csv_path} ({len(cek)} lembar perlu dicek)")
    return rows


if __name__ == "__main__":
    main()
