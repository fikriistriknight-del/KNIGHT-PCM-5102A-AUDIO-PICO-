# Knight-DAC AI Hybrid — catatan arsitektur (Fase 1) dan protokol USB (Fase 2/3)
Status: **Fase 1–6 selesai di sisi kode + tes host/JS; firmware (termasuk perubahan Fase 5) berhasil dibangun PlatformIO di sesi Fase 6; Fase 7 (Cloud AI Assistant) selesai di sisi kode + tes (lihat docs/CLOUD_AI.md); Fase 8 (Auto EQ) selesai di sisi kode + tes; Fase 9–10 BELUM dikerjakan. Semua BELUM DIUJI DI HARDWARE / BROWSER NYATA.**

## Arsitektur yang ada (hasil audit v0.5.7/0.5.8)
- Core 0: USB Audio drain (`uac2DrainRxTask`), CDC+WebUSB vendor (`SerialController::poll` -> `processLine`, baris teks <=255 B), OLED/UI, Flash, `PerfProtect`, publikasi konfigurasi.
- Core 1 (`loop1`): ring buffer -> drift (gabung/sisip) -> `DspEngine::processFrame` -> I2S/PWM. Tidak ada alokasi/blocking.
- Core0 -> Core1 DSP: `publishDapConfigToCore1()` menyiapkan `DspPreparedParams` (float hanya di Core 0) lalu seqlock `cfgSeq` (ganjil = menulis). Core 1 menyalin dan memverifikasi seq. Kepemilikan: Core 0 satu-satunya penulis.
- Core0 -> Core1 clock: satu word atomik `clkCfgPacked` (v0.5.8). Flash: `FLASH_STRUCT_VER=6`, CRC32, migrasi v3–v5; penulisan ditunda saat streaming.
- Vendor FIFO efektif 64 B; PWA mengirim baris teks dan menerima JSON per pesan.
- Prinsip AI: jalur audio TIDAK bergantung pada AI; semua perubahan AI lewat validasi firmware; Bit-Perfect menang.

## Protokol AI (`src/ai_proto.h`) — hidup berdampingan dengan protokol baris lama
Baris `AI:<hex>` (PWA lama mengabaikan; baris tanpa prefix tidak tersentuh). Frame biner maks 31 B:
`A5 | ver(1) | cmd | seq | len(0..24) | payload | CRC16-CCITT-FALSE (LE) atas semua byte sebelumnya`.
| cmd | arti | payload |
|---|---|---|
| 0x01 PING | uji koneksi | - |
| 0x02 SYNC | (Fase 5) sinkron ulang sesi; diterima pada seq APA PUN, membuang sesi & balasan cache lama, tidak menyentuh audio/DSP | - -> ACK |
| 0x10 EQ_BATCH | EQ AI 10 band | 10 x int8 (0,1 dB). Kebijakan MODERATE: |gain| <= 3,0 dB, boost <= +3,0 dB; batas perangkat +/-12 dB |
| 0x11 EQ_RESTORE | kembalikan EQ sebelum perubahan batch terakhir (bolak-balik) | - |
| 0x20 ANA_GET | minta snapshot analyzer terakhir | - -> balasan 0x90 ANA_DATA (11 B) |
| 0x21 ANA_CFG | nyalakan/matikan analyzer + interval | [enable 0/1, interval 10..25 (x10 ms)]; DEFAULT OFF |
| 0x80 ACK / 0x81 NACK | balasan, seq sama | ACK:[cmd] ; NACK:[cmd, alasan] |
NACK: 1 versi, 2 CRC, 3 panjang, 4 seq, 5 cmd tak dikenal, 6 di luar rentang, 7 kebijakan, 8 Bit-Perfect aktif, 9 tak ada snapshot, 10 format.
- Seq: frame pertama menyinkronkan; seq+1 = baru; seq sama = duplikat (balasan lama dikirim ulang, TIDAK dieksekusi ulang); lainnya NACK 4. Paket rusak -> NACK tanpa perubahan state.
- Timeout sisi host: 300 ms tanpa ACK -> kirim ulang seq SAMA, maks 3x, lalu laporkan gagal (diimplementasikan di `ai_center.js`, Fase 5).
- Masalah yang ditemukan saat menulis klien (Fase 5): sesi firmware (`_aip`) bertahan melewati reload/reconnect PWA, sedangkan PWA tidak tahu `lastSeq` -> frame pertama selalu NACK seq. Perbaikan aditif: perintah SYNC (0x02). Firmware lama membalas NACK (seq/cmd tak dikenal) sehingga klien melapor "link AI tidak merespons" dan tidak mengirim perintah EQ.
- Batas baris: baris `AI:<hex>` dijaga <= 56 B (frame <= 26 B) mengikuti aturan PWA lama untuk FIFO vendor 64 B. Frame maks protokol (31 B = 66 B baris) TIDAK dikirim PWA.
- Cloud AI tidak pernah mengirim perintah bebas: hanya payload EQ terstruktur yang divalidasi di Pico.

