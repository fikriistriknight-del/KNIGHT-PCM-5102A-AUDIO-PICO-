// src/oled_cfg.h (v0.7.0) — konfigurasi tampilan OLED: logika MURNI (tanpa Arduino/GFX) agar bisa diuji di host.
// Semua nilai divalidasi di sini; web hanya mengirim perintah teks, firmware yang memutuskan nilai akhir.
#pragma once
#include <stdint.h>
#include <stdio.h>
#include <string.h>

enum OledLayout : uint8_t {
  OLED_L_CLASSIC  = 0,   // tampilan lama (default, identik v0.6.0 bila semua elemen aktif)
  OLED_L_VUPEAK   = 1,   // VU stereo besar + peak hold + skala dB
  OLED_L_ANALYZER = 2,   // 3 pita energi (bass/mid/treble) dari Audio Analyzer ringan. BUKAN 32-bar FFT.
  OLED_L_INFO     = 3,   // informasi audio (format, laju PCM, USB, output)
  OLED_L_SYSTEM   = 4,   // monitoring sistem (clock, beban core, DSP, proteksi)
  OLED_L_COMPACT  = 5,   // 2 baris teks + VU tipis
  OLED_L_CUSTOM   = 6,   // 4 baris yang dipilih pengguna (+ VU opsional)
  OLED_L_COUNT    = 7
};

// Bit elemen informasi (oledInfoMask). Default semua aktif = tampilan lama.
#define OLED_INFO_PRESET   0x01   // nama preset di pojok kanan atas
#define OLED_INFO_FORMAT   0x02   // baris "24-BIT 48.0 kHz"
#define OLED_INFO_USB      0x04   // baris laju PCM + transfer USB (saat streaming)
#define OLED_INFO_PEAK     0x08   // penanda peak hold pada VU
#define OLED_INFO_DSPBAR   0x10   // baris status bawah (EQ/LIM/CF atau proteksi)
#define OLED_INFO_BADGE    0x20   // penanda BYP / PRT
#define OLED_INFO_ALL      0x3F

// Item untuk Custom Layout (satu per baris)
enum OledItem : uint8_t {
  OLED_I_NONE = 0, OLED_I_PRESET, OLED_I_FORMAT, OLED_I_RATE, OLED_I_DSPFLAGS,
  OLED_I_CPU, OLED_I_DSPLOAD, OLED_I_PROT, OLED_I_OUTPUT, OLED_I_ERRORS,
  OLED_I_COUNT
};

enum OledRefresh : uint8_t { OLED_REF_NORMAL = 0, OLED_REF_ECO = 1, OLED_REF_FAST = 2, OLED_REF_COUNT = 3 };

struct OledCfg {               // 12 byte, hanya uint8_t (tanpa padding) — bagian akhir SystemConfig (Flash v7)
  uint8_t layout;              // OledLayout
  uint8_t dimSec;              // 3..120 : idle sebelum meredup (mode DIM/SLEEP)
  uint8_t sleepSec;            // dimSec+2..250 : idle sebelum panel tidur (mode SLEEP)
  uint8_t cycleSec;            // 0 = layout tetap; 3..60 = ganti halaman otomatis
  uint8_t pageMask;            // bit per OledLayout yang ikut siklus halaman
  uint8_t infoMask;            // OLED_INFO_*
  uint8_t anaSens10;           // 5..40 (= 50..400 %) sensitivitas batang Analyzer 3-pita
  uint8_t refresh;             // OledRefresh
  uint8_t custom[4];           // OledItem per baris Custom
};

#define OLED_DEFAULT_DIM_SEC    10   // sama dengan AUTO_DIM_MS lama
#define OLED_DEFAULT_SLEEP_SEC  15   // sama dengan AUTO_SLEEP_MS lama
#define OLED_PAGE_MASK_ALL      ((1U << OLED_L_COUNT) - 1U)

static inline void oledCfgDefault(OledCfg& c) {
  memset(&c, 0, sizeof c);
  c.layout    = OLED_L_CLASSIC;
  c.dimSec    = OLED_DEFAULT_DIM_SEC;
  c.sleepSec  = OLED_DEFAULT_SLEEP_SEC;
  c.cycleSec  = 0;
  c.pageMask  = (uint8_t)(OLED_PAGE_MASK_ALL & ~(1U << OLED_L_CUSTOM));
  c.infoMask  = OLED_INFO_ALL;
  c.anaSens10 = 10;
  c.refresh   = OLED_REF_NORMAL;
  c.custom[0] = OLED_I_PRESET; c.custom[1] = OLED_I_FORMAT; c.custom[2] = OLED_I_DSPFLAGS; c.custom[3] = OLED_I_CPU;
}

