# KNIGHT DAC AI Hybrid (RP2040 / PCM5102A) — v0.7.1-dev

DAC USB Audio Class 2 berbasis Raspberry Pi Pico (RP2040) + PCM5102A: EQ 10 band, limiter, crossfeed, night mode,
5 preset, layar OLED SSD1306, dan kontrol lewat WebUSB (PWA, `index.html`) atau serial (CDC).

> **Status (v0.7.1-dev):**
> - **Tes host**: jalankan `bash tests/run_tests.sh` (lihat "Menjalankan tes" di bawah). Jumlah tes bertambah tiap perubahan, jadi README tidak mencatat angkanya; hitungan terbaru ada di keluaran skrip dan di log job `host-tests` CI. Tes render OLED memakai Adafruit_GFX asli di host (bukan panel nyata).
> - **Firmware**: status kompilasi ditentukan oleh **CI GitHub Actions** (job `build` di `.github/workflows/build.yml`, berjalan setelah `host-tests` lolos). Sebelum CI hijau, firmware dianggap **belum terverifikasi terkompilasi**. README ini tidak mengklaim sebaliknya.
> - **Belum diuji**: hardware Pico, Web Controller di browser/WebUSB nyata, dan Cloud/Chat AI dengan API penyedia nyata. Daftar uji hardware: `docs/V070_HASIL_PENGUJIAN.md`.

## Baru di v0.7.0
Dashboard web bertema (Dark/Light/Monochrome), rotary knob yang dapat dikonfigurasi, VU analog, dan **konfigurasi OLED langsung dari web**
(7 layout, timeout, siklus halaman, elemen tampilan). Ringkasan: `CHANGELOG.md`. Panduan: `docs/PANDUAN_PENGGUNAAN.md` bagian "Dashboard v0.7.0".
Catatan kompatibilitas: Flash v6 dimigrasi otomatis ke v7 (jangan turun versi firmware tanpa menyimpan ulang pengaturan: v0.6.x tidak mengenali format Flash v7).
Web v0.7.0 dengan firmware lama tetap berfungsi; halaman OLED menonaktifkan kontrolnya (tidak ada kontrol palsu) dan kartu buffer menandai "firmware lama".

## Build
```
pio run -e pico
```
Hasil UF2: `.pio/build/pico/firmware.uf2`. CI GitHub Actions (`.github/workflows/build.yml`) menjalankan tes host lalu
(job `build` memakai `needs: host-tests`) membangun, dan mengunggah artefak berversi `knight-dac-v0.7.1-dev.uf2`.

**UF2:** tidak disimpan di repo. Ambil dari artefak CI (`knight-dac-v0.7.1-dev-rp2040-uf2`) yang dibangun dari `platformio.ini` terkunci; BELUM diuji di hardware.

### Menjalankan tes
Tes host (tanpa hardware). Butuh `g++`, Node >= 18, **jsdom** (tes DOM) dan **Adafruit-GFX-Library** asli (tes render OLED):
```
git clone --depth 1 https://github.com/adafruit/Adafruit-GFX-Library.git /tmp/gfx
mkdir /tmp/jsd && (cd /tmp/jsd && npm init -y >/dev/null && npm i jsdom)
GFX_DIR=/tmp/gfx/src NODE_PATH=/tmp/jsd/node_modules bash tests/run_tests.sh
```
Skrip berakhir dengan `SEMUA TES HOST LOLOS` (kode keluar 0) atau `ADA TES GAGAL`. Tanpa `GFX_DIR` tes render OLED dihitung gagal; tanpa jsdom tes DOM ditandai `DILEWATI` (tidak dihitung lolos).

## Cara flash UF2
1. Cabut Pico, tahan tombol **BOOTSEL**, colok USB (muncul drive `RPI-RP2`).
2. Salin `firmware.uf2` ke drive itu. Pico reboot sendiri.

