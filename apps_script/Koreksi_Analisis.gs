/**
 * Koreksi_Analisis.gs
 * Sistem Koreksi PG (Biasa + Kompleks), Soal Bonus, Analisis Butir, Skor TKA/Relatif, & Ringkasan Kelas.
 *
 * Kompatibel dengan output CSV dari `omr_koreksi.py` (tab Hasil_Scan):
 *  A ID_Siswa | B Nama_File | C Paket | D..W No_1..No_20 | X Nama_Siswa | Y Kelas | Z Catatan
 */

/* =====================================================================
 * KONFIGURASI
 * ===================================================================== */

const CONFIG_KOREKSI = {
  SHEET_INPUT: "Hasil_Scan",
  SHEET_KUNCI_A: "Kunci_A",
  SHEET_KUNCI_B: "Kunci_B",
  SHEET_OUTPUT: "Hasil_Koreksi",
  SHEET_ANALISIS: "Analisis_Butir",
  SHEET_TKA: "Nilai_TKA_Relatif",
  SHEET_RINGKASAN: "Ringkasan_Kelas",
  JUMLAH_SOAL: 20,
  MODE_PG_KOMPLEKS: "PARSIAL", // "PARSIAL" (penalti ringan 0.5) atau "MUTLAK"
  RELATIF_MEAN: 75,            // Target rata-rata Nilai Relatif (skala 0-100)
  RELATIF_SD: 10,              // Target simpangan baku Nilai Relatif
  BONUS: { A: [], B: [] }      // Contoh jika ada bonus: { A: [15, 17, 18], B: [15, 17, 18] }
};

// Indeks kolom Hasil_Scan (0-based)
const KOL_SCAN = { ID: 0, FILE: 1, PAKET: 2, NO1: 3, NAMA: 23, KELAS: 24, CATATAN: 25 };

/* =====================================================================
 * MENU GOOGLE SHEETS
 * ===================================================================== */

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu("Koreksi & Analisis PG")
      .addItem("1. Buat / Cek Template Tab", "buatTemplateKoreksi")
      .addItem("2. Koreksi Jawaban (1-20)", "koreksiJawabanPG")
      .addItem("3. Analisis Butir Soal", "analisisButirSoal")
      .addItem("4. Nilai Relatif & TKA", "hitungNilaiRelatifTKA")
      .addItem("5. Ringkasan per Kelas", "ringkasanPerKelas")
      .addSeparator()
      .addItem("Jalankan Semua", "jalankanSemuaProses")
      .addToUi();
  } catch (e) {
    Logger.log("onOpen dilewati karena dijalankan di luar UI Sheets.");
  }
}

/**
 * Menjalankan seluruh pipeline evaluasi secara berurutan (Koreksi -> Analisis -> TKA -> Ringkasan).
 */
function jalankanSemuaProses() {
  const hasil = koreksiJawabanPG_(true);
  SpreadsheetApp.flush();
  analisisButirSoal_(true);
  SpreadsheetApp.flush();
  hitungNilaiRelatifTKA_(true);
  SpreadsheetApp.flush();
  ringkasanPerKelas_(true);
  SpreadsheetApp.flush();

  let pesan = `Selesai untuk ${hasil.jumlahSiswa} siswa. Cek tab Hasil_Koreksi, Analisis_Butir, Nilai_TKA_Relatif, Ringkasan_Kelas.`;
  if (hasil.jumlahRagu > 0) {
    pesan += ` PERHATIAN: masih ada ${hasil.jumlahRagu} nomor non-bonus berstatus RAGU (dihitung 0).`;
  }
  tampilkanPesan_(pesan);
}

/* =====================================================================
 * 1. TEMPLATE TAB
 * ===================================================================== */

function buatTemplateKoreksi() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const nomorCols = Array.from({ length: CONFIG_KOREKSI.JUMLAH_SOAL }, (_, i) => `No_${i + 1}`);

  let sheetInput = ss.getSheetByName(CONFIG_KOREKSI.SHEET_INPUT);
  if (!sheetInput) sheetInput = ss.insertSheet(CONFIG_KOREKSI.SHEET_INPUT);
  const headerInput = ["ID_Siswa", "Nama_File", "Paket", ...nomorCols, "Nama_Siswa", "Kelas", "Catatan"];
  pastikanKolom_(sheetInput, headerInput.length);
  sheetInput.getRange(1, 1, 1, headerInput.length).setValues([headerInput]).setFontWeight("bold");

  for (const namaTab of [CONFIG_KOREKSI.SHEET_KUNCI_A, CONFIG_KOREKSI.SHEET_KUNCI_B]) {
    let sheetKunci = ss.getSheetByName(namaTab);
    if (!sheetKunci) sheetKunci = ss.insertSheet(namaTab);
    if (sheetKunci.getLastRow() === 0) {
      const rowsKunci = [["No", "Kunci"]];
      for (let i = 1; i <= CONFIG_KOREKSI.JUMLAH_SOAL; i++) rowsKunci.push([i, ""]);
      sheetKunci.getRange(1, 1, rowsKunci.length, 2).setValues(rowsKunci);
      sheetKunci.getRange(1, 1, 1, 2).setFontWeight("bold");
    }
  }

  tampilkanPesan_(
    `Template siap. Isi ${CONFIG_KOREKSI.SHEET_KUNCI_A} dan ${CONFIG_KOREKSI.SHEET_KUNCI_B}, lalu impor/isi data di ${CONFIG_KOREKSI.SHEET_INPUT}.`
  );
}

