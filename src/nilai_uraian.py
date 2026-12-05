"""
Penilaian Uraian Berbasis Rubrik Excel (Gemini Vision + Verifikasi Deterministik Angka & Satuan)
Fitur Privacy-First: Bagian kop & identitas siswa pada halaman 1 dipotong sebelum dikirim ke AI.
"""
import ast
import base64
import csv
import glob
import json
import os
import re
import subprocess
import tempfile
import time

import cv2
import numpy as np
import requests
from dotenv import load_dotenv
from openpyxl import load_workbook

load_dotenv()
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

CONFIG = {
    "API_KEY": os.getenv("GEMINI_API_KEY", ""),
    "MODEL": "gemini-3.5-flash-lite",
    "PDF_DIR": os.path.join(BASE_DIR, "data", "pdf"),
    "HASIL_SCAN_CSV": os.path.join(BASE_DIR, "output", "omr", "Hasil_Scan.csv"),
    "RUBRIK_XLSX": os.path.join(BASE_DIR, "sample_data", "Kunci_Rubrik_Sample.xlsx"),
    "TEMPLATE_A": os.path.join(BASE_DIR, "templates", "LJ-A.jpg"),
    "TEMPLATE_B": os.path.join(BASE_DIR, "templates", "LJ-B.jpg"),
    "OUT_DIR": os.path.join(BASE_DIR, "output", "uraian"),
    "DPI": 160,
    "MAX_HALAMAN": 6,
    "MAKS_PER_RUN": 15,
    "JEDA_DETIK": 5,
    "MAX_PERCOBAAN": 4,
    "YAKIN_MIN": 0.6,
    "KOREKSI_ANGKA": True,
    "TURUNKAN_ANGKA_SALAH": True,
    "TOLERANSI": 0.02,
    "PAKET_MANUAL": {},  # Opsional override: {"SISWA_01": "A"}
}


def baca_rubrik(path):
    ws = load_workbook(path, data_only=True)["Rubrik_Uraian"]
    rows = list(ws.iter_rows(values_only=True))
    head = [str(h).strip() for h in rows[0]]
    idx = {h: i for i, h in enumerate(head)}
    rub = {"A": [], "B": []}
    for r in rows[1:]:
        if not r[idx["Kode_Butir"]]:
            continue
        rub[str(r[idx["Paket"]]).strip()].append({
            "kode": str(r[idx["Kode_Butir"]]).strip(),
            "soal": int(r[idx["No_Soal"]]),
            "sub": str(r[idx["Sub"]]).strip(),
            "butir": str(r[idx["Butir_Penilaian"]]),
            "acuan": str(r[idx["Acuan_Jawaban"]] or ""),
            "poin": float(r[idx["Poin"]]),
            "catatan": str(r[idx["Catatan_Penilai"]] or ""),
        })
    return rub


def baca_konfigurasi(path):
    wb = load_workbook(path, data_only=True)
    teks = {"A": {}, "B": {}}
    for r in list(wb["Soal_Teks"].iter_rows(values_only=True))[1:]:
        if r[0] and r[1]:
            teks[str(r[0]).strip()][int(r[1])] = str(r[2] or "")

    ha = {"A": {}, "B": {}}
    for r in list(wb["Angka_Akhir"].iter_rows(values_only=True))[1:]:
        if r[0] and r[1] and r[3]:
            ha[str(r[0]).strip()][(int(r[1]), str(r[2] or "-").strip() or "-")] = (
                str(r[3]).strip(), float(r[4]), float(r[5] or 0.02), str(r[6] or ""), str(r[7] or "")
            )

    topik = "Fisika SMA"
    if "Info" in wb.sheetnames:
        for r in wb["Info"].iter_rows(values_only=True):
            if r[0] and str(r[0]).strip().lower() == "topik" and r[1]:
                topik = str(r[1])

    aturan = []
    if "Aturan_Umum" in wb.sheetnames:
        for r in wb["Aturan_Umum"].iter_rows(min_row=2, values_only=True):
            s = str(r[0] or "").strip()
            if s.upper().startswith("PERLU KEPUTUSAN"):
                break
            if re.match(r"^\d+\.", s):
                aturan.append(s)
    return {"soal_teks": teks, "hasil_akhir": ha, "topik": topik, "aturan": aturan}


def _norm_satuan(s):
    return str(s or "").lower().replace(" ", "").replace("^", "").replace("³", "3").replace("²", "2").replace("joule", "j")


