# Hasil pengujian v0.7.0

Jalankan: `GFX_DIR=<Adafruit-GFX-Library/src> NODE_PATH=<node_modules berisi jsdom> bash tests/run_tests.sh`
(tanpa GFX_DIR tes render OLED gagal dengan pesan jelas; tanpa jsdom tes DOM ditandai DILEWATI, bukan lolos).

## Ringkasan
| Hal | Status | Bukti |
|---|---|---|
| Logika konfigurasi OLED (validasi, perintah, siklus, refresh, teks item) | Berhasil diuji (host) | `test_oled_cfg` 81 |
| Render 7 layout OLED + CLASSIC identik v0.6.0 | Berhasil diuji di host dengan Adafruit_GFX asli; BUKAN panel nyata | `test_oled_render` 65 |
| Migrasi Flash v6->v7, round-trip, nilai rusak dibersihkan | Berhasil diuji (EEPROM tiruan) | `test_flash_migrate` 38 |
| Firmware | **Berhasil dikompilasi** (RAM 30,5 %, Flash 8,8 %); UF2 di `release/` | `pio run -e pico` |
| Fungsi murni web (knob, VU, perintah/parse OLED, preset EQ) | Berhasil diuji | `test_kd` 129 |
| index.html + kd.js (nav, tema tersimpan, knob, editor, halaman OLED, VU, ringkasan, preset EQ) | Hanya diuji melalui simulasi (jsdom, canvas tanpa gambar, tanpa WebUSB) | `test_kd_dom` 72 |
| Regresi fitur lama (DSP, clock, ring, AI, profil IEM, asisten, backend, Auto EQ) | Berhasil diuji | 9 suite lama |
| Total | 601 C++ + 663 JS = 1264 lolos, 0 gagal | |
| `serial_ctrl.h` (handler perintah, JSON `oled`/`sys`) | Hanya dikompilasi; logika validasi perintah diuji lewat `oled_cfg.h` | build |
| Hardware Pico, panel OLED, audio USB, WebUSB, browser nyata, layar sentuh HP | **Belum dapat diuji** | |

## Temuan selama pengerjaan
- `parseOled` di web awalnya menerima cycle 1–2 dtk (firmware menolak): diperbaiki, ada tes.
- Penanda peak hold CLASSIC bergeser 1 px dari v0.6.0: ditemukan oleh tes perbandingan piksel, diperbaiki.
- Pada layout VU+Peak skala dB harus mengikuti sensitivitas; tanda di luar skala penuh dibuang (diuji).

## Daftar uji hardware (wajib sebelum rilis)
1. Flash `release/knight-dac-v0.7.0.uf2` pada Pico yang berisi pengaturan v0.6.0; pastikan preset, clock, safeMode utuh dan OLED = Classic 10/15 dtk.
2. Putar musik 44,1/48/96 kHz sambil mengganti ketujuh layout dan refresh ECO/NORMAL/FAST: dengarkan glitch, pantau underrun/late di halaman System Monitoring.
3. Timeout DIM/SLEEP dengan nilai kecil (3/5 dtk) dan besar; siklus halaman; reboot, pastikan pengaturan bertahan.
4. Layout Analyzer: ANA ON/OFF, auto-off saat beban tinggi.
5. WebUSB di Chrome desktop dan Android: knob (sentuh), halaman OLED (lencana sinkron), ketiga tema, VU analog.
6. Penghitung drift (`dmg/dins`) selama 1 jam; bandingkan dengan perilaku ring.
