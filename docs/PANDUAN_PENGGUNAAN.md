# Panduan penggunaan — Knight-DAC AI Hybrid v0.7.1-dev
Semua fitur AI ada di tab **AI** pada PWA (Chrome/Edge desktop, atau Chrome Android + OTG). Status: belum diuji di browser/hardware nyata.

## Prinsip
- Musik, DSP, dan EQ manual tidak bergantung pada AI, HP, atau internet. Cabut HP: DAC jalan terus dengan pengaturan terakhir.
- AI hanya mengisi **pratinjau**. EQ berubah setelah **APPLY EQ**, dan firmware menolak nilai tidak valid.
- **Bit-Perfect aktif** = EQ/crossfeed dari AI ditolak ("EQ belum dapat diterapkan"). Bit-Perfect tidak pernah diubah otomatis.

## Alur singkat
1. Sambungkan perangkat (tombol sambung). Tab AI menampilkan status perangkat, link AI, internet, Cloud AI.
2. **Audio Analyzer**: ON (default OFF), pilih interval 100/200/250 ms. Hasil = karakter musik, **bukan** respons IEM.
3. **Profil IEM**: isi nama, IEM, preferensi bass/mid/treble, preamp, target CUSTOM. Koreksi IEM hanya bila Anda memberi data pengukuran yang lolos pemeriksaan dan mencentang konfirmasi. HITUNG -> pratinjau.
4. **EQ AI**: atur pratinjau, Adaptation Strength, **APPLY EQ**; **KEMBALIKAN** / **RESET** tersedia.
5. **Auto EQ**: mode STATIC / ADAPTIVE / HYBRID, update 500–1000 ms, perubahan bertahap. Berhenti sendiri bila EQ diubah manual, 3 kali gagal, atau Manual Override aktif.
6. **AI Assistant**: isi alamat backend -> PERIKSA KONEKSI -> ketik instruksi ("buat bass lebih dalam"). Hasil = rekomendasi di pratinjau. CEK CLIPPING / KONDISI DSP dibaca lokal (bukan AI).
7. Offline/backend mati: status OFFLINE/ERROR, tidak ada rekomendasi baru; yang lain tetap jalan.

## Pasang backend Cloud AI
Lihat `docs/CLOUD_AI.md` (Node >= 18, `backend/.env.example` -> `.env`, isi `ANTHROPIC_API_KEY`, `ALLOWED_ORIGIN`, dan `ACCESS_TOKEN` yang wajib, jalankan di belakang HTTPS). Jangan taruh kunci di firmware/PWA/repo. Chat AI memakai backend yang sama (`/v1/chat`, `/v1/models`) dan token yang sama.

## Chat AI (v0.7.1-dev)
Kartu **CHAT AI** dan **PENGATURAN AI** di tab AI. Chat memakai backend yang sama dengan AI Assistant: isi dulu **alamat backend** dan **token akses** di kartu AI ASSISTANT (PERIKSA KONEKSI), lalu atur AI di PENGATURAN AI.

**Pengaturan AI**
- **Penyedia**: BangunWeb (bawaan), Anthropic, OpenAI, atau Kustom (kompatibel OpenAI). **Model**: pilih dari daftar (tombol **MUAT MODEL**, diambil dari backend `/v1/models` dan disaring whitelist server; **TES KONEKSI** memeriksa daftar model dan satu chat singkat) atau ketik manual.
- **Mode kunci**: (1) *Kunci di backend* — kunci provider ada di server, Anda tidak mengisi apa pun; (2) *Kunci saya (lewat backend)* — **BYOK**: Anda menempel kunci sendiri, dikirim ke backend hanya di badan permintaan, dan backend meneruskannya ke provider (backend tidak menyimpannya dan menyamarkannya bila terpantul di balasan); (3) *Langsung dari browser* — eksperimen: browser memanggil provider langsung, sering gagal karena CORS.
- **Kunci BYOK hanya disimpan di `sessionStorage` tab ini**: hilang saat tab/browser ditutup, jadi harus ditempel lagi di sesi berikutnya. Kunci tidak pernah di `localStorage`, tidak ikut BACKUP JSON, riwayat chat, log, atau cache offline. Selama tab terbuka, siapa pun yang memakai browser itu dapat membacanya; pakai kunci khusus dengan batas pengeluaran. Tombol **HAPUS** membuang kunci segera. Bila Anda memakai versi lama yang menyimpan kunci di `localStorage`, kunci itu otomatis dipindahkan ke `sessionStorage` dan dihapus dari `localStorage` saat halaman dibuka.
- Pengaturan non-rahasia (penyedia, mode, alamat, model) dan riwayat chat tersimpan di browser ini (`localStorage`).