def baca_hasil_scan(path):
    info = {}
    if not os.path.exists(path):
        return info
    with open(path, encoding="utf-8-sig") as fh:
        for row in csv.DictReader(fh):
            info[row["ID_Siswa"].strip()] = {
                "paket": (row.get("Paket") or "").strip().upper(),
                "kelas": (row.get("Kelas") or "").strip(),
            }
    return info


def render_semua_halaman(pdf_path, dpi):
    try:
        import fitz
        doc = fitz.open(pdf_path)
        out = []
        for pg in doc:
            pix = pg.get_pixmap(dpi=dpi, alpha=False)
            img = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, pix.n)
            out.append(cv2.cvtColor(img, cv2.COLOR_RGB2BGR) if pix.n == 3 else cv2.cvtColor(img, cv2.COLOR_GRAY2BGR))
        return out
    except ImportError:
        pass
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(["pdftoppm", "-r", str(dpi), "-png", pdf_path, os.path.join(d, "p")], check=True)
        return [cv2.imread(f) for f in sorted(glob.glob(os.path.join(d, "p*.png")))]


def titik_potong_halaman1(img, aligner):
    """Memotong kop, nama siswa, dan kotak PG agar identitas siswa tidak terkirim ke AI."""
    h, _ = img.shape[:2]
    fallback = int(0.535 * h)
    if aligner is None:
        return fallback
    try:
        g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        H, n = aligner._homog(g, aligner.kdA)
        if H is None or n < 60:
            return fallback
        p = np.linalg.inv(H) @ np.array([850.0, 1345.0, 1.0])
        y = int(p[1] / p[2])
        return y if 0.3 * h < y < 0.7 * h else fallback
    except Exception:
        return fallback


def siapkan_gambar(pdf_path, aligner, cfg):
    halaman = render_semua_halaman(pdf_path, cfg["DPI"])[: cfg["MAX_HALAMAN"]]
    hasil = []
    for i, img in enumerate(halaman):
        if i == 0:
            img = img[titik_potong_halaman1(img, aligner):, :]
        gray_im = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        if i > 0 and (gray_im < 120).mean() < 0.0005:
            continue
        hasil.append(img)
    return hasil


def susun_prompt(paket, rubrik, konf):
    baris = [
        f"Kamu adalah asisten guru Fisika SMA yang menilai JAWABAN URAIAN tulisan tangan siswa ({konf['topik']}).\n"
        "Gambar terlampir adalah halaman jawaban SATU siswa berurutan (bagian identitas sudah dipotong).\n"
        f"Paket soal: {paket}.\n",
        "ATURAN PENILAIAN:\n"
        "- Nilai setiap BUTIR rubrik: terpenuhi = true/false berdasarkan tulisan siswa.\n"
        "- Cara penyelesaian lain yang benar diterima; coretan diabaikan.\n"
        "- bukti: kutipan singkat (maks 12 kata) atau 'tidak ditemukan'.\n"
        "- yakin: skor keyakinan 0..1.\n"
    ]
    if konf.get("aturan"):
        baris.append("ATURAN KHUSUS RUBRIK:\n" + "\n".join(konf["aturan"]) + "\n")

    for no in sorted({b["soal"] for b in rubrik}):
        baris.append(f"\n=== SOAL {no} === {konf['soal_teks'][paket].get(no, '')}")
        for b in rubrik:
            if b["soal"] == no:
                ac = f" | acuan: {b['acuan']}" if b["acuan"] else ""
                cat = f" | catatan: {b['catatan']}" if b["catatan"] else ""
                baris.append(f"- [{b['kode']}] {b['butir']}{ac}{cat}")

    daftar = []
    for (sl, sub) in sorted(konf["hasil_akhir"][paket].keys()):
        _, _, _, satuan, ket = konf["hasil_akhir"][paket][(sl, sub)]
        nama = f"soal {sl}" + ("" if sub == "-" else f", sub '{sub}'")
        daftar.append(f"- {nama}" + (f": {ket}" if ket else "") + (f" (satuan {satuan})" if satuan else ""))

    baris.append("\nANGKA AKHIR: salin angka akhir (bilangan) dan satuan yang ditulis siswa:\n" + "\n".join(daftar))
    baris.append(
        '\nBALAS HANYA DENGAN 1 OBJEK JSON VALID:\n'
        '{"butir": [{"kode": "...", "terpenuhi": true, "bukti": "...", "yakin": 0.9}], '
        '"angka_akhir": [{"soal": 3, "sub": "a", "nilai": 480000, "satuan": "J"}], "catatan": ""}'
    )
    return "\n".join(baris)


