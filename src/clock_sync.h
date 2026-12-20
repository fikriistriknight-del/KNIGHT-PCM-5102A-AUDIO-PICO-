// src/clock_sync.h
// Sinkronisasi & retry Auto Clock + kebijakan overclock (v0.5.8). MURNI: tanpa Arduino/Pico SDK, diuji di host.
//
// Masalah v0.5.7 yang diperbaiki di sini:
//  1. Core 1 membaca g_sysCfg.clkAuto/clkMhz441/48/96 (4 field biasa) sementara Core 0 menulisnya -> bisa terbaca
//     setengah-lama/setengah-baru (torn read). Kini seluruh konfigurasi clock dipack dalam SATU word 32-bit
//     (clkPackCfg) yang ditulis/dibaca atomik; Core 1 tidak pernah menyentuh g_sysCfg dan tidak memakai mutex.
//  2. `applied = want` diperbarui SEBELUM set_sys_clock_khz() sukses -> bila gagal, target yang sama tidak pernah
//     dicoba lagi. Kini `applied` hanya diperbarui setelah clock terbukti berubah (dibaca ulang dari hardware),
//     dengan retry TERBATAS (CLK_MAX_ATTEMPTS, backoff) lalu menyerah dan melapor, bukan mencoba selamanya.
//  3. Clock tidak dinaikkan di atas clock boot selama sistem belum stabil / Mode Aman (clkRaiseAllowed).
#pragma once
#include <stdint.h>
#include "clock_logic.h"

// ---------------------------------------------------------------------------------------------------------
// 1. Konfigurasi clock dalam satu word atomik
//    bit0 = Auto Clock; bit1..9 = MHz 44,1k; bit10..18 = MHz 48k; bit19..27 = MHz 96k (0 = ikut clock boot).
//    CLK_MAX_MHZ = 312 < 512 sehingga 9 bit cukup. Nilai tak valid disanitasi menjadi 0 sebelum dipack.
// ---------------------------------------------------------------------------------------------------------
static_assert(CLK_MAX_MHZ < 512, "clkPackCfg memakai 9 bit per nilai MHz");

static inline uint32_t clkPackCfg(bool autoOn, uint16_t c441, uint16_t c48, uint16_t c96) {
  return (autoOn ? 1U : 0U) |
         ((uint32_t)(clkSanitizeCfg(c441) & 0x1FFU) << 1) |
         ((uint32_t)(clkSanitizeCfg(c48)  & 0x1FFU) << 10) |
         ((uint32_t)(clkSanitizeCfg(c96)  & 0x1FFU) << 19);
}
static inline bool     clkPackedAuto(uint32_t p) { return (p & 1U) != 0; }
static inline uint16_t clkPacked441(uint32_t p)  { return (uint16_t)((p >> 1)  & 0x1FFU); }
static inline uint16_t clkPacked48(uint32_t p)   { return (uint16_t)((p >> 10) & 0x1FFU); }
static inline uint16_t clkPacked96(uint32_t p)   { return (uint16_t)((p >> 19) & 0x1FFU); }

// Pemilihan target dari word ter-pack (Core 1). Sama persis dengan clkSelectKhz() pada nilai yang sama.
static inline uint32_t clkSelectKhzPacked(uint32_t p, uint32_t sr, uint32_t bootKhz) {
  return clkSelectKhz(clkPackedAuto(p), sr, clkPacked441(p), clkPacked48(p), clkPacked96(p), bootKhz);
}

// ---------------------------------------------------------------------------------------------------------
// 2. Gerbang stabilitas: menaikkan clock DI ATAS clock boot hanya bila sistem stabil dan bukan Mode Aman.
//    Menurunkan clock (atau kembali ke clock boot) selalu diizinkan.
// ---------------------------------------------------------------------------------------------------------
#define CLK_RAISE_MIN_UPTIME_MS 10000U     // beri waktu USB/DSP menetap setelah boot sebelum clock boleh naik

static inline bool clkRaiseAllowed(bool safeMode, bool wdtHistoryClean, uint32_t uptimeMs) {
  return !safeMode && wdtHistoryClean && uptimeMs >= CLK_RAISE_MIN_UPTIME_MS;
}