**Cara memakai**: ketik mis. "bassnya kebanyakan" atau "suaranya kekecilan". AI membaca laporan keadaan perangkat dari web dan mengusulkan perintah dari daftar resmi (EQ, Pre-Amp, limiter, crossfeed, preset, dll.). Semua batas diperiksa oleh aplikasi, bukan oleh AI; nilai di luar batas ditolak, bukan dipotong diam-diam. Perubahan kecil langsung diterapkan; perubahan besar muncul sebagai **kartu persetujuan** (SETUJUI / TOLAK) dan kedaluwarsa setelah 5 menit. **URUNGKAN** membatalkan perubahan AI terakhir (sampai 10 langkah). Bit-Perfect aktif = EQ/crossfeed ditolak. Blok perintah internal tidak ditampilkan di chat. **HAPUS RIWAYAT** mengosongkan riwayat dan menolak persetujuan yang menggantung. Tanpa backend/internet: chat menampilkan alasannya, tidak ada perubahan, DAC tetap jalan.

## Pemantau kejadian (v0.7.1-dev)
Kartu **PEMANTAU KEJADIAN** (`kd_monitor.js`) membaca data diagnostik yang SUDAH dikirim firmware (tidak ada perintah baru); data yang tidak tersedia ditandai "belum tersedia", tidak dikarang.
- **Info dan peringatan** (mis. frame terlambat, limiter menahan >= 3 dB selama >= 5 dtk, suhu chip >= 75 °C): hanya toast di aplikasi, **tanpa AI**, dengan jeda antar-notifikasi agar tidak membanjiri. **Notifikasi sistem** opsional (butuh izin browser).
- **Kritis** (masalah yang BERLANJUT, bukan kejadian tunggal): underrun beruntun, stream putus-sambung disertai galat, USB terputus berulang, reset watchdog berulang, limiter menahan >= 6 dB selama >= 15 dtk, proteksi performa aktif terus-menerus >= 10 dtk. Bila **AI darurat** dinyalakan (otomatis ikut "AI sudah dikonfigurasi", bisa diubah) dan chat siap, kejadian dikirim ke Chat AI sebagai giliran berlencana **DARURAT**: dikumpulkan ~10 dtk, jeda >= 5 menit antar-panggilan, maks 3 per jam. Yang dikirim hanya angka/jenis kejadian terstruktur plus laporan keadaan, tanpa teks bebas dari luar.
- **Setiap perubahan yang dipicu kejadian kritis WAJIB persetujuan Anda** (dipaksa di kode `ai_ctrl.js`, bukan hanya di prompt), termasuk perubahan kecil. Tidak ada perubahan otomatis tanpa Anda.
- Pemantau hanya aktif selama halaman terbuka dan perangkat tersambung; ini bukan pengawas latar belakang. Pemicu belum dikalibrasi di hardware nyata.

## Build & flash
`pio run -e pico` -> `.pio/build/pico/firmware.uf2`; tahan BOOTSEL, colok USB, salin UF2 ke drive `RPI-RP2`. Preset lama dimigrasi otomatis dari Flash v3/v4/v5/v6 ke v7.