/* =====================================================================
 * 2. KOREKSI PILIHAN GANDA (BIASA, KOMPLEKS, & BONUS)
 * ===================================================================== */

function koreksiJawabanPG() {
  koreksiJawabanPG_(false);
}

function nomorBonus_(paket) {
  return (CONFIG_KOREKSI.BONUS && CONFIG_KOREKSI.BONUS[paket]) || [];
}

function koreksiJawabanPG_(silent) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetInput = ss.getSheetByName(CONFIG_KOREKSI.SHEET_INPUT);
  if (!sheetInput) throw new Error(`Tab "${CONFIG_KOREKSI.SHEET_INPUT}" tidak ditemukan.`);

  const lastRowInput = sheetInput.getLastRow();
  const lastColInput = sheetInput.getLastColumn();
  if (lastRowInput < 2) throw new Error(`Belum ada data siswa di tab "${CONFIG_KOREKSI.SHEET_INPUT}".`);

  const mapKunci = {};
  const sheetKunciA = ss.getSheetByName(CONFIG_KOREKSI.SHEET_KUNCI_A);
  const sheetKunciB = ss.getSheetByName(CONFIG_KOREKSI.SHEET_KUNCI_B);
  if (sheetKunciA) mapKunci["A"] = bacaKunciDariTab_(sheetKunciA);
  if (sheetKunciB) mapKunci["B"] = bacaKunciDariTab_(sheetKunciB);
  if (Object.keys(mapKunci).length === 0) {
    throw new Error(`Tab "${CONFIG_KOREKSI.SHEET_KUNCI_A}" maupun "${CONFIG_KOREKSI.SHEET_KUNCI_B}" tidak ditemukan.`);
  }

  let sheetOutput = ss.getSheetByName(CONFIG_KOREKSI.SHEET_OUTPUT);
  if (!sheetOutput) sheetOutput = ss.insertSheet(CONFIG_KOREKSI.SHEET_OUTPUT);

  const N = CONFIG_KOREKSI.JUMLAH_SOAL;
  const nomorCols = Array.from({ length: N }, (_, i) => `No_${i + 1}`);
  const headerOutput = [
    "ID_Siswa", "Nama_Siswa", "Paket",
    ...nomorCols,
    "Benar_Penuh", "Parsial", "Salah", "Kosong", "Total_Skor", "Nilai", "Keterangan", "Kelas"
  ];

  sheetOutput.clear();
  pastikanKolom_(sheetOutput, headerOutput.length);
  sheetOutput.getRange(1, 1, 1, headerOutput.length).setValues([headerOutput]).setFontWeight("bold");

  const dataInput = sheetInput.getRange(1, 1, lastRowInput, lastColInput).getValues();
  const hasilRows = [];
  const bgRows = [];
  let jumlahRagu = 0;

  for (let r = 1; r < dataInput.length; r++) {
    const row = dataInput[r];
    const idSiswa = String(row[KOL_SCAN.ID] || "").trim();
    const paketRaw = String(row[KOL_SCAN.PAKET] || "").trim().toUpperCase();
    const paket = paketRaw.includes("A") ? "A" : (paketRaw.includes("B") ? "B" : paketRaw);
    const namaSiswa = String(row[KOL_SCAN.NAMA] || row[KOL_SCAN.ID] || row[KOL_SCAN.FILE] || "").trim();
    const kelas = ambilKelas_(row[KOL_SCAN.KELAS], idSiswa, row[KOL_SCAN.FILE]);

    let adaJawaban = false;
    for (let q = 0; q < N; q++) {
      if (String(row[KOL_SCAN.NO1 + q] || "").trim() !== "") { adaJawaban = true; break; }
    }
    if (!idSiswa && !namaSiswa && !paket && !adaJawaban) continue;

    const kunciPaket = mapKunci[paket];
    if (!kunciPaket) {
      hasilRows.push([
        idSiswa, namaSiswa, paket || "-", ...Array(N).fill(0),
        0, 0, 0, 0, 0, 0, `Kunci Paket "${paket}" tidak ditemukan`, kelas
      ]);
      bgRows.push([
        "#ffffff", "#ffffff", "#fff2cc", ...Array(N).fill("#fff2cc"),
        "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#fff2cc", "#ffffff"
      ]);
      continue;
    }

    const bonusPaket = nomorBonus_(paket);
    const skorPerNomor = [];
    const bgPerNomor = [];
    let jmlBenarPenuh = 0, jmlParsial = 0, jmlSalah = 0, jmlKosong = 0, totalSkor = 0;

    for (let q = 0; q < N; q++) {
      const jawabSiswa = normalisasiJawaban_(row[KOL_SCAN.NO1 + q]);
      const kunci = kunciPaket[q];

      let resSoal;
      if (bonusPaket.indexOf(q + 1) !== -1) {
        resSoal = { skor: 1, warna: "#cfe2f3" }; // Biru muda (Soal Bonus)
      } else {
        if (jawabSiswa === "KOSONG") jmlKosong++;
        if (jawabSiswa === "RAGU") jumlahRagu++;
        resSoal = hitungSkorSoal_(jawabSiswa, kunci, CONFIG_KOREKSI.MODE_PG_KOMPLEKS);
      }

      skorPerNomor.push(resSoal.skor);
      bgPerNomor.push(resSoal.warna);
      totalSkor += resSoal.skor;

      if (resSoal.skor === 1) jmlBenarPenuh++;
      else if (resSoal.skor > 0) jmlParsial++;
      else jmlSalah++;
    }

    totalSkor = Math.round(totalSkor * 100) / 100;
    const nilai = Math.round((totalSkor / N) * 100 * 10) / 10;

    hasilRows.push([
      idSiswa, namaSiswa, paket, ...skorPerNomor,
      jmlBenarPenuh, jmlParsial, jmlSalah, jmlKosong, totalSkor, nilai, "OK", kelas
    ]);
    bgRows.push([
      "#ffffff", "#ffffff", "#ffffff", ...bgPerNomor,
      "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff"
    ]);
  }

  if (hasilRows.length > 0) {
    pastikanBaris_(sheetOutput, hasilRows.length + 1);
    const rangeOutput = sheetOutput.getRange(2, 1, hasilRows.length, headerOutput.length);
    rangeOutput.setValues(hasilRows);
    rangeOutput.setBackgrounds(bgRows);
  }

  if (!silent) {
    let pesan = `Koreksi selesai untuk ${hasilRows.length} siswa di tab "${CONFIG_KOREKSI.SHEET_OUTPUT}".`;
    if (jumlahRagu > 0) pesan += ` Masih ada ${jumlahRagu} nomor RAGU (dihitung 0).`;
    tampilkanPesan_(pesan);
  }
  return { jumlahSiswa: hasilRows.length, jumlahRagu: jumlahRagu };
}

