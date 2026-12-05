# Sistem Koreksi & Analisis Ujian Otomatis (Hybrid OMR + LLM + Psikometri)

Sistem koreksi otomatis lembar jawab fisika (Pilihan Ganda Biasa, Pilihan Ganda Kompleks, dan Uraian tulisan tangan) dari hasil scan PDF hingga analisis butir soal dan konversi skor relatif model TKA.

Dirancang dengan pendekatan **Hybrid Pipeline**:
1. **Computer Vision klasik (OpenCV)** untuk membaca gelembung Pilihan Ganda (cepat, deterministik, 100% gratis tanpa kuota API).
2. **Multimodal LLM (Gemini)** berbasis rubrik terstruktur untuk menilai uraian tulisan tangan, dilengkapi **verifikasi angka & satuan secara deterministik oleh Python**.
3. **Google Apps Script** untuk koreksi skor berbobot/parsial, soal bonus, analisis butir soal ($P$, $D$, $r$ Pearson), dan standarisasi nilai relatif (TKA / Z-Score).

---

## Alur Sistem (Architecture & Workflow)

```mermaid
flowchart TD
    A[Scan Lembar Jawab PDF] --> B[omr_koreksi.py - OpenCV]
    A --> C[nilai_uraian.py - Gemini Vision]

    subgraph OMR_Engine [1. OMR Pilihan Ganda - Tanpa AI]
        B --> B1[SIFT + RANSAC Homography Alignment]
        B1 --> B2[Deteksi Kode Soal A/B via IoU]
        B2 --> B3[Kalibrasi Gelembung HoughCircles + K-Means]
        B3 --> B4[Estimasi Noise Adaptif dari Butir Kosong]
        B4 --> B5[Hasil_Scan.csv + Gambar Overlay Verifikasi]
    end

    subgraph Essay_Engine [2. Penilaian Uraian Berbasis Rubrik]
        C --> C1[Crop Kop & Identitas Siswa - Privacy First]
        C1 --> C2[Gemini Cek Keterpenuhan Per Butir Rubrik]
        C2 --> C3[Verifikasi Angka Akhir & Satuan vs Angka_Akhir.xlsx]
        C3 --> C4[Hasil_Uraian.csv + Detail_Butir.csv]
    end

    B5 --> D[Google Sheets + Koreksi_Analisis.gs]
    subgraph Psychometric_Engine [3. Koreksi, Analisis Butir & Skor TKA]
        D --> D1[Skor PG Biasa & PG Kompleks Parsial + Soal Bonus]
        D1 --> D2[Analisis Butir: Tingkat Kesukaran P, Daya Pembeda D, Validitas r]
        D2 --> D3[Skor Berbobot Kesukaran, Z-Score, Skor TKA 500±100 & Ringkasan Kelas]
    end
```

---

## Fitur Unggulan

### 1. OMR Engine (`src/omr_koreksi.py`)
- **Perspective Alignment (SIFT + RANSAC Homography):** Meluruskan hasil foto/scan lembar jawab yang miring atau terpotong ke koordinat template `LJ-A.jpg` / `LJ-B.jpg`.
- **Deteksi Paket Otomatis:** Membandingkan area `LJ KODE SOAL` menggunakan *Intersection over Union (IoU)* untuk membedakan Paket A dan Paket B.
- **Adaptive Noise & Mark Thresholding:** Mengukur tingkat kotor/bintik kertas dari area gelembung kosong (nomor 21–50), sekaligus membedakan gaya menghitamkan penuh vs tanda silang (`X`).
- **Audit Trail Visual:** Menghasilkan gambar `overlay` (hijau = terpilih, oranye = coretan diabaikan, merah = `RAGU`) untuk pengecekan cepat guru.

### 2. Rubric-Based Essay Grader (`src/nilai_uraian.py`)
- **Privacy-First Cropping:** Otomatis memotong bagian atas halaman 1 (nama siswa, kelas, dan gelembung) menggunakan transformasi homografi sebelum gambar dikirim ke API.
- **LLM Evaluates Criteria, Code Computes Score:** AI tidak diminta memberi skor total secara langsung, melainkan mengecek tiap butir rubrik (`terpenuhi: true/false`, bukti kutipan, tingkat keyakinan) dari file Excel.
- **Deterministic Numeric & Unit Verification:** Angka akhir dan satuan yang disalin AI dicek ulang oleh Python terhadap tab `Angka_Akhir` (lengkap dengan toleransi dan aturan pembulatan angka penting).
- **Dry-Run & Caching:** Mendukung `mode="dryrun"` untuk mengecek hasil pemotongan gambar sebelum memanggil API, serta caching JSON per siswa agar hemat kuota.

### 3. Analisis Butir & Penilaian Relatif (`apps_script/Koreksi_Analisis.gs`)
- **Penilaian PG Kompleks Adil:** Mendukung skor parsial dengan penalti ringan (`0.5` per opsi salah) dan pengaman anti-tebak semua opsi.
- **Dukungan Soal Bonus:** Konfigurasi nomor bonus per paket jika ditemukan kesalahan cetak.
- **Analisis Butir Soal Otomatis:** Menghitung Indeks Kesukaran ($P$), Daya Pembeda ($D$ kelompok atas-bawah 27%), Validitas ($r$ Pearson), dan rekomendasi tindak lanjut bank soal.
- **Skoring Model TKA (Relatif):** Pembobotan tingkat kesukaran soal ($w = 1 + (1 - P)$), normalisasi $Z$-Score per paket, konversi skala TKA ($500 \pm 100$), dan ringkasan statistik per kelas.

---

## Cara Menjalankan

### 1. Persiapan Lingkungan (Lokal / Google Colab)
```bash
git clone https://github.com/USERNAME/automated-physics-grading.git
cd automated-physics-grading
pip install -r requirements.txt
```

Salin `.env.example` menjadi `.env` lalu isi API Key Gemini Anda:
```bash
cp .env.example .env
```

### 2. Menjalankan OMR Pilihan Ganda
Letakkan file PDF lembar jawab di `data/pdf/`, lalu jalankan:
```bash
python src/omr_koreksi.py
```
Output akan tersimpan di `output/omr/Hasil_Scan.csv`, `perlu_dicek.csv`, dan folder `overlay/`.

### 3. Menjalankan Penilaian Uraian
1. Cek hasil pemotongan gambar (tanpa memanggil API) dengan `dryrun`:
   ```python
   from src.nilai_uraian import main
   main(mode="dryrun")
   ```
2. Jika posisi pemotongan sudah tepat, jalankan penilaian penuh:
   ```python
   main(mode="nilai")
   ```
Output tersimpan di `output/uraian/Hasil_Uraian.csv` dan `Detail_Butir.csv`.

### 4. Analisis Butir & Nilai TKA di Google Sheets
1. Impor `Hasil_Scan.csv` serta kunci jawaban `Kunci_A` dan `Kunci_B` ke Google Sheets.
2. Buka **Extensions > Apps Script**, tempel `apps_script/Koreksi_Analisis.gs`.
3. Jalankan menu **Koreksi & Analisis PG > Jalankan Semua**.
