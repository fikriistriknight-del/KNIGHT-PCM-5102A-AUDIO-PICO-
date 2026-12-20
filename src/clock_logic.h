// src/clock_logic.h
// Logika clock MURNI (v0.5.7): tanpa Arduino/Pico SDK, sehingga dapat diuji di host (tests/).
//
// Aturan nilai clock di konfigurasi (SystemConfig.clkMhz441/48/96, uint16_t):
//   0          = "ikut clock boot" (mis. 307,2 MHz; tidak bisa dinyatakan sebagai MHz bulat)
//   100..312   = MHz BULAT yang benar-benar dapat dihasilkan PLL (lihat knightPllValidKhz)
// Tampilan tetap MHz; internal selalu kHz.
#pragma once
#include <stdint.h>

#define KNIGHT_XOSC_KHZ   12000U     // kristal Pico
#define CLK_MIN_MHZ       100
#define CLK_MAX_MHZ       312

// Salinan algoritma check_sys_clock_khz() Pico SDK (refdiv 1, VCO 750..1600 MHz, fbdiv 16..320,
// postdiv1 >= postdiv2 di 1..7). Dipakai firmware DAN tes host agar keputusan valid/tidak sama.
static inline bool knightPllValidKhz(uint32_t khz) {
  for (uint32_t fb = 320; fb >= 16; fb--) {
    const uint32_t vco = fb * KNIGHT_XOSC_KHZ;
    if (vco < 750000U || vco > 1600000U) continue;
    for (uint32_t p1 = 7; p1 >= 1; p1--) {
      for (uint32_t p2 = p1; p2 >= 1; p2--) {
        const uint32_t d = p1 * p2;
        if ((vco % d) == 0 && (vco / d) == khz) return true;
      }
    }
  }
  return false;
}

// Nilai konfigurasi valid? 0 (clock boot) selalu valid.
static inline bool clkCfgValid(uint32_t cfgMhz) {
  if (cfgMhz == 0) return true;
  if (cfgMhz < CLK_MIN_MHZ || cfgMhz > CLK_MAX_MHZ) return false;
  return knightPllValidKhz(cfgMhz * 1000U);
}

// Nilai tersimpan yang tidak valid (mis. 307 dari versi lama) dijadikan 0 = clock boot.
static inline uint16_t clkSanitizeCfg(uint16_t v) { return clkCfgValid(v) ? v : (uint16_t)0; }

static inline uint32_t clkCfgToKhz(uint16_t cfgMhz, uint32_t bootKhz) {
  return cfgMhz ? ((uint32_t)cfgMhz * 1000U) : bootKhz;
}

// Pilih target kHz untuk sample rate. autoOn=false -> selalu clock boot.
static inline uint32_t clkSelectKhz(bool autoOn, uint32_t sr, uint16_t c441, uint16_t c48, uint16_t c96,
                                    uint32_t bootKhz) {
  if (!autoOn) return bootKhz;
  if (sr >= 88000U) return clkCfgToKhz(c96, bootKhz);
  if (sr >= 46000U) return clkCfgToKhz(c48, bootKhz);
  return clkCfgToKhz(c441, bootKhz);
}

// Parse argumen clock dari perintah serial: "BOOT" / "0" -> 0; "240" -> 240; "307.2" -> 0 bila sama dengan
// clock boot. Mengembalikan false bila tidak valid (PLL tidak bisa menghasilkannya / di luar batas).
// Token sudah huruf besar (processLine memanggil strToUpper).
static inline bool clkParseToken(const char* s, uint32_t bootKhz, uint16_t* out) {
  if (!s || !*s) return false;
  if (s[0]=='B' && s[1]=='O' && s[2]=='O' && s[3]=='T' && s[4]=='\0') { *out = 0; return true; }
  uint32_t whole = 0, frac = 0, fd = 0; bool dot = false, any = false;
  for (const char* p = s; *p; p++) {
    if (*p >= '0' && *p <= '9') {
      any = true;
      if (!dot) { whole = whole * 10U + (uint32_t)(*p - '0'); if (whole > 100000U) return false; }
      else if (fd < 3) { frac = frac * 10U + (uint32_t)(*p - '0'); fd++; }
    } else if (*p == '.' && !dot) dot = true;
    else return false;
  }
  if (!any) return false;
  while (fd < 3) { frac *= 10U; fd++; }
  const uint32_t khz = whole * 1000U + frac;
  if (khz == 0) { *out = 0; return true; }
  if (khz == bootKhz) { *out = 0; return true; }
  if ((khz % 1000U) != 0) return false;
  const uint32_t mhz = khz / 1000U;
  if (!clkCfgValid(mhz)) return false;
  *out = (uint16_t)mhz;
  return true;
}

// Tegangan inti untuk kHz target (hanya dipakai saat NAIK; tidak pernah menurunkan).
// 0 = 1.15 V, 1 = 1.20 V, 2 = 1.25 V
static inline uint8_t clkVregLevelForKhz(uint32_t khz) {
  if (khz > 250000U) return 2;
  if (khz > 200000U) return 1;
  return 0;
}