## EQ Batch
- Teks: `EQBATCH g1..g10` (dB, `-12..+12`, 1 desimal). Strict: tepat 10 nilai, tanpa clamping; satu salah -> seluruhnya ditolak.
- Menyalin konfigurasi, menerapkan 10 band, lalu `commitDapChange()` SEKALI -> satu `publishDapConfigToCore1` (cfgSeq +2, bukan +20; koefisien akhir identik, diuji). Seqlock tetap.
- Snapshot RAM untuk Restore; tidak ditulis ke Flash tiap perubahan (Flash lewat autosave normal).
- Bit-Perfect aktif: perintah AI ditolak (NACK 8), Bit-Perfect tidak pernah diubah diam-diam. (Perintah `EQBATCH` manual tetap disimpan seperti `EQ` manual; DSP memang dilewati saat Bit-Perfect.)

## Fase 4 — Audio Analyzer (`src/analyzer.h`)
- Core 1 (`anaFrame`): hanya MEMBACA sampel yang sudah di-pop (tidak mengunci/mengambil ring), integer saja, tanpa FFT/float/alokasi/blocking. Per frame: peak, hitung clip (|x| >= 0x7FFF00), dua one-pole LP (~240 Hz dan ~3,8 kHz) pada mono; pada frame tersampel (tiap 2/4/8 frame sesuai level) akumulasi kuadrat L, R, L*R, energi bass/mid/treble.
- Publikasi: akhir jendela (100–250 ms, default 200) menyalin ~64 B lewat seqlock satu-penulis; Core 0 membaca maks 4 percobaan lalu menurunkan RMS (Q15), puncak, pembagian energi 0..255, korelasi -127..127 (akar/pembagian hanya di Core 0). Crest factor = puncak/RMS dihitung di Android.
- Race: penulis tunggal Core 1, pembaca Core 0 tanpa menunggu; diuji dengan thread (0 snapshot robek). Tidak ada data bersama lain.
- Governor (Core 0, tiap 1 s): beban = max(beban DSP, beban Core 1 total `c1`; `loadPermille` saja tidak melihat biaya analyzer). >=65% -> level naik (lebih jarang/ringan), level maks masih >=65% atau >=80% -> MATI otomatis; late/underrun saat beban >=65% -> mati; late/underrun saat beban rendah -> turunkan dulu, berulang -> mati. Hanya pengguna yang menyalakan lagi. Turun level setelah 10 evaluasi <45%.
- DEFAULT OFF. Boleh tetap jalan saat Bit-Perfect (hanya membaca). Hasil analisis musik BUKAN respons frekuensi IEM; pita bass/mid/treble perkiraan kasar.
- Overhead (PERKIRAAN, bukan pengukuran hardware): benchmark host x86 = ~2% dari biaya DSP penuh (10 band EQ + crossfeed + limiter + preamp) di semua level; kode ARM Cortex-M0+ -O2 untuk `anaFrame` = 208 instruksi statis (termasuk jalur dingin reset/rollover), tanpa panggilan pembagian/perkalian 64-bit libgcc. Pengukuran overhead nyata di 44,1/48/96 kHz: BELUM DIUJI DI HARDWARE (dibaca dari `c1`, late, underrun).

