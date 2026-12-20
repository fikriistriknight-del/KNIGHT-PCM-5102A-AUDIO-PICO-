# Laporan perbaikan audit v0.5.7 -> v0.5.8
Status hardware semua item: **BELUM DIUJI DI HARDWARE**. Verifikasi = tes host (317 lolos) + build PlatformIO sukses (UF2 dihasilkan).

| # | Temuan | File / fungsi | Penyebab | Perubahan | Dampak fitur lama | Sebelum | Sesudah |
|---|---|---|---|---|---|---|---|
| 1 | Data race konfigurasi clock | KnightDAC.ino `loop1`, clock_ctl.h `clkCore1Sync` | Core 1 membaca 4 field `g_sysCfg.clk*` yang ditulis Core 0 (bisa robek) | Satu word atomik `clkCfgPacked` (`clkPackCfg`), publikasi `clkCore0Publish`, tanpa mutex; `g_core0SetupDone` atomik | Perintah/Flash/PWA tidak berubah | B4 mereproduksi target robek (200 MHz bukan milik konfigurasi lama/baru) | B1-B6 lolos termasuk tes thread 2 juta tulis: 0 pembacaan robek |
| 2 | Retry clock | clock_sync.h `clkSyncStep`, clock_ctl.h `clkApplyKhz` | `applied=want` sebelum sukses; gagal tidak diulang | `applied` hanya setelah baca-ulang cocok; 3 percobaan, backoff 250/1000 ms, lalu menyerah; `CLK RETRY`; target/aktual terpisah | Tambahan JSON `clk`, perintah `CLK RETRY` | Logika lama tak pernah mengulang | C1-C11 lolos (retry tepat 3x dalam 100 000 tick) |
| 3 | Keamanan overclock | KnightDAC.ino `applyBootOverclock`, wdt_diag.h, clock_sync.h `ocDecide` | OC 307,2 MHz default; hanya mati setelah >=2 WDT; riwayat dihapus setelah 3 mnt -> siklus hang berulang; vreg diasumsikan | OC opt-in (`OC ON`, default OFF); 1 WDT membatalkan; latch otomatis bila boot OC berakhir WDT; Mode Aman selalu menang; Auto Clock tak naik di atas boot bila tak stabil/Mode Aman; vreg raise-only dari register | 307,2 MHz tidak lagi default (fitur tetap ada, opt-in); `SAFE` hanya ubah bit0 | D8: kebijakan lama mengulang OC 3+ dari 6 boot | D1-D9 lolos; OC dicoba tepat 1x lalu dicabut |
| 4 | Presisi EQ 31 Hz @96k | dsp_audio.h `BiquadFilter::process` | Floor `>>28` -> bias -0,5 LSB, dikuatkan 1/w0^2 -> DC -61 dBFS. Koefisien Q28 akurat 0,00002 dB; metode ukur bukan penyebab | Pembulatan ke terdekat (+2^27) | Semua biquad (EQ, crossfeed) terpengaruh positif; +1 tambahan int64/band | galat 0,125 dB, DC -121 464 LSB | galat 0,025 dB, DC ~50 LSB; tes baru gagal pada kode lama (mutation check) |

## Tidak dapat dibuktikan / perlu hardware
- Stabilitas 240 dan 307,2 MHz (batas resmi RP2040 200 MHz), kecukupan vreg 1,20/1,25 V, perilaku I2S/OLED saat clock berubah, `clock_get_hz` hanya nilai terkonfigurasi SDK (bukan frequency counter).
- Pengaruh clock berubah pada I2C OLED (baud diturunkan dari clk_peri) belum diperiksa.
- Residu EQ 0,025 dB berasal dari derau kuantisasi struktur direct-form pada kutub sangat rendah; mengurangi lebih jauh butuh error-feedback (perubahan desain, tidak dilakukan).