// ---------------------------------------------------------------------------------------------------------
// 3. Mesin retry terbatas
// ---------------------------------------------------------------------------------------------------------
#define CLK_MAX_ATTEMPTS    3U             // percobaan per target sebelum menyerah
#define CLK_RETRY_MS_1      250U           // jeda sebelum percobaan ke-2
#define CLK_RETRY_MS_2      1000U          // jeda sebelum percobaan ke-3

enum ClkResult : uint8_t {
  CLK_RES_IDLE    = 0,   // clock sudah sama dengan target
  CLK_RES_CHANGED = 1,   // clock berhasil diganti (dan terbukti)
  CLK_RES_HELD    = 2,   // ditahan: belum saat aman / digerbang stabilitas / menunggu backoff
  CLK_RES_FAILED  = 3,   // percobaan gagal, akan dicoba lagi (terbatas)
  CLK_RES_GAVEUP  = 4    // target tidak valid atau percobaan habis; clock lama dipertahankan
};

struct ClkSync {
  uint32_t applied    = 0;     // clock yang TERBUKTI berjalan (kHz). 0 = belum diinisialisasi (diisi clock boot)
  uint32_t failTarget = 0;     // target yang sedang gagal
  uint32_t retryAtMs  = 0;     // paling cepat kapan boleh mencoba lagi
  uint32_t cfgGen     = 0;     // generasi konfigurasi terakhir yang dilihat
  uint8_t  failCount  = 0;
  bool     gaveUp     = false; // untuk failTarget
};

static inline uint32_t clkBackoffMs(uint8_t failsSoFar) {
  return failsSoFar <= 1 ? CLK_RETRY_MS_1 : CLK_RETRY_MS_2;
}

// apply(kHz) -> bool : memanggil set_sys_clock_khz (dan menaikkan tegangan lebih dulu bila perlu)
// readActual()-> kHz  : membaca clock yang benar-benar berjalan SETELAH apply (bukan target)
// *moved diisi true bila clock berubah (walau tidak sama dengan target) agar pemanggil menghitung ulang
// pembagi I2S/PWM. Tidak ada alokasi, tidak ada blocking di sini (apply sendiri memanggil SDK).
template <class ApplyFn, class ReadFn>
static inline ClkResult clkSyncStep(ClkSync& s, uint32_t want, bool allowNow, bool raiseOk, uint32_t bootKhz,
                                    uint32_t cfgGen, uint32_t nowMs, ApplyFn apply, ReadFn readActual, bool* moved) {
  if (moved) *moved = false;
  if (s.applied == 0) s.applied = bootKhz;

  // Pengguna mengubah konfigurasi -> dianggap permintaan baru: hapus status gagal (boleh mencoba lagi).
  if (cfgGen != s.cfgGen) {
    s.cfgGen = cfgGen; s.failTarget = 0; s.failCount = 0; s.gaveUp = false; s.retryAtMs = 0;
  }

  // Gerbang stabilitas: target di atas clock boot dijepit ke clock boot bila sistem belum stabil / Mode Aman.
  // Menurunkan clock (termasuk kembali ke clock boot) selalu diizinkan, jadi Mode Aman juga menarik turun
  // clock yang sempat dinaikkan.
  bool gated = false;
  if (want > bootKhz && !raiseOk) { want = bootKhz; gated = true; }

  if (want == s.applied) {                       // sudah di target: hapus status gagal
    s.failTarget = 0; s.failCount = 0; s.gaveUp = false;
    return gated ? CLK_RES_HELD : CLK_RES_IDLE;
  }
  if (!allowNow) return CLK_RES_HELD;            // bukan saat aman (stream berjalan & primed)

  if (s.failTarget == want) {                    // status gagal diperiksa SEBELUM validasi PLL yang mahal
    if (s.gaveUp) return CLK_RES_GAVEUP;
    if ((int32_t)(nowMs - s.retryAtMs) < 0) return CLK_RES_HELD;   // backoff belum lewat
  } else {                                       // target baru -> percobaan dihitung dari nol
    s.failTarget = want; s.failCount = 0; s.gaveUp = false;
    if (!knightPllValidKhz(want)) {              // tidak akan pernah berhasil: jangan coba sama sekali
      s.gaveUp = true; s.failCount = CLK_MAX_ATTEMPTS;
      return CLK_RES_GAVEUP;
    }
  }

  const bool ok = apply(want);
  const uint32_t actual = readActual();          // kenyataan, bukan target
  if (actual != s.applied && moved) *moved = true;

  if (ok && actual == want) {                    // BARU SEKARANG `applied` diperbarui
    s.applied = actual;
    s.failTarget = 0; s.failCount = 0; s.gaveUp = false;
    return CLK_RES_CHANGED;
  }

  s.applied = actual;                            // tetap mencerminkan hardware (clock lama bila tak berubah)
  s.failCount++;
  if (s.failCount >= CLK_MAX_ATTEMPTS) { s.gaveUp = true; return CLK_RES_GAVEUP; }
  s.retryAtMs = nowMs + clkBackoffMs(s.failCount);
  return CLK_RES_FAILED;
}