## Fase 5 — AI Center di PWA (`ai_center.js`, tab "AI" di `index.html`)
Keputusan: tetap WebUSB PWA, TIDAK ada aplikasi Android native. `ai_center.js` murni (UMD, tanpa DOM di inti) agar diuji di Node; `mountUi` hanya menghubungkan DOM.
- **Klien protokol**: satu permintaan dalam penerbangan, antrean maks 8, SYNC otomatis, timeout 300 ms + retry seq SAMA (maks 3), NACK seq -> SYNC + ulang sekali, timeout akhir -> sesi ditandai perlu SYNC (ACK mungkin hilang padahal perintah dieksekusi), polling ANA_GET dikoalesensi, putus USB menggagalkan semua permintaan tanpa timer menggantung.
- **Status**: perangkat, link AI, internet (`navigator.onLine`), Cloud AI (selalu "BELUM TERSEDIA (Fase 7)" atau OFFLINE; tidak pernah "aktif" tanpa status connected), AI (OFF; tidak ada rekomendasi), Bit-Perfect, sample rate, proteksi, beban DSP, late/underrun (dari telemetri yang sudah ada).
- **Analyzer**: tombol ON/OFF (default OFF), interval 100/200/250 ms, RMS/puncak/crest (dihitung di PWA)/korelasi/clipping/bass-mid-treble. Polling hanya saat tab AI terlihat & halaman tidak tersembunyi, berhenti setelah 3 kegagalan, berhenti bila firmware mematikan analyzer (tidak dinyalakan lagi otomatis). Catatan jujur: analisis musik, bukan respons IEM.
- **EQ AI**: proposal MANUAL (10 slider +-3 dB atau salin EQ aktif yang dijepit ke kebijakan; PWA menyebut berapa band terpotong), Adaptation Strength 0-100 % (skala ke arah flat, pembulatan menjauhi nol), pratinjau kanvas + daftar perubahan, Apply (satu frame EQ_BATCH), Restore, Reset, Manual Override (mengunci Apply AI; Reset/Restore tetap ada). Saran preamp bila ada boost (informasi saja, tidak diterapkan otomatis). Bit-Perfect aktif -> semua tombol EQ nonaktif + pesan; Bit-Perfect tidak pernah diubah. Firmware tetap pemutus akhir (NACK 6/7/8 ditampilkan apa adanya).
- **Log hasil perintah** (6 terakhir): DITERIMA / DITOLAK firmware + alasan / GAGAL (timeout: "status tidak pasti").
- **Sengaja BELUM ada**: Auto EQ ON/OFF, AI Mode (STATIC/ADAPTIVE/HYBRID) -> Fase 8 (AI Profile sudah ada di Fase 6); Assistant bahasa alami -> Fase 7. Panel Assistant hanya menampilkan status jujur + log.
- **Tes**: `tests/test_ai_center.js` (69; termasuk interop byte-per-byte dengan C++ dan emulator firmware: SYNC, retry, duplikat tidak dieksekusi ulang, ACK hilang, CRC rusak, NACK seq, Bit-Perfect, antrean, putus) dan `tests/test_ai_ui.js` (35; DOM palsu). Mutasi yang dicoba (hapus SYNC-setelah-timeout, hapus cek Bit-Perfect di Apply, cloud selalu aktif, retry bernomor seq baru, hapus batas 56 B) semuanya terdeteksi.
- **Tidak diuji**: browser/WebUSB nyata, Chrome Android + OTG, layout layar HP, kinerja polling bersama telemetri VU di USB nyata, firmware dengan SYNC (perubahan `serial_ctrl.h` belum dikompilasi PlatformIO di sesi ini; hanya logika `aipSyncSession` diuji host).