## Memakai WebUSB (kontrol lewat browser)
- Chrome / Edge di **desktop** (Windows, macOS, Linux) atau Chrome di **Android** (kabel OTG). Safari/iOS tidak mendukung WebUSB.
- Buka `index.html` (di-host lewat HTTPS atau `localhost`; mode PWA bisa di-"Install"), tekan tombol sambung, pilih perangkat "KNIGHT-PCM 5102A".
- Linux: mungkin perlu aturan udev agar browser boleh membuka perangkat USB.
- **Halaman AI Center** (analyzer, EQ AI, Profil IEM, Assistant, Auto EQ): lihat `docs/PANDUAN_PENGGUNAAN.md`. Berkas `ai_center.js`, `iem_profile.js`, `assistant.js`, `adaptive_eq.js`, `ai_ctrl.js`, `ai_chat.js`, `kd_monitor.js` (dan `kd.js`, `kd.css`, `fx.js`, `eq_curve.js`, `spectrum.js`, `sw.js`, `manifest.json`, `icon-*.png`) harus di-host berdampingan dengan `index.html`. Belum diuji di browser/hardware nyata.

## Wiring PCM5102A
| Pico | PCM5102A | Catatan |
|---|---|---|
| GP9 | DIN | data I2S |
| GP10 | BCK | bit clock |
| GP11 | LRCK | otomatis BCK+1 |
| GND | **SCK** | SCK **ke GND** (PCM5102A membuat clock internal dari BCK) |
| 3V3 / GND | VIN / GND | catu daya |
| GP18 / GP19 | — | opsional: PWM bawaan (L / R) |

OLED SSD1306 (I2C0): **GP4 = SDA**, **GP5 = SCL**, alamat 0x3C.
Pada modul PCM5102A umumnya: FLT/DEMP/FMT ke GND, XSMT ke 3V3 (lihat modul Anda).

## Fitur utama
EQ 10 band (31 Hz–16 kHz, ±12 dB), limiter SOFT/HARD, crossfeed, balance, pre-amp, night mode, soft-fade anti-pop,
Bit-Perfect, 5 preset tersimpan di Flash, VU meter, **Automatic Performance Protection** (DSP di-bypass otomatis bila
beban terlalu tinggi, bisa kembali otomatis).

### Limiter — jangan salah paham
- **SOFT** = penghalus menuju 0 dBFS. Puncak **tidak dijamin** sama dengan threshold (di threshold -6 dB puncak bisa
  tetap jauh di atasnya).
- **HARD** = batas keras tepat di threshold.

## Overclock, clock, dan keselamatan
- Saat boot Pico overclock ke **307,2 MHz** pada 1,25 V (flash berjalan di clock/4). Ini bisa **tidak stabil pada sebagian chip**.
- **Mode Aman**: perintah `SAFE ON` / tombol "MODE AMAN 240 MHz" di web menyimpan flag ke Flash; boot berikutnya tanpa overclock (240 MHz).
- **Fallback watchdog**: watchdog 5 dtk aktif sebelum overclock. Setelah **2 reset watchdog beruntun**, boot berikutnya memakai 240 MHz. Penghitung "beruntun" kembali ke 0 setelah 3 menit berjalan stabil.
- Matikan overclock sama sekali: `-DKNIGHT_OVERCLOCK_KHZ=0` di `platformio.ini`.
- **Auto Clock** (eksperimental, default OFF): clock mengikuti sample rate (44,1 / 48 / 96 kHz). Nilai hanya yang bisa dihasilkan PLL
  (147 nilai MHz bulat di 100–312, plus **BOOT** = ikut clock boot, mis. 307,2). Jika suara aneh/putus, matikan lalu cabut-colok.

## Perintah serial / WebUSB (ketik `HELP`)
| Perintah | Fungsi |
|---|---|
| `P1`..`P5`, `LOAD n`, `SAVE [n]`, `AUTOSAVE [n]`, `DEL [n]`, `NAME n NAMA`, `RESET` | preset (tulis Flash **ditunda** bila musik sedang diputar) |
| `EQ b1..b10`, `EQB n dB`, `EQ ON/OFF/FLAT` | EQ |
| `BYP ON/OFF`, `PRE`, `BAL`, `CF`, `NIGHT`, `LIM SOFT/HARD/OFF`, `LIMTH`, `FADE` | DSP |
| `OUT PCM/PWM`, `TEST ON/OFF` | jalur output / nada uji 1 kHz |
| `VU`, `VUSENS`, `BOOTMS`, `SCR`, `WAKE`, `BRI`, `ROT` | tampilan OLED |
| `PROT ON/OFF/RECOVER`, `PROTBYP`, `PROTAUTO`, `PROTREC 10..90`, `PERF` | proteksi performa |
| `CLK`, `CLK ON/OFF`, `CLK BOOT`, `CLK <441\|48\|96> <MHz\|BOOT>` | clock (100–312 MHz, hanya nilai valid PLL; `307.2` = clock boot) |
| `SAFE ON/OFF` | Mode Aman (boot 240 MHz) |
| `STATUS`, `DIAG`, `HELP` | informasi |