// ---------------------------------------------------------------------------------------------------------
// 4. Kebijakan overclock saat boot
//    Byte SystemConfig.safeMode kini membawa dua bit (layout Flash v6 TIDAK berubah):
//      bit0 = Mode Aman (boot tanpa overclock), bit1 = pengguna MENYETUJUI overclock (opt-in, default 0).
//    Firmware lama yang membaca nilai 2 atau 3 menganggapnya "aman" (nilai bukan nol) -> turun versi tetap aman.
// ---------------------------------------------------------------------------------------------------------
#define BOOTMODE_SAFE      0x01U
#define BOOTMODE_OC_OPTIN  0x02U

static inline uint8_t bootModeSanitize(uint8_t v) { return (uint8_t)(v & (BOOTMODE_SAFE | BOOTMODE_OC_OPTIN)); }
static inline bool    bootModeIsSafe(uint8_t v)   { return (v & BOOTMODE_SAFE) != 0; }
static inline bool    bootModeOcOptIn(uint8_t v)  { return (v & BOOTMODE_OC_OPTIN) != 0; }

enum OcDecision : uint8_t {
  OC_DEC_YES            = 0,   // overclock dijalankan
  OC_DEC_NO_BUILD       = 1,   // build tidak meminta overclock (KNIGHT_OVERCLOCK_KHZ = 0)
  OC_DEC_NO_OPTIN       = 2,   // pengguna belum menyetujui (DEFAULT)
  OC_DEC_NO_SAFE        = 3,   // Mode Aman
  OC_DEC_NO_WDT         = 4,   // ada reset watchdog baru-baru ini (belum 3 menit stabil)
  OC_DEC_NO_PLL         = 5,   // target tidak dapat dihasilkan PLL
  OC_DEC_NO_LATCHED     = 6    // overclock sebelumnya berujung watchdog -> persetujuan dicabut otomatis
};

// Prioritas: Mode Aman > build > riwayat watchdog > opt-in > PLL. Mode Aman SELALU menang.
static inline uint8_t ocDecide(uint32_t ocTargetKhz, uint8_t bootMode, uint32_t wdtCount) {
  if (bootModeIsSafe(bootMode)) return OC_DEC_NO_SAFE;
  if (ocTargetKhz == 0)         return OC_DEC_NO_BUILD;
  if (!bootModeOcOptIn(bootMode)) return OC_DEC_NO_OPTIN;
  if (wdtCount != 0)            return OC_DEC_NO_WDT;     // v0.5.7: <2 reset; kini SATU reset saja sudah cukup
  if (!knightPllValidKhz(ocTargetKhz)) return OC_DEC_NO_PLL;
  return OC_DEC_YES;
}

// Reset watchdog (atau HardFault) terjadi saat boot sebelumnya berjalan di overclock -> cabut persetujuan.
// Dipersistenkan ke Flash agar tidak terjadi siklus "overclock -> hang -> 240 MHz stabil 3 menit -> riwayat
// dihapus -> overclock lagi" yang menyembunyikan ketidakstabilan.
static inline bool ocShouldLatchOff(bool resetByWdt, bool prevBootWasOc) { return resetByWdt && prevBootWasOc; }

#define OC_SCRATCH_MAGIC 0x4F430001UL      // watchdog scratch[2]: "OC" + versi; ditulis SEBELUM clock dinaikkan