## Fase 6 — Profil IEM & Target Custom (`iem_profile.js`, kartu "PROFIL IEM & TARGET CUSTOM" di tab AI)
Keputusan: SEMUA di sisi PWA. Firmware, protokol AI, dan Flash (`FLASH_STRUCT_VER=6`) TIDAK berubah (profil besar disimpan di HP/browser, sesuai spesifikasi). Hanya `ai_center.js` mendapat `setProposal()` dan `applyPreamp()`.
- **Profil**: nama, nama IEM, preferensi bass/mid/treble (±6 dB), preamp (−24..+6 dB), kompensasi preamp otomatis (saran), target custom, data pengukuran IEM (+ sumber + konfirmasi pengguna), catatan. Buat/edit/simpan/hapus/aktifkan, ekspor/impor JSON (impor selalu membuat profil BARU). Maks 20 profil, ≤256 titik per kurva.
- **Target = CUSTOM saja**: `target.kind` selain `custom` (mis. "harman") ditolak validasi. Target diisi pengguna (baris `frekuensi, dB`, relatif); tanpa target, koreksi IEM TIDAK dihitung (tidak ada target yang dipaksakan).
- **Layer A (koreksi IEM)** hanya bila SEMUA terpenuhi: ada pengukuran IEM, lolos pemeriksaan kewajaran (≥24 titik, ≤60 Hz s/d ≥10 kHz, tanpa celah >1,5 oktaf, rentang ≤45 dB), pengguna mencentang konfirmasi, dan target memadai (≥5 titik, ≤100 Hz s/d ≥8 kHz). Jika tidak, dilewati dan ALASANNYA ditampilkan. Analisis musik (analyzer) tidak pernah dipakai sebagai pengukuran IEM.
- **Perhitungan**: koreksi = (target − pengukuran), keduanya dinormalisasi di 1 kHz, dihaluskan (1/3 dan 1/6 oktaf), dipudarkan ke 0 antara 8–12 kHz (data coupler tidak andal). Ditambah kurva selera (shelf bass ~200 Hz, shelf treble ~4 kHz, mid sisanya). Lalu 10 gain dicari dengan kuadrat terkecil terhadap respons filter peaking SEBENARNYA firmware (RBJ, Q 1,414, 10 band yang saling tumpang-tindih, 2 iterasi koreksi), pada grid 1/6 oktaf. Model respons diuji terhadap koefisien Q28 firmware: selisih terburuk 0,0045 dB (3 sample rate).
- **Kebijakan MODERATE**: bila hasil melebihi batas (default ±3,0 dB, boost ≤ +3,0 dB; dapat dikonfigurasi lewat `policy`), seluruh kurva DISKALAKAN seragam (bentuk dipertahankan), bukan dipotong per band; pemberitahuan ditampilkan. Dibulatkan ke 0,1 dB. Firmware tetap memvalidasi ulang di EQ_BATCH.
- **Preamp**: saran = min(preamp profil, −boost maks); hanya informasi + tombol "TERAPKAN PREAMP" terpisah (perintah teks lama `PRE <dB>`, TANPA ACK protokol AI — dilaporkan jujur). Diblokir bila Bit-Perfect aktif, Manual Override ON, atau perangkat terputus.
- **Alur**: HITUNG hanya mengisi pratinjau EQ AI (belum mengirim). Pengiriman = APPLY EQ yang sudah ada (EQ_BATCH, ACK/NACK, Restore). Memilih profil aktif tidak mengubah EQ perangkat.
- **Penyimpanan**: `localStorage` kunci `knightdac.iem.profiles`, berversi (v1) + CRC32. Data rusak TIDAK dibuang: disalin ke `…​.corrupt`, mulai kosong + peringatan. Versi lebih baru → baca-saja (tidak ditimpa). Penyimpanan penuh/diblokir → gagal jujur + rollback. Tanpa localStorage → mode memori dengan peringatan.
- **Belum ada (sengaja)**: mode STATIC saja; ADAPTIVE/HYBRID & Auto EQ ON/OFF = Fase 8. Editor grafis kurva target (saat ini teks). Tidak ada pengukuran IEM di dalam aplikasi. Respons 10 band Q 1,41 tidak dapat mengikuti puncak/lembah sempit: kecocokan (galat RMS/maks) ditampilkan pada hasil.
- **Tes**: `tests/test_iem_profile.js` (114: CRC32, interop Q28 C++, parsing, sanitasi, kewajaran, pemulihan kurva sintetis, kebijakan, preamp, fuzz 300 profil × 3 sample rate, penyimpanan korup/versi baru/kuota/impor-ekspor, __proto__), `tests/test_profile_ui.js` (45; DOM palsu + emulator: HITUNG tidak mengirim, Apply via EQ_BATCH, Bit-Perfect, Manual Override, preamp), `tests/test_html_ids.js` (11). 13 mutasi (konfirmasi dilepas, CRC dilepas, skala dilepas, cek Bit-Perfect/Override dilepas, dll.) semuanya terdeteksi. Smoke test jsdom pada index.html asli (di luar repo): halaman termuat tanpa error, simpan+hitung bekerja.
- **Tidak diuji**: browser/HP nyata (tata letak 6–8 kalimat per layar, sentuhan), localStorage nyata di Chrome Android, WebUSB + perintah `PRE` ke hardware, kualitas suara hasil koreksi (tidak ada pengukuran akustik).