/**
 * Menghitung skor per butir (0 s.d. 1).
 * PG Biasa: 1 atau 0. PG Kompleks (mode PARSIAL): penalti ringan 0.5 per opsi salah.
 */
function hitungSkorSoal_(jawabSiswa, kunci, mode) {
  if (jawabSiswa === "KOSONG" || jawabSiswa === "RAGU") return { skor: 0, warna: "#f4cccc" };
  if (jawabSiswa === kunci) return { skor: 1, warna: "#d9ead3" };
  if (mode !== "PARSIAL") return { skor: 0, warna: "#f4cccc" };

  const setKunci = new Set(kunci.split(",").filter(Boolean));
  const arrJawab = jawabSiswa.split(",").filter(Boolean);

  if (setKunci.size <= 1 || arrJawab.length >= 5) return { skor: 0, warna: "#f4cccc" };

  let cocok = 0, salahPilih = 0;
  for (const opsi of arrJawab) {
    if (setKunci.has(opsi)) cocok++;
    else salahPilih++;
  }

  const skor = Math.max(0, Math.round(((cocok - 0.5 * salahPilih) / setKunci.size) * 100) / 100);
  return skor > 0 ? { skor: skor, warna: "#fff2cc" } : { skor: 0, warna: "#f4cccc" };
}

/* =====================================================================
 * 3. ANALISIS BUTIR SOAL (P, D, VALIDITAS PEARSON)
 * ===================================================================== */

function analisisButirSoal() {
  analisisButirSoal_(false);
}