## Protokol USB
Lihat `docs/ARSITEKTUR_DAN_PROTOKOL_AI.md` (frame `AI:<hex>`, CRC16, ACK/NACK, seq; protokol baris lama tetap kompatibel).


## Dashboard v0.7.0
**Navigasi**: sidebar (di HP: tombol ☰) berisi Overview, Audio Control, Equalizer, Audio Analyzer, VU Meter, System Monitoring, OLED Configuration, Presets, Performance Protection, Device Information, Advanced Settings, AI Center. Halaman terakhir diingat.
**Tema**: tombol Dark / Light / Mono di header; tersimpan di browser. Mono = hitam-putih penuh, VU analog tampil sebagai instrumen klasik (muka putih, jarum hitam, zona merah tebal).

**Rotary knob** (Audio Control): putar dengan drag melingkar, roda mouse, atau panah keyboard (Home/End = min/maks). Ketuk angka untuk mengetik nilai (divalidasi min/maks); klik dua kali = reset. "ATUR KNOB": klik knob untuk mengubah fungsi, ukuran, tampilan, urutan, atau menghapusnya; tambah knob baru; "KONFIGURASI DEFAULT" mengembalikan 4 knob awal. Fungsi tersedia: Preamp, Balance, Crossfeed, Night Mode, Limiter Threshold, Soft Fade, OLED Brightness, OLED VU Sensitivity. **Master Volume tidak ada**: volume utama dikendalikan host USB, firmware tidak punya perintah untuk itu. EQ 10-band tetap di halaman Equalizer.

**VU Meter**: Analog, Digital, Stereo Bar, Peak Meter (klik = reset puncak & clip), Spectrum 3-pita (butuh Audio Analyzer ON). Nilai = puncak sampel dari firmware dalam dBFS (bukan SPL). Sensitivitas & respons jarum (VU 300 ms / Cepat / PPM) hanya memengaruhi tampilan web.

**OLED Configuration**: pilih layout, siklus halaman otomatis, elemen yang ditampilkan, urutan baris layout Custom, timeout redup/tidur, sensitivitas batang analyzer, refresh (Hemat 250 ms / Normal / Cepat 80 ms, dibatasi pada >=96 kHz). Setiap perubahan dikirim sebagai perintah `OLED ...`; lencana "SINKRON DENGAN PERANGKAT" muncul hanya setelah firmware mengonfirmasi nilainya. Mode ON/DIM/SLEEP/OFF ada di kartu "Hardware & Layar OLED" di halaman yang sama. Pratinjau di web adalah perkiraan; layar asli digambar firmware.
- Layout **Analyzer 3-pita**: energi bass/mid/treble dari Audio Analyzer ringan (harus ON; mati otomatis saat beban tinggi). Ini **bukan** spektrum 32-bar: itu butuh FFT/filter bank di Core 1 dan sengaja tidak ditambahkan demi stabilitas audio.
- Layout **VU+Peak**: bar linear; tanda dB mengikuti sensitivitas VU OLED.

**Perintah serial baru**: `OLED GET`, `OLED LAYOUT <CLASSIC|VUPEAK|ANALYZER|INFO|SYSTEM|COMPACT|CUSTOM>`, `OLED TIMEOUT <dim> <sleep>`, `OLED CYCLE <0|3..60>`, `OLED PAGES <mask>`, `OLED INFO <mask>`, `OLED SENS <5..40>`, `OLED REFRESH <NORMAL|ECO|FAST>`, `OLED CUSTOM <i0> <i1> <i2> <i3>`, `OLED DEFAULT`, `ANA ON|OFF`.
Bit `INFO`: 1 preset, 2 format, 4 laju/USB, 8 peak hold, 16 baris bawah, 32 BYP/PRT. Item CUSTOM: 0 kosong, 1 preset, 2 format, 3 laju, 4 EQ/LIM/CF, 5 CPU, 6 DSP+ring, 7 proteksi, 8 keluaran, 9 error.
