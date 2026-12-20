# Fase 9 — Hasil pengujian (v0.6.0-dev-fase9)

## Yang sudah diuji (otomatis, di host/CI)
| Area | Hasil |
|---|---|
| Build firmware `pio run -e pico` | SUKSES. RAM 30,5 % (79.888 B), Flash 8,2 % (171.324 B). Tidak ada warning dari `src/`. |
| Tes C++ host: clock 35, clocksync 56, ai 36, analyzer 64, ring 37, dsp 189 | 417/417 lolos |
| Tes baru `test_flash_migrate` (25) | 25/25 lolos |
| Tes JS (ai_center 69, ai_ui 34, iem_profile 114, profile_ui 45, assistant 73, backend 53, adaptive_eq 50, html_ids 20) | 458/458 lolos |
| **Total** | **900/900 lolos** |

Cakupan tes baru: migrasi Flash v3/v4/v5 -> v6 (preset & pengaturan lama utuh, field baru default, clock 307 MHz tidak valid -> 0),
v6 dimuat tanpa tulis Flash yang tidak perlu, CRC rusak (v6/v5/v3) -> default tanpa setengah-migrasi,
EEPROM kosong, versi tak dikenal, round-trip simpan/muat, `sanitizeSysCfg`.

Catatan metode: build memakai `tool-scons` dari pip dan library Adafruit dari GitHub karena registry PlatformIO tidak terjangkau di sesi ini.
`platformio.ini` proyek tidak diubah. Tes flash memakai salinan `flash_storage.h` tanpa baris `#include "usb_audio_hid.h"` (dibuat otomatis oleh `run_tests.sh`); isi selebihnya identik.

## BELUM DIUJI DI HARDWARE (wajib dicoba di Pico + HP/PC)
1. USB Audio + AI aktif vs mati: 44,1 / 48 / 96 kHz — bandingkan underrun & late frames (`STATUS`/panel web). Harus tidak naik.
2. Overhead analyzer terhadap beban Core 1 di tiap sample rate; cek turun-frekuensi/nonaktif otomatis saat beban tinggi.
3. Bit-Perfect aktif: EQ/crossfeed dari AI harus ditolak, Auto EQ menampilkan "belum dapat diterapkan".
4. Cabut HP / putus internet saat musik jalan: musik, DSP, EQ manual tetap jalan; Assistant tampil offline.
5. Paket rusak (CRC), timeout, perintah tidak valid di perangkat nyata.
6. OLED OFF tidak mengganggu audio; Automatic Performance Protection (trip & auto-recover); Watchdog.
7. Preset lama setelah flash firmware baru dari v0.5.x (jalur migrasi sudah lolos tes host, belum di chip).
8. PWA di Chrome Android (WebUSB), Cloud AI dengan API key nyata, kualitas suara Auto EQ.

## Belum dibuat
- Indikator OLED AI (AI ON/OFF, Connected/Offline, Auto EQ, profil aktif, Processing) — opsional di spesifikasi, belum diimplementasi.