static inline uint8_t oledClampU8(int v, int lo, int hi) { return (uint8_t)(v < lo ? lo : (v > hi ? hi : v)); }

// Memaksa semua field ke rentang valid. Mengembalikan true bila ada yang diubah.
static inline bool oledCfgSanitize(OledCfg& c) {
  OledCfg o = c;
  if (c.layout >= OLED_L_COUNT) c.layout = OLED_L_CLASSIC;
  c.dimSec = oledClampU8(c.dimSec, 3, 120);
  int minSleep = c.dimSec + 2;
  c.sleepSec = oledClampU8(c.sleepSec, minSleep > 250 ? 250 : minSleep, 250);
  if (c.cycleSec != 0) c.cycleSec = oledClampU8(c.cycleSec, 3, 60);
  c.pageMask &= (uint8_t)OLED_PAGE_MASK_ALL;
  if (c.pageMask == 0) c.pageMask = (uint8_t)(1U << OLED_L_CLASSIC);
  c.infoMask &= OLED_INFO_ALL;
  c.anaSens10 = oledClampU8(c.anaSens10, 5, 40);
  if (c.refresh >= OLED_REF_COUNT) c.refresh = OLED_REF_NORMAL;
  for (int i = 0; i < 4; i++) if (c.custom[i] >= OLED_I_COUNT) c.custom[i] = OLED_I_NONE;
  return memcmp(&o, &c, sizeof c) != 0;
}

static inline const char* oledLayoutName(uint8_t l) {
  switch (l) {
    case OLED_L_CLASSIC: return "CLASSIC";   case OLED_L_VUPEAK: return "VUPEAK";
    case OLED_L_ANALYZER: return "ANALYZER"; case OLED_L_INFO: return "INFO";
    case OLED_L_SYSTEM: return "SYSTEM";     case OLED_L_COMPACT: return "COMPACT";
    case OLED_L_CUSTOM: return "CUSTOM";     default: return "?";
  }
}
// Nama (huruf besar) -> layout. 0xFF = tidak dikenal.
static inline uint8_t oledLayoutFromName(const char* s) {
  for (uint8_t i = 0; i < OLED_L_COUNT; i++) if (strcmp(s, oledLayoutName(i)) == 0) return i;
  if (strcmp(s, "VU") == 0) return OLED_L_VUPEAK;
  if (strcmp(s, "SPECTRUM") == 0) return OLED_L_ANALYZER;
  return 0xFF;
}

// Halaman berikutnya yang aktif di pageMask setelah 'cur' (berputar). Mask kosong -> CLASSIC.
static inline uint8_t oledNextPage(uint8_t mask, uint8_t cur) {
  mask &= (uint8_t)OLED_PAGE_MASK_ALL;
  if (!mask) return OLED_L_CLASSIC;
  for (uint8_t k = 1; k <= OLED_L_COUNT; k++) {
    uint8_t n = (uint8_t)((cur + k) % OLED_L_COUNT);
    if (mask & (1U << n)) return n;
  }
  return cur;
}

// Interval render (ms). ECO selalu lebih lambat; FAST hanya di <96 kHz (I2C OLED bersaing dengan Core 0 yang melayani USB).
static inline uint32_t oledRefreshMs(uint8_t refresh, uint32_t sampleRate) {
  const bool hi = sampleRate >= 96000U;
  switch (refresh) {
    case OLED_REF_ECO:  return 250U;
    case OLED_REF_FAST: return hi ? 150U : 80U;
    default:            return hi ? 150U : 120U;   // perilaku v0.6.0
  }
}

// ---- Teks item Custom (murni; data dikumpulkan pemanggil) ----
struct OledCtx {
  char     preset[10];
  uint32_t sr, bits, usbKBs, pcmKbps;
  bool     active, muted, test, pwmOut, bitPerfect, eqOn, limOn, cfOn;
  uint32_t cpuMhz, c0Permil, c1Permil, dspLoadPermille, ringPermille, und, late, ovf;
  uint8_t  protState;          // PerfState: 0 OFF, 1 NORMAL, 2 WARN, 3 ACTIVE
  bool     loadValid;
};