function analisisButirSoal_(silent) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetOutput = ss.getSheetByName(CONFIG_KOREKSI.SHEET_OUTPUT);
  if (!sheetOutput || sheetOutput.getLastRow() < 2) {
    throw new Error(`Tab "${CONFIG_KOREKSI.SHEET_OUTPUT}" belum ada datanya. Jalankan koreksi dulu.`);
  }

  const tipePerPaket = { A: {}, B: {} };
  for (const p of ["A", "B"]) {
    const shK = ss.getSheetByName(p === "A" ? CONFIG_KOREKSI.SHEET_KUNCI_A : CONFIG_KOREKSI.SHEET_KUNCI_B);
    const bonusSet = new Set(nomorBonus_(p));
    if (shK) {
      bacaKunciDariTab_(shK).forEach((k, idx) => {
        const jenis = k.includes(",") ? "PG Kompleks" : "PG Biasa";
        tipePerPaket[p][idx] = bonusSet.has(idx + 1) ? `${jenis} (BONUS)` : jenis;
      });
    }
  }

  const data = sheetOutput.getRange(1, 1, sheetOutput.getLastRow(), sheetOutput.getLastColumn()).getValues();
  const header = data[0].map(h => String(h || "").trim());
  const idxNo1 = header.indexOf("No_1");
  const idxTotalSkor = header.indexOf("Total_Skor");
  const idxKet = header.indexOf("Keterangan");
  if (idxNo1 === -1 || idxTotalSkor === -1 || idxKet === -1) {
    throw new Error(`Struktur "${CONFIG_KOREKSI.SHEET_OUTPUT}" belum sesuai.`);
  }

  const siswaValid = [];
  for (let r = 1; r < data.length; r++) {
    if (String(data[r][idxKet] || "").trim() !== "OK") continue;
    const paket = String(data[r][2] || "").trim().toUpperCase();
    const skorSoal = [];
    for (let q = 0; q < CONFIG_KOREKSI.JUMLAH_SOAL; q++) skorSoal.push(Number(data[r][idxNo1 + q]) || 0);
    siswaValid.push({ paket, skorSoal, totalSkor: Number(data[r][idxTotalSkor]) || 0 });
  }

  if (siswaValid.length < 2) {
    throw new Error("Minimal butuh 2 siswa valid untuk analisis butir soal.");
  }

  let sheetAnalisis = ss.getSheetByName(CONFIG_KOREKSI.SHEET_ANALISIS);
  if (!sheetAnalisis) sheetAnalisis = ss.insertSheet(CONFIG_KOREKSI.SHEET_ANALISIS);
  sheetAnalisis.clear();

  const blokData = [];
  const siswaA = siswaValid.filter(s => s.paket === "A");
  const siswaB = siswaValid.filter(s => s.paket === "B");

  if (siswaA.length >= 2) {
    blokData.push(...susunBlokAnalisis_("ANALISIS BUTIR SOAL - PAKET A", siswaA, tipePerPaket.A, nomorBonus_("A")));
    blokData.push(Array(9).fill(""));
  }
  if (siswaB.length >= 2) {
    blokData.push(...susunBlokAnalisis_("ANALISIS BUTIR SOAL - PAKET B", siswaB, tipePerPaket.B, nomorBonus_("B")));
    blokData.push(Array(9).fill(""));
  }
  const bonusGabungan = nomorBonus_("A").filter(n => nomorBonus_("B").indexOf(n) !== -1);
  blokData.push(...susunBlokAnalisis_("ANALISIS BUTIR SOAL - GABUNGAN SEMUA PAKET", siswaValid, tipePerPaket.A, bonusGabungan));

  const weights = blokData.map(row => {
    const isBold = String(row[0]).startsWith("ANALISIS BUTIR") || row[0] === "No_Soal";
    return Array(9).fill(isBold ? "bold" : "normal");
  });
  pastikanKolom_(sheetAnalisis, 9);
  pastikanBaris_(sheetAnalisis, blokData.length);
  const rangeTarget = sheetAnalisis.getRange(1, 1, blokData.length, 9);
  rangeTarget.setValues(blokData);
  rangeTarget.setFontWeights(weights);

  if (!silent) {
    tampilkanPesan_(`Analisis Butir Soal selesai (${siswaValid.length} siswa) di tab "${CONFIG_KOREKSI.SHEET_ANALISIS}".`);
  }
}