def parse_json(teks):
    teks = re.sub(r"^```(?:json)?\s*|\s*```$", "", teks.strip())
    a, b = teks.find("{"), teks.rfind("}")
    kandidat = teks[a:b + 1]
    try:
        return json.loads(kandidat)
    except json.JSONDecodeError:
        x = re.sub(r",\s*([}\]])", r"\1", kandidat)
        try:
            return json.loads(x)
        except json.JSONDecodeError:
            y = re.sub(r"\btrue\b", "True", re.sub(r"\bfalse\b", "False", re.sub(r"\bnull\b", "None", x)))
            return ast.literal_eval(y)


def panggil_gemini(prompt, jpegs, cfg):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{cfg['MODEL']}:generateContent"
    parts = [{"inlineData": {"mimeType": "image/jpeg", "data": base64.b64encode(j).decode()}} for j in jpegs]
    parts.append({"text": prompt})
    payload = {"contents": [{"parts": parts}], "generationConfig": {"temperature": 0, "responseMimeType": "application/json"}}
    err = ""
    for i in range(cfg["MAX_PERCOBAAN"]):
        payload["generationConfig"]["temperature"] = 0 if i == 0 else 0.3
        r = requests.post(url, headers={"x-goog-api-key": cfg["API_KEY"], "Content-Type": "application/json"},
                          data=json.dumps(payload), timeout=180)
        if r.status_code == 200:
            cands = (((r.json().get("candidates") or [{}])[0]).get("content") or {}).get("parts") or []
            teks = "".join(p.get("text", "") for p in cands if not p.get("thought")).strip()
            if teks:
                try:
                    return parse_json(teks)
                except Exception as e:
                    err = f"JSON rusak ({e})"
        else:
            err = f"HTTP {r.status_code}: {r.text[:180]}"
        time.sleep(15 * (i + 1))
    raise RuntimeError(err)


def hitung_skor(paket, rubrik, resp, cfg, konf):
    nilai_butir = {str(b.get("kode", "")).strip(): b for b in (resp.get("butir") or [])}
    teks_butir = {b["kode"]: b["butir"] for b in rubrik}
    angka = {}
    for a in (resp.get("angka_akhir") or []):
        try:
            angka[(int(a.get("soal")), str(a.get("sub") or "-").strip() or "-")] = (a.get("nilai"), a.get("satuan"))
        except (TypeError, ValueError):
            continue

    flags, override = [], {}
    for (soal, sub), (kode, kunci, tol_baris, satuan_kunci, _) in konf["hasil_akhir"][paket].items():
        tol = tol_baris or cfg["TOLERANSI"]
        v, sat = angka.get((soal, sub), (None, None))
        try:
            v = float(v) if v is not None else None
        except (TypeError, ValueError):
            v = None
        terpenuhi = bool(nilai_butir.get(kode, {}).get("terpenuhi"))
        if v is None:
            if terpenuhi:
                flags.append(f"No{soal}{sub}: angka akhir tidak terbaca")
            continue

        cocok = abs(abs(v) - kunci) <= tol * kunci
        butuh_satuan = "satuan" in teks_butir.get(kode, "").lower() and bool(satuan_kunci)
        satuan_ok = (not butuh_satuan) or _norm_satuan(sat) == _norm_satuan(satuan_kunci)

        if cocok and not satuan_ok:
            flags.append(f"No{soal}{sub}: angka cocok tetapi satuan salah/hilang ({sat})")
        elif cocok and not terpenuhi and cfg["KOREKSI_ANGKA"]:
            override[kode] = (True, "angka cocok kunci (dikoreksi kode)")
        elif not cocok and terpenuhi and cfg["TURUNKAN_ANGKA_SALAH"]:
            override[kode] = (False, f"angka {v:g} != kunci {kunci:g} (diturunkan kode)")
            flags.append(f"No{soal}{sub}: angka {v:g} != {kunci:g}")

    skor_soal, detail = {}, []
    for b in rubrik:
        r = nilai_butir.get(b["kode"]) or {}
        terpenuhi = bool(r.get("terpenuhi"))
        bukti = str(r.get("bukti") or "(tidak dinilai)")
        try:
            yakin = float(r.get("yakin", 0.0))
        except (TypeError, ValueError):
            yakin = 0.0
        fl = ""
        if b["kode"] in override:
            terpenuhi, fl = override[b["kode"]]
        if yakin < cfg["YAKIN_MIN"]:
            fl = (fl + "; " if fl else "") + f"yakin rendah ({yakin:.2f})"
            flags.append(f"{b['kode']}: yakin rendah")
        poin = b["poin"] if terpenuhi else 0.0
        skor_soal[b["soal"]] = skor_soal.get(b["soal"], 0.0) + poin
        detail.append([b["kode"], int(terpenuhi), poin, b["poin"], bukti, round(yakin, 2), fl])

    return skor_soal, sum(skor_soal.values()), sum(b["poin"] for b in rubrik), detail, flags


