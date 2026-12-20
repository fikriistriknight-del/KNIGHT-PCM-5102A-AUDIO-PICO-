// src/eq_batch.h  (v0.6.0-dev, Fase 3) — EQ Batch: validasi ketat, transaksi all-or-nothing. MURNI (diuji di host).
// Satu perintah memperbarui 10 band; firmware lalu memanggil commitDapChange() SATU kali (bukan 10x).
#pragma once
#include <stdint.h>
#include <string.h>

#define EQB_BANDS      10
#define EQB_HW_MIN     (-120)   // 0,1 dB: batas perangkat keras (sama dengan perintah EQ manual)
#define EQB_HW_MAX     (120)
// Kebijakan AI "MODERATE" (dapat dikonfigurasi; nilai awal dari spesifikasi): +/-3 dB per band, boost maks +3 dB
#define EQB_AI_MAX_ABS_01DB    30
#define EQB_AI_MAX_BOOST_01DB  30

enum EqbErr : uint8_t { EQB_OK = 0, EQB_ERR_COUNT = 1, EQB_ERR_RANGE = 2, EQB_ERR_FORMAT = 3, EQB_ERR_POLICY = 4 };

// Parse "dB" ketat: [-+]?digit{1,2}(.digit)? tanpa sampah. Tidak ada clamping (beda dengan perintah EQ lama).
static inline bool eqbParseDb01(const char* s, int16_t* out) {
  if (!s || !*s) return false;
  int sign = 1; if (*s == '-') { sign = -1; s++; } else if (*s == '+') s++;
  if (*s < '0' || *s > '9') return false;
  int whole = 0, nd = 0;
  while (*s >= '0' && *s <= '9') { whole = whole * 10 + (*s - '0'); if (++nd > 3) return false; s++; }
  int tenth = 0;
  if (*s == '.') { s++; if (*s < '0' || *s > '9') return false; tenth = *s - '0'; s++; }
  if (*s) return false;
  *out = (int16_t)(sign * (whole * 10 + tenth));
  return true;
}

// Validasi 10 nilai (0,1 dB). Seluruhnya atau tidak sama sekali. *badIdx = band pertama yang salah.
static inline uint8_t eqbValidate(const int16_t* g, int n, bool aiPolicy, int* badIdx) {
  if (badIdx) *badIdx = -1;
  if (n != EQB_BANDS) return EQB_ERR_COUNT;
  for (int i = 0; i < n; i++) {
    if (g[i] < EQB_HW_MIN || g[i] > EQB_HW_MAX) { if (badIdx) *badIdx = i; return EQB_ERR_RANGE; }
    if (aiPolicy && (g[i] > EQB_AI_MAX_BOOST_01DB || g[i] < -EQB_AI_MAX_ABS_01DB)) { if (badIdx) *badIdx = i; return EQB_ERR_POLICY; }
  }
  return EQB_OK;
}

// Parse token teks (tok[0..n-1] = 10 nilai dB) + validasi. out terisi HANYA bila sukses.
static inline uint8_t eqbParseTokens(const char* const* tok, int n, bool aiPolicy, int16_t* out, int* badIdx) {
  if (badIdx) *badIdx = -1;
  if (n != EQB_BANDS) return EQB_ERR_COUNT;
  int16_t tmp[EQB_BANDS];
  for (int i = 0; i < n; i++) if (!eqbParseDb01(tok[i], &tmp[i])) { if (badIdx) *badIdx = i; return EQB_ERR_FORMAT; }
  const uint8_t r = eqbValidate(tmp, n, aiPolicy, badIdx);
  if (r == EQB_OK) memcpy(out, tmp, sizeof(tmp));
  return r;
}

// Terapkan ke salinan konfigurasi: pemanggil meng-commit SEKALI. gains/enabled disalin ke `prev` lebih dulu (Restore).
struct EqSnapshot { int16_t g[EQB_BANDS]; bool en; bool valid; };
template <class Cfg>
static inline void eqbApply(Cfg& cfg, const int16_t* g, EqSnapshot* prev) {
  if (prev) { for (int i = 0; i < EQB_BANDS; i++) prev->g[i] = cfg.eqGain01dB[i]; prev->en = cfg.eqEnabled; prev->valid = true; }
  Cfg copy = cfg;                                   // salinan; tulis ke asli hanya setelah semua nilai siap
  bool any = false;
  for (int i = 0; i < EQB_BANDS; i++) { copy.eqGain01dB[i] = g[i]; if (g[i] != 0) any = true; }
  copy.eqEnabled = any;
  cfg = copy;
}
template <class Cfg>
static inline bool eqbRestore(Cfg& cfg, EqSnapshot* prev) {
  if (!prev || !prev->valid) return false;
  EqSnapshot cur; for (int i = 0; i < EQB_BANDS; i++) cur.g[i] = cfg.eqGain01dB[i]; cur.en = cfg.eqEnabled; cur.valid = true;
  for (int i = 0; i < EQB_BANDS; i++) cfg.eqGain01dB[i] = prev->g[i];
  cfg.eqEnabled = prev->en;
  *prev = cur;                                      // Restore dua kali = bolak-balik
  return true;
}