function susunBlokAnalisis_(judul, daftarSiswa, mapTipe, bonusList) {
  const n = daftarSiswa.length;
  const rows = [];
  const bonusSet = new Set(bonusList || []);

  rows.push([`${judul} (N = ${n} siswa)`, "", "", "", "", "", "", "", ""]);
  rows.push([
    "No_Soal", "Jenis_Soal", "Tingkat_Kesukaran (P)", "Kategori_P",
    "Daya_Pembeda (D)", "Kategori_D", "Validitas (r_Pearson)",
    "Status_Validitas", "Rekomendasi_Tindak_Lanjut"
  ]);

  const urut = [...daftarSiswa].sort((a, b) => b.totalSkor - a.totalSkor);
  const nKelompok = Math.max(1, Math.round(0.27 * n));
  const atas = urut.slice(0, nKelompok);
  const bawah = urut.slice(n - nKelompok);
  const semuaTotal = daftarSiswa.map(s => s.totalSkor);

  for (let q = 0; q < CONFIG_KOREKSI.JUMLAH_SOAL; q++) {
    const noSoal = q + 1;
    const semuaSkorQ = daftarSiswa.map(s => s.skorSoal[q]);
    const p = rataRata_(semuaSkorQ);
    const d = rataRata_(atas.map(s => s.skorSoal[q])) - rataRata_(bawah.map(s => s.skorSoal[q]));
    const rPearson = hitungPearson_(semuaSkorQ, semuaTotal);

    const katP = p > 0.70 ? "Mudah" : (p >= 0.30 ? "Sedang" : "Sukar");
    let katD = "Sangat Jelek";
    if (d >= 0.40) katD = "Sangat Baik";
    else if (d >= 0.30) katD = "Baik";
    else if (d >= 0.20) katD = "Cukup";
    else if (d >= 0.00) katD = "Jelek";

    const statusR = bonusSet.has(noSoal) ? "Bonus" : (rPearson >= 0.30 ? "Valid (r >= 0.30)" : "Lemah / Tidak Valid");

    let rekomendasi = "Layak Dipakai (Bank Soal)";
    if (bonusSet.has(noSoal)) rekomendasi = "Soal Bonus";
    else if (d < 0 || rPearson < 0) rekomendasi = "Buang / Cek Kunci Jawaban";
    else if (d < 0.20 || rPearson < 0.30) rekomendasi = "Perlu Revisi Soal/Pengecoh";
    else if (p > 0.85 || p < 0.15) rekomendasi = "Layak (Perhatikan Tingkat Kesukaran)";

    rows.push([
      noSoal, mapTipe[q] || "-", Math.round(p * 1000) / 1000, katP,
      Math.round(d * 1000) / 1000, katD, Math.round(rPearson * 1000) / 1000,
      statusR, rekomendasi
    ]);
  }
  return rows;
}

/* =====================================================================
 * 4. NILAI RELATIF & SKOR TKA (Z-SCORE)
 * ===================================================================== */

function hitungNilaiRelatifTKA() {
  hitungNilaiRelatifTKA_(false);
}