def main(cfg=None, mode="nilai"):
    cfg = dict(CONFIG, **(cfg or {}))
    os.makedirs(cfg["OUT_DIR"], exist_ok=True)
    cache_dir = os.path.join(cfg["OUT_DIR"], "cache")
    dry_dir = os.path.join(cfg["OUT_DIR"], "dryrun")
    os.makedirs(cache_dir, exist_ok=True)
    if mode == "nilai" and not cfg["API_KEY"]:
        raise ValueError("Set GEMINI_API_KEY di .env dulu.")
    if mode == "dryrun":
        os.makedirs(dry_dir, exist_ok=True)

    rubrik = baca_rubrik(cfg["RUBRIK_XLSX"])
    konf = baca_konfigurasi(cfg["RUBRIK_XLSX"])
    info = baca_hasil_scan(cfg["HASIL_SCAN_CSV"])

    aligner = None
    try:
        from omr_koreksi import Aligner
        tA, tB = cv2.imread(cfg["TEMPLATE_A"]), cv2.imread(cfg["TEMPLATE_B"])
        if tA is not None and tB is not None:
            aligner = Aligner(tA, tB)
    except Exception:
        pass

    pdfs = sorted(glob.glob(os.path.join(cfg["PDF_DIR"], "**", "*.pdf"), recursive=True))
    rows_hasil, rows_detail, baru = [], [], 0
    for i, p in enumerate(pdfs, 1):
        fn = os.path.basename(p)
        sid = re.sub(r"\.pdf$", "", fn, flags=re.I)
        meta = info.get(sid, {})
        paket = str(cfg["PAKET_MANUAL"].get(sid) or meta.get("paket") or "").strip().upper()
        if paket not in ("A", "B"):
            continue
        cache_file = os.path.join(cache_dir, f"{sid}.json")
        if mode == "nilai" and os.path.exists(cache_file):
            resp = json.load(open(cache_file, encoding="utf-8"))
        else:
            gambar = siapkan_gambar(p, aligner, cfg)
            prompt = susun_prompt(paket, rubrik[paket], konf)
            if mode == "dryrun":
                for j, g in enumerate(gambar, 1):
                    cv2.imwrite(os.path.join(dry_dir, f"{sid}_hal{j}.jpg"), g)
                continue
            if baru >= cfg["MAKS_PER_RUN"]:
                continue
            jpegs = [cv2.imencode(".jpg", g, [cv2.IMWRITE_JPEG_QUALITY, 85])[1].tobytes() for g in gambar]
            resp = panggil_gemini(prompt, jpegs, cfg)
            json.dump(resp, open(cache_file, "w", encoding="utf-8"), ensure_ascii=False)
            baru += 1
            time.sleep(cfg["JEDA_DETIK"])

        skor_soal, total, maks, detail, flags = hitung_skor(paket, rubrik[paket], resp, cfg, konf)
        rows_hasil.append([sid, fn, paket, meta.get("kelas", ""),
                           *[round(skor_soal.get(n, 0.0), 2) for n in range(1, 6)],
                           round(total, 2), maks, "YA" if flags else "", "; ".join(flags)])
        rows_detail += [[sid, paket] + d for d in detail]

    if mode == "nilai":
        with open(os.path.join(cfg["OUT_DIR"], "Hasil_Uraian.csv"), "w", newline="", encoding="utf-8-sig") as fh:
            w = csv.writer(fh)
            w.writerow(["ID_Siswa", "Nama_File", "Paket", "Kelas", "Soal_1", "Soal_2", "Soal_3", "Soal_4", "Soal_5",
                        "Total_Uraian", "Skor_Maks", "Perlu_Cek", "Catatan"])
            w.writerows(rows_hasil)
        with open(os.path.join(cfg["OUT_DIR"], "Detail_Butir.csv"), "w", newline="", encoding="utf-8-sig") as fh:
            w = csv.writer(fh)
            w.writerow(["ID_Siswa", "Paket", "Kode_Butir", "Terpenuhi", "Poin_Diperoleh", "Poin_Maks", "Bukti", "Yakin", "Catatan_Kode"])
            w.writerows(rows_detail)


if __name__ == "__main__":
    main(mode="dryrun")