static inline uint32_t oledPct(uint32_t permil) { uint32_t p = permil / 10U; return p > 999U ? 999U : p; }

static inline void oledItemText(uint8_t item, const OledCtx& x, char* out, size_t n) {
  if (!n) return;
  out[0] = '\0';
  switch (item) {
    case OLED_I_PRESET:   snprintf(out, n, "PRESET %s", x.preset); break;
    case OLED_I_FORMAT:   snprintf(out, n, "%lu-BIT %lu.%lu kHz", (unsigned long)x.bits, (unsigned long)(x.sr / 1000U), (unsigned long)((x.sr % 1000U) / 100U)); break;
    case OLED_I_RATE:     if (x.active) snprintf(out, n, "%lukbps USB %luKB/s", (unsigned long)x.pcmKbps, (unsigned long)x.usbKBs); else snprintf(out, n, "USB STANDBY"); break;
    case OLED_I_DSPFLAGS: snprintf(out, n, "EQ:%s LM:%s CF:%s", x.eqOn ? "ON" : "OF", x.limOn ? "ON" : "OF", x.cfOn ? "ON" : "OF"); break;
    case OLED_I_CPU:      snprintf(out, n, "CPU%luMHz %lu/%lu%%", (unsigned long)x.cpuMhz, (unsigned long)oledPct(x.c0Permil), (unsigned long)oledPct(x.c1Permil)); break;
    case OLED_I_DSPLOAD:  if (x.loadValid) snprintf(out, n, "DSP %lu%% RING %lu%%", (unsigned long)oledPct(x.dspLoadPermille), (unsigned long)oledPct(x.ringPermille)); else snprintf(out, n, "DSP -- RING %lu%%", (unsigned long)oledPct(x.ringPermille)); break;
    case OLED_I_PROT:     snprintf(out, n, "PROT:%s", x.bitPerfect ? "BIT-PERFECT" : (x.protState == 3 ? "DSP BYPASS" : (x.protState == 2 ? "WARN" : (x.protState == 1 ? "OK" : "OFF")))); break;
    case OLED_I_OUTPUT:   snprintf(out, n, "%s", x.test ? "TES 1kHz" : (x.muted ? "USB MUTE" : (x.pwmOut ? (x.active ? "PWM DAC*" : "PWM DAC") : (x.active ? "PCM DAC*" : "PCM DAC")))); break;
    case OLED_I_ERRORS:   snprintf(out, n, "UND%lu LATE%lu OVF%lu", (unsigned long)x.und, (unsigned long)x.late, (unsigned long)x.ovf); break;
    default: break;
  }
}

// ---- Parser argumen perintah (murni) ----
// Mengurai bilangan desimal atau 0x-hex; false bila ada karakter lain / kosong.
static inline bool oledParseUint(const char* s, uint32_t* out) {
  if (!s || !*s) return false;
  uint32_t v = 0; int base = 10;
  if (s[0] == '0' && (s[1] == 'X')) { base = 16; s += 2; if (!*s) return false; }
  for (; *s; s++) {
    int d;
    if (*s >= '0' && *s <= '9') d = *s - '0';
    else if (base == 16 && *s >= 'A' && *s <= 'F') d = *s - 'A' + 10;
    else return false;
    if (v > (0xFFFFFFFFUL - (uint32_t)d) / (uint32_t)base) return false;
    v = v * (uint32_t)base + (uint32_t)d;
  }
  *out = v; return true;
}

// ---- Perintah "OLED <sub> ..." (token sudah HURUF BESAR). Murni & transaksional: cfg hanya berubah bila argumen valid. ----
enum OledCmdResult : uint8_t { OLEDCMD_NOT_MINE = 0, OLEDCMD_CHANGED = 1, OLEDCMD_GET = 2, OLEDCMD_ERR = 3 };