function hitungNilaiRelatifTKA_(silent) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetOutput = ss.getSheetByName(CONFIG_KOREKSI.SHEET_OUTPUT);
  if (!sheetOutput || sheetOutput.getLastRow() < 2) {
    throw new Error(`Tab "${CONFIG_KOREKSI.SHEET_OUTPUT}" belum ada datanya. Jalankan koreksi dulu.`);
  }

  const data = sheetOutput.getRange(1, 1, sheetOutput.getLastRow(), sheetOutput.getLastColumn()).getValues();
  const header = data[0].map(h => String(h || "").trim());
  const idxNo1 = header.indexOf("No_1");
  const idxNilai = header.indexOf("Nilai");
  const idxKet = header.indexOf("Keterangan");
  const idxKelas = header.indexOf("Kelas");
  if (idxNo1 === -1 || idxNilai === -1 || idxKet === -1) {
    throw new Error(`Struktur "${CONFIG_KOREKSI.SHEET_OUTPUT}" belum sesuai.`);
  }

  const siswaList = [];
  for (let r = 1; r < data.length; r++) {
    if (String(data[r][idxKet] || "").trim() !== "OK") continue;
    const skorSoal = [];
    for (let q = 0; q < CONFIG_KOREKSI.JUMLAH_SOAL; q++) skorSoal.push(Number(data[r][idxNo1 + q]) || 0);
    siswaList.push({
      idSiswa: data[r][0],
      namaSiswa: data[r][1],
      paket: String(data[r][2] || "").trim().toUpperCase(),
      kelas: idxKelas === -1 ? "-" : String(data[r][idxKelas] || "-").trim(),
      skorSoal: skorSoal,
      nilaiMentah: Number(data[r][idxNilai]) || 0
    });
  }

  if (siswaList.length < 2) {
    throw new Error("Minimal butuh 2 siswa valid untuk menghitung nilai relatif / TKA.");
  }

  const hitungBobot = (grup) => {
    const bobot = [];
    for (let q = 0; q < CONFIG_KOREKSI.JUMLAH_SOAL; q++) {
      bobot.push(1 + (1 - rataRata_(grup.map(s => s.skorSoal[q]))));
    }
    return bobot;
  };

  const grupA = siswaList.filter(s => s.paket === "A");
  const grupB = siswaList.filter(s => s.paket === "B");
  const bobotGabungan = hitungBobot(siswaList);
  const bobotA = grupA.length >= 3 ? hitungBobot(grupA) : bobotGabungan;
  const bobotB = grupB.length >= 3 ? hitungBobot(grupB) : bobotGabungan;

  for (const s of siswaList) {
    const w = s.paket === "A" ? bobotA : (s.paket === "B" ? bobotB : bobotGabungan);
    const totalBobotMaks = w.reduce((sum, v) => sum + v, 0);
    let skorW = 0;
    for (let q = 0; q < CONFIG_KOREKSI.JUMLAH_SOAL; q++) skorW += s.skorSoal[q] * w[q];
    s.nilaiBerbobot = totalBobotMaks > 0 ? (skorW / totalBobotMaks) * 100 : 0;
  }

  const hitungStat = (grup) => {
    const arr = grup.map(s => s.nilaiBerbobot);
    return { mean: rataRata_(arr), sd: sdPopulasi_(arr) };
  };
  const statGabungan = hitungStat(siswaList);
  const statA = grupA.length >= 3 ? hitungStat(grupA) : statGabungan;
  const statB = grupB.length >= 3 ? hitungStat(grupB) : statGabungan;

  for (const s of siswaList) {
    const st = s.paket === "A" ? statA : (s.paket === "B" ? statB : statGabungan);
    const z = st.sd === 0 ? 0 : (s.nilaiBerbobot - st.mean) / st.sd;
    s.zScore = z;
    s.skorTKA = Math.round(Math.min(1000, Math.max(100, 500 + 100 * z)));
    s.nilaiRelatif = Math.round(Math.min(100, Math.max(0, CONFIG_KOREKSI.RELATIF_MEAN + CONFIG_KOREKSI.RELATIF_SD * z)) * 10) / 10;

    if (z >= 1.0) s.kategori = "Sangat Tinggi";
    else if (z >= 0.25) s.kategori = "Tinggi";
    else if (z > -0.25) s.kategori = "Sedang";
    else if (z > -1.0) s.kategori = "Rendah";
    else s.kategori = "Sangat Rendah";
  }

  const urutRank = [...siswaList].sort((a, b) => b.skorTKA - a.skorTKA);
  const hitungKelas = {};
  urutRank.forEach((s, idx) => {
    s.peringkat = idx + 1;
    hitungKelas[s.kelas] = (hitungKelas[s.kelas] || 0) + 1;
    s.peringkatKelas = hitungKelas[s.kelas];
  });

  let sheetTKA = ss.getSheetByName(CONFIG_KOREKSI.SHEET_TKA);
  if (!sheetTKA) sheetTKA = ss.insertSheet(CONFIG_KOREKSI.SHEET_TKA);
  sheetTKA.clear();

  const headerTKA = [
    "Peringkat", "ID_Siswa", "Nama_Siswa", "Paket",
    "Nilai_Mentah (0-100)", "Nilai_Berbobot_Kesukaran (0-100)", "Z_Score",
    "Skor_TKA (Skala 500±100)", `Nilai_Relatif (Mean ${CONFIG_KOREKSI.RELATIF_MEAN})`,
    "Kategori_Relatif", "Kelas", "Peringkat_Kelas"
  ];
  const rows = urutRank.map(s => [
    s.peringkat, s.idSiswa, s.namaSiswa, s.paket, s.nilaiMentah,
    Math.round(s.nilaiBerbobot * 10) / 10, Math.round(s.zScore * 1000) / 1000,
    s.skorTKA, s.nilaiRelatif, s.kategori, s.kelas, s.peringkatKelas
  ]);

  pastikanKolom_(sheetTKA, headerTKA.length);
  sheetTKA.getRange(1, 1, 1, headerTKA.length).setValues([headerTKA]).setFontWeight("bold");
  if (rows.length > 0) {
    pastikanBaris_(sheetTKA, rows.length + 1);
    sheetTKA.getRange(2, 1, rows.length, headerTKA.length).setValues(rows);
  }

  if (!silent) {
    tampilkanPesan_(`Nilai TKA & Relatif selesai (${rows.length} siswa) di tab "${CONFIG_KOREKSI.SHEET_TKA}".`);
  }
}

/* =====================================================================
 * 5. RINGKASAN PER KELAS
 * ===================================================================== */

function ringkasanPerKelas() {
  ringkasanPerKelas_(false);
}