## Format Flash
`FLASH_STRUCT_VER = 7` (v0.7.0). Migrasi otomatis dari v3, v4, v5, dan v6; preset tidak hilang. Nilai clock lama yang tidak valid (mis. 307)
dijadikan "ikut clock boot".

## Overclock & Auto Clock (v0.5.8)
Batas resmi RP2040 = 200 MHz. 240 MHz (clock build) dan 307,2 MHz di luar spesifikasi; kestabilan 307,2 MHz belum terbukti.
Default: boot 240 MHz. `OC ON` menyetujui 307,2 MHz di boot berikutnya (hanya bila bukan Mode Aman dan tanpa reset watchdog baru);
bila boot OC berakhir reset watchdog, persetujuan dicabut otomatis. `SAFE ON` = tanpa overclock dan Auto Clock tidak naik di atas clock boot.
Uji kestabilan dahulu di 240 MHz (musik 96 kHz beberapa jam, cek `STATUS`/`DIAG`: reset, underrun, late) sebelum mencoba `OC ON`.

## Knight-DAC AI Hybrid (v0.6.0)
DAC tetap berfungsi penuh tanpa AI, HP, atau internet. AI hanya memberi saran; firmware memvalidasi semuanya, Bit-Perfect selalu menang.
- Audio Analyzer ringan di Core 1 (integer, default OFF, mati otomatis bila beban tinggi), Profil IEM + target CUSTOM, EQ Batch 10 band satu transaksi,
  Auto EQ (STATIC/ADAPTIVE/HYBRID, MODERATE ±3 dB), Cloud AI Assistant lewat backend perantara (kunci API hanya di server).
- Dokumen: `docs/PANDUAN_PENGGUNAAN.md` (pakai), `docs/CLOUD_AI.md` (pasang backend), `docs/ARSITEKTUR_DAN_PROTOKOL_AI.md` (arsitektur + protokol USB), `CHANGELOG.md`, `WORK_REMAINING.md`.
- Belum ada: indikator OLED AI. Belum diuji: hardware, browser/WebUSB nyata, Cloud AI dengan API nyata, kualitas suara Auto EQ.

## Chat AI & Pemantau darurat (v0.7.1-dev)
Keduanya ada di tab **AI** pada PWA dan **tidak mengubah firmware** (tidak ada perintah serial baru). DAC tetap berfungsi penuh tanpa keduanya.
- **Chat AI** (`ai_chat.js` + `ai_ctrl.js`; backend `/v1/chat` dan `/v1/models`): bicara dengan model AI lewat backend perantara. AI hanya boleh mengubah pengaturan lewat daftar perintah resmi yang divalidasi di web (`ai_ctrl.js`), perubahan besar menunggu persetujuan Anda, dan ada tombol **Urungkan**. Penyedia: BangunWeb (bawaan), Anthropic, OpenAI, atau kustom kompatibel OpenAI. Mode kunci: kunci di backend, **BYOK** (kunci Anda, lewat backend), atau langsung dari browser (eksperimen, sering diblokir CORS). **Kunci BYOK hanya disimpan di `sessionStorage`** (hilang saat tab ditutup; tidak pernah di `localStorage`, riwayat, log, ekspor, atau cache SW).
- **Pemantau kejadian** (`kd_monitor.js`): membaca data diagnostik yang sudah dikirim firmware. Info/peringatan = toast lokal tanpa AI. **AI darurat** dipanggil hanya untuk masalah KRITIS yang berlanjut (dengan jeda dan batas per jam), dan perubahan yang dipicu selalu butuh persetujuan.
- Panduan: `docs/PANDUAN_PENGGUNAAN.md` (bagian "Chat AI" dan "Pemantau kejadian"); pasang backend: `docs/CLOUD_AI.md`.