static inline uint8_t oledApplyCmd(OledCfg& cfg, char** tok, int nTok, const char** err) {
  if (nTok < 2) return OLEDCMD_NOT_MINE;
  const char* sub = tok[1];
  OledCfg n = cfg;
  uint32_t a = 0, b = 0, c = 0, d = 0;
  *err = "";
  if (strcmp(sub, "GET") == 0) return OLEDCMD_GET;
  if (strcmp(sub, "DEFAULT") == 0) {
    oledCfgDefault(n);
  } else if (strcmp(sub, "LAYOUT") == 0) {
    static const char* const kMsg = "ERR: OLED LAYOUT CLASSIC/VUPEAK/ANALYZER/INFO/SYSTEM/COMPACT/CUSTOM";
    if (nTok < 3) { *err = kMsg; return OLEDCMD_ERR; }
    uint8_t l = oledLayoutFromName(tok[2]);
    if (l == 0xFF) { *err = kMsg; return OLEDCMD_ERR; }
    n.layout = l;
  } else if (strcmp(sub, "TIMEOUT") == 0) {
    static const char* const kMsg = "ERR: OLED TIMEOUT <dim 3..120> <sleep dim+2..250> (detik)";
    if (nTok < 4 || !oledParseUint(tok[2], &a) || !oledParseUint(tok[3], &b) || a < 3 || a > 120 || b < a + 2 || b > 250) { *err = kMsg; return OLEDCMD_ERR; }
    n.dimSec = (uint8_t)a; n.sleepSec = (uint8_t)b;
  } else if (strcmp(sub, "CYCLE") == 0) {
    if (nTok < 3 || !oledParseUint(tok[2], &a) || !(a == 0 || (a >= 3 && a <= 60))) { *err = "ERR: OLED CYCLE <0 atau 3..60> (detik)"; return OLEDCMD_ERR; }
    n.cycleSec = (uint8_t)a;
  } else if (strcmp(sub, "PAGES") == 0) {
    if (nTok < 3 || !oledParseUint(tok[2], &a) || a == 0 || (a & ~(uint32_t)OLED_PAGE_MASK_ALL)) { *err = "ERR: OLED PAGES <mask 1..127> (bit0=CLASSIC .. bit6=CUSTOM)"; return OLEDCMD_ERR; }
    n.pageMask = (uint8_t)a;
  } else if (strcmp(sub, "INFO") == 0) {
    if (nTok < 3 || !oledParseUint(tok[2], &a) || (a & ~(uint32_t)OLED_INFO_ALL)) { *err = "ERR: OLED INFO <mask 0..63>"; return OLEDCMD_ERR; }
    n.infoMask = (uint8_t)a;
  } else if (strcmp(sub, "SENS") == 0) {
    if (nTok < 3 || !oledParseUint(tok[2], &a) || a < 5 || a > 40) { *err = "ERR: OLED SENS <5..40> (x10 %)"; return OLEDCMD_ERR; }
    n.anaSens10 = (uint8_t)a;
  } else if (strcmp(sub, "REFRESH") == 0) {
    static const char* const kMsg = "ERR: OLED REFRESH NORMAL/ECO/FAST";
    if (nTok < 3) { *err = kMsg; return OLEDCMD_ERR; }
    if (strcmp(tok[2], "NORMAL") == 0) n.refresh = OLED_REF_NORMAL;
    else if (strcmp(tok[2], "ECO") == 0) n.refresh = OLED_REF_ECO;
    else if (strcmp(tok[2], "FAST") == 0) n.refresh = OLED_REF_FAST;
    else { *err = kMsg; return OLEDCMD_ERR; }
  } else if (strcmp(sub, "CUSTOM") == 0) {
    if (nTok < 6 || !oledParseUint(tok[2], &a) || !oledParseUint(tok[3], &b) || !oledParseUint(tok[4], &c) || !oledParseUint(tok[5], &d) ||
        a >= OLED_I_COUNT || b >= OLED_I_COUNT || c >= OLED_I_COUNT || d >= OLED_I_COUNT) { *err = "ERR: OLED CUSTOM <i0> <i1> <i2> <i3> (0..9)"; return OLEDCMD_ERR; }
    n.custom[0] = (uint8_t)a; n.custom[1] = (uint8_t)b; n.custom[2] = (uint8_t)c; n.custom[3] = (uint8_t)d;
  } else {
    return OLEDCMD_NOT_MINE;
  }
  oledCfgSanitize(n);
  cfg = n;
  return OLEDCMD_CHANGED;
}