function ringkasanPerKelas_(silent) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shTKA = ss.getSheetByName(CONFIG_KOREKSI.SHEET_TKA);
  const shKor = ss.getSheetByName(CONFIG_KOREKSI.SHEET_OUTPUT);
  if (!shTKA || shTKA.getLastRow() < 2 || !shKor || shKor.getLastRow() < 2) {
    throw new Error("Jalankan koreksi dan hitung TKA dulu sebelum membuat ringkasan kelas.");
  }

  const r1 = v => Math.round(v * 10) / 10;
  const urutKelas = (a, b) => a.localeCompare(b, undefined, { numeric: true });

  const t = shTKA.getDataRange().getValues();
  const th = t[0].map(h => String(h || "").trim());
  const iKelas = th.indexOf("Kelas");
  const iMentah = th.indexOf("Nilai_Mentah (0-100)");
  const iTKA = th.indexOf("Skor_TKA (Skala 500±100)");
  const iRel = th.findIndex(h => h.startsWith("Nilai_Relatif"));
  const iKat = th.indexOf("Kategori_Relatif");

  const grup = {};
  for (let r = 1; r < t.length; r++) {
    const k = String(t[r][iKelas] || "-").trim();
    if (!grup[k]) grup[k] = [];
    grup[k].push({
      mentah: Number(t[r][iMentah]) || 0,
      rel: Number(t[r][iRel]) || 0,
      tka: Number(t[r][iTKA]) || 0,
      kat: String(t[r][iKat] || "")
    });
  }
  const kelasList = Object.keys(grup).sort(urutKelas);
  const semua = [].concat(...kelasList.map(k => grup[k]));

  const kategori = ["Sangat Tinggi", "Tinggi", "Sedang", "Rendah", "Sangat Rendah"];
  const header1 = [
    "Kelas", "Jumlah_Siswa", "Rata2_Nilai_Mentah", "Rata2_Nilai_Relatif",
    "Rata2_Skor_TKA", "SD_Skor_TKA", "Skor_TKA_Tertinggi", "Skor_TKA_Terendah", ...kategori
  ];
  const barisRingkas = (label, arr) => [
    label, arr.length,
    r1(rataRata_(arr.map(s => s.mentah))), r1(rataRata_(arr.map(s => s.rel))),
    r1(rataRata_(arr.map(s => s.tka))), r1(sdPopulasi_(arr.map(s => s.tka))),
    Math.max(...arr.map(s => s.tka)), Math.min(...arr.map(s => s.tka)),
    ...kategori.map(c => arr.filter(s => s.kat === c).length)
  ];
  const data1 = kelasList.map(k => barisRingkas(k, grup[k]));
  data1.push(barisRingkas("SEMUA KELAS", semua));

  const d = shKor.getDataRange().getValues();
  const dh = d[0].map(h => String(h || "").trim());
  const iNo1 = dh.indexOf("No_1");
  const iKetK = dh.indexOf("Keterangan");
  const iKelasK = dh.indexOf("Kelas");
  const N = CONFIG_KOREKSI.JUMLAH_SOAL;

  const skorKelas = {};
  for (let r = 1; r < d.length; r++) {
    if (String(d[r][iKetK] || "").trim() !== "OK") continue;
    const k = String(d[r][iKelasK] || "-").trim();
    if (!skorKelas[k]) skorKelas[k] = [];
    const sk = [];
    for (let q = 0; q < N; q++) sk.push(Number(d[r][iNo1 + q]) || 0);
    skorKelas[k].push(sk);
  }
  const kelasP = Object.keys(skorKelas).sort(urutKelas);
  const semuaSkor = [].concat(...kelasP.map(k => skorKelas[k]));
  const barisP = (label, arr) => {
    const row = [label, arr.length];
    for (let q = 0; q < N; q++) row.push(Math.round(rataRata_(arr.map(s => s[q])) * 100) / 100);
    return row;
  };
  const header2 = ["Kelas", "Jumlah_Siswa", ...Array.from({ length: N }, (_, i) => `No_${i + 1}`)];
  const data2 = kelasP.map(k => barisP(k, skorKelas[k]));
  data2.push(barisP("SEMUA KELAS", semuaSkor));

  let sh = ss.getSheetByName(CONFIG_KOREKSI.SHEET_RINGKASAN);
  if (!sh) sh = ss.insertSheet(CONFIG_KOREKSI.SHEET_RINGKASAN);
  sh.clear();

  let baris = 1;
  baris = tulisBlok_(sh, baris, [["RINGKASAN NILAI PER KELAS"]], [0]);
  baris = tulisBlok_(sh, baris, [header1, ...data1], [0, data1.length]) + 1;
  baris = tulisBlok_(sh, baris, [["TINGKAT KESUKARAN (P) PER BUTIR PER KELAS (0-1)"]], [0]);
  tulisBlok_(sh, baris, [header2, ...data2], [0, data2.length]);

  if (!silent) {
    tampilkanPesan_(`Ringkasan ${kelasList.length} kelas selesai di tab "${CONFIG_KOREKSI.SHEET_RINGKASAN}".`);
  }
}