## Fase 7 — Cloud AI Assistant
`backend/server.js` (Node, tanpa dependensi) + `assistant.js` (klien PWA) + kartu AI ASSISTANT. Detail, keamanan, dan cara pasang: docs/CLOUD_AI.md. Firmware TIDAK berubah. Tes: `test_assistant.js` (73), `test_backend.js` (53, upstream tiruan); mutasi (hapus cek batas klien, cek kunci health, cek koneksi sebelum kirim, validasi model backend, cek kunci, cek origin) semuanya terdeteksi tes.

## Fase 8 — Auto EQ / Music Adaptive EQ (`adaptive_eq.js`, kartu AUTO EQ)
Semua di PWA; firmware, protokol, dan Flash tidak berubah. Setiap pembaruan = satu frame `EQ_BATCH` (divalidasi ulang firmware, NACK 6/7/8).
- **Mode**: STATIC (hanya basis = isi kartu EQ AI saat dinyalakan, mis. hasil profil IEM), ADAPTIVE (hanya adaptasi musik), HYBRID (basis dipertahankan persis + adaptasi di sisa ruang kebijakan).
- **Adaptasi** (heuristik deterministik, BUKAN model AI/pengukuran IEM): EMA fitur analyzer (tau 2 dtk), penyimpangan energi bass/mid/treble dari keseimbangan referensi (default 55/35/10 %, PERKIRAAN AWAL, dapat diubah lewat `cfg.ref`) dikoreksi 0,25 dB per dB, hanya bentuk relatif, dipetakan ke 10 band. Tidak pernah menaikkan level saat klip/puncak > -1 dBFS; menahan saat sinyal < -60 dB atau analyzer tidak aktif (analyzer TIDAK dinyalakan otomatis).
- **MODERATE & halus**: |gain| <= 3,0 dB, boost <= +3,0 dB (dari `getPolicy()`), langkah <= 0,5 dB per band per update, update 500–1000 ms (default 750), deadband 0,2 dB, Adaptation Strength 0–100 % (hanya bagian adaptif). Semua angka dapat dikonfigurasi (`cfg`). Smoothing 100–300 ms dari spesifikasi diganti: update 500–1000 ms + slew-limit 0,5 dB, karena EMA 100–300 ms tidak berarti pada interval itu (keputusan desain, dilaporkan).
- **Keselamatan**: tidak berjalan saat Bit-Perfect (status "EQ belum dapat diterapkan", Bit-Perfect tidak diubah; NACK 8 dari firmware = menunggu, bukan gagal); Manual Override mengunci; EQ diubah manual di perangkat -> Auto EQ OFF; 3 kegagalan beruntun / galat internal -> OFF dan melapor; terputus -> menunggu. Preamp TIDAK diubah otomatis (saran headroom tetap di kartu EQ AI) — keputusan: mengubah loudness diam-diam dinilai lebih berisiko daripada saran.
- **Kembalikan EQ sebelumnya**: snapshot EQ sebelum Auto EQ mulai mengirim disimpan di PWA (firmware EQ_RESTORE hanya 1 langkah) dan dikirim lewat `EQBATCH`/`EQB` (jalur manual, boleh di luar ±3 dB).
- **Tes**: `tests/test_adaptive_eq.js` (50; fuzz 30 000 kombinasi, emulator firmware, jam manual); mutasi (abaikan Bit-Perfect, boost saat klip, perubahan manual, Manual Override, langkah besar, gagal tak terbatas, tanpa deadband) terdeteksi. Satu mutasi (clamp akhir `combine`) setara perilaku.
- **Tidak diuji**: pendengaran/pengukuran (kualitas suara), browser/hardware nyata, perilaku dengan musik nyata, referensi 55/35/10 belum divalidasi.

## Belum dikerjakan / keputusan terbuka
- (Fase 8 selesai; lihat di atas) (STATIC/ADAPTIVE/HYBRID, Auto EQ ON/OFF), Fase 9–10.
- Evaluasi Android native: rekomendasi awal = TIDAK perlu; WebUSB PWA sudah ada (Chrome Android mendukung WebUSB). Native baru dibenarkan bila WebUSB gagal di perangkat target.
- Tes unit handler `aiHandle` tidak ada (hanya logika murni + kompilasi); perlu tes integrasi hardware/emulasi.
