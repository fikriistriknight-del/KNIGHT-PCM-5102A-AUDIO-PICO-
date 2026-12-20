# Diagnostik klik di tepi stream (v0.7.1-dev)

Gejala: klik kecil tiap musik mulai/berhenti (saat tanda `*` pada item output OLED muncul/hilang).
Dokumen ini hanya tentang CARA MEMBUKTIKAN penyebabnya. Tidak ada perbaikan audio yang diterapkan di langkah ini.

## Alat (tidak mengubah audio)
| Perintah | Fungsi |
|---|---|
| `DIAG EDGE` | Tampilkan 8 edge terakhir (START/STOP) + penghitung di sekitarnya |
| `DIAG EDGE CLEAR` | Kosongkan tampilan log |
| `DIAG OLED FREEZE ON [1..600]` | Bekukan render OLED (tanpa flush, keepalive, atau perintah daya panel dari firmware); berakhir otomatis (bawaan 120 dtk) |
| `DIAG OLED FREEZE OFF` / `DIAG OLED FREEZE` | Akhiri beku / tampilkan status |

Kolom `DIAG EDGE`: `out` = sampel terakhir yang dipancarkan tepat saat `streamActive` berubah (skala 32-bit);
`ring` = isi ring MENTAH saat edge (STOP: sebelum `clear()` diterapkan); `min` = okupansi ring terendah selama 250 ms sesudahnya;
`dsp` = BP (Bit-Perfect) / BYP (bypass proteksi) / DSP, `+FADE` bila Soft Fade aktif;
`und`, `c1`, `flush`, `i2c`, `rate` = nilai saat edge > nilai di akhir jendela 250 ms
(underrun, beban Core 1 permil, frame OLED terkirim, transfer I2C milik firmware, penggantian sample-rate/clock/mode output).
`i2c` hanya menghitung transfer firmware (perintah + data halaman); init di dalam library Adafruit tidak terhitung.

## Protokol uji A/B (butuh hardware)
1. `DIAG EDGE CLEAR`. Putar-hentikan musik 5x (jeda >= 3 dtk antar-edge) dengan OLED normal; catat apakah klik terdengar di tiap START dan STOP; `DIAG EDGE`.
2. `DIAG OLED FREEZE ON 120`. Ulangi 5x putar-hentikan. Jangan kirim perintah layar (WAKE/BRI/SCR/OLED/ROT). `DIAG EDGE`.
   Syarat sah uji A/B: pada setiap edge `i2c` dan `flush` TIDAK berubah (nilai awal = nilai akhir) dan `beku=1`. Bila berubah, uji itu tidak sah.
3. Tafsir:
   - Klik TETAP ada pada uji beku yang sah -> H1 (burst I2C: baik penahan Core 0 maupun kopling elektrikal dari transfer) gugur. Fokus ke H2/H3 (lihat `out`, `dsp`).
   - Klik HILANG pada uji beku -> H1 berperan. Bedakan: `und` naik di edge saat tidak beku (underrun, software) vs `und` tetap dan `min` tinggi (kopling elektrikal; software hanya bisa mengurangi).
   - `rate` naik di edge -> penggantian sample-rate/clock output pada edge (kandidat H4, belum ada di daftar hipotesis awal).
4. Uji H2/H3 tanpa kode baru: hentikan dan mulai musik saat/dari DIGITAL SILENCE (file hening). Bila `out` ~ 0 pada STOP dan klik hilang, H2 (patahan saat memotong sinyal) mendapat dukungan; bila START dari hening tidak berklik padahal START dari tengah gelombang berklik, H3 mendapat dukungan.

Batas: ini hanya menunjukkan korelasi di hardware Anda; log tidak dapat mendengar klik. Bila klik tetap ada dengan `out` ~ 0, tanpa underrun, tanpa I2C, dan tanpa penggantian rate, penyebabnya kemungkinan elektrikal (arus USB/PWM saat stream dimulai/berhenti) dan tidak dapat dihilangkan lewat firmware.