/* =====================================================================
 * UTILITAS
 * ===================================================================== */

function rataRata_(arr) {
  return arr.length ? arr.reduce((sum, v) => sum + v, 0) / arr.length : 0;
}

function sdPopulasi_(arr) {
  if (!arr.length) return 0;
  const mean = rataRata_(arr);
  return Math.sqrt(rataRata_(arr.map(v => Math.pow(v - mean, 2))));
}

function hitungPearson_(x, y) {
  const n = x.length;
  if (n < 2) return 0;
  const meanX = rataRata_(x), meanY = rataRata_(y);
  let num = 0, denX = 0, denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX, dy = y[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den === 0 ? 0 : num / den;
}

/** Mengambil nama kelas dari kolom Kelas atau pola file/ID (X-3_1, XI-2_5, XII-6_1). */
function ambilKelas_(kelasRaw, idSiswa, namaFile) {
  const v = String(kelasRaw || "").trim().toUpperCase();
  if (v && v !== "-") return v;
  const m = String(namaFile || idSiswa || "").toUpperCase().match(/(?:^|[^A-Z])((?:XII|XI|X)-\d+)/);
  return m ? m[1] : "-";
}

function pastikanKolom_(sh, n) {
  const m = sh.getMaxColumns();
  if (m < n) sh.insertColumnsAfter(m, n - m);
}

function pastikanBaris_(sh, n) {
  const m = sh.getMaxRows();
  if (m < n) sh.insertRowsAfter(m, n - m);
}

function tulisBlok_(sh, barisAwal, rows, tebalBaris) {
  if (!rows.length) return barisAwal;
  const w = Math.max(...rows.map(r => r.length));
  const rect = rows.map(r => r.concat(Array(w - r.length).fill("")));
  pastikanKolom_(sh, w);
  pastikanBaris_(sh, barisAwal + rect.length);
  sh.getRange(barisAwal, 1, rect.length, w).setValues(rect);
  (tebalBaris || []).forEach(i => sh.getRange(barisAwal + i, 1, 1, w).setFontWeight("bold"));
  return barisAwal + rect.length;
}

function bacaKunciDariTab_(sheet) {
  const values = sheet.getDataRange().getValues();
  if (values.length === 0) throw new Error(`Tab "${sheet.getName()}" masih kosong.`);

  if (values[0].length >= CONFIG_KOREKSI.JUMLAH_SOAL && values.length < 15) {
    let startCol = 0;
    const col0 = String(values[0][0] || "").trim().toUpperCase();
    if (col0 === "PAKET" || col0 === "NO" || col0 === "KODE") startCol = 1;
    const barisKunci = values.length >= 2 ? values[1] : values[0];
    const hasil = [];
    for (let q = 0; q < CONFIG_KOREKSI.JUMLAH_SOAL; q++) hasil.push(normalisasiJawaban_(barisKunci[startCol + q]));
    return hasil;
  }

  const headerRow = values[0].map(c => String(c || "").trim().toLowerCase());
  let colKunci = headerRow.findIndex(h => h.includes("kunci") || h.includes("jawaban"));
  if (colKunci === -1) colKunci = 1;

  const hasil = Array(CONFIG_KOREKSI.JUMLAH_SOAL).fill("KOSONG");
  let jumlahTerisi = 0;
  for (let r = 0; r < values.length; r++) {
    const matchNo = String(values[r][0] || "").trim().match(/^(?:NO\.?\s*)?(\d+)$/i);
    if (!matchNo) continue;
    const noSoal = parseInt(matchNo[1], 10);
    if (noSoal >= 1 && noSoal <= CONFIG_KOREKSI.JUMLAH_SOAL) {
      hasil[noSoal - 1] = normalisasiJawaban_(values[r][colKunci]);
      jumlahTerisi++;
    }
  }

  if (jumlahTerisi === 0) throw new Error(`Format tab "${sheet.getName()}" tidak terbaca.`);
  return hasil;
}

function normalisasiJawaban_(raw) {
  const val = String(raw || "").trim().toUpperCase();
  if (!val || val === "-" || val.includes("KOSONG")) return "KOSONG";
  if (val.includes("RAGU") || /[F-Z]/.test(val)) return "RAGU";

  const huruf = val.match(/[A-E]/g);
  if (!huruf || huruf.length === 0) return "KOSONG";
  return [...new Set(huruf)].sort().join(",");
}

function tampilkanPesan_(pesan) {
  Logger.log(pesan);
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(pesan.replace(/\n/g, " | "), "Info Koreksi PG", 6);
  } catch (e) {
    // Abaikan di luar konteks spreadsheet aktif
  }
}
