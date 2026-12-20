// src/analyzer.h (Fase 4) — AI Audio Analyzer ringan. Statistik integer di Core 1, turunan (akar/rasio) di Core 0.
// Aturan: tanpa FFT, tanpa float, tanpa alokasi, tanpa blocking, tidak mengunci/mengambil buffer audio (hanya MEMBACA sampel
// yang sudah dipop). Hasil dipublikasi lewat seqlock satu-penulis (Core 1) -> pembaca (Core 0), tanpa mutex.
// CATATAN: ini analisis ISI MUSIK, bukan pengukuran respons frekuensi IEM. Pita bass/mid/treble adalah perkiraan kasar
// (one-pole ~240 Hz dan ~3,8 kHz), cukup untuk rasio energi, bukan untuk koreksi EQ presisi.
#pragma once
#include <stdint.h>
#include <string.h>
#include <atomic>

#ifndef __not_in_flash_func
#define __not_in_flash_func(f) f
#endif

#define ANA_CLIP_THRESH   8388352U   // 0x7FFF00: sampel 24-bit di dalam ~0,0001 dBFS dari full scale dihitung "clip"
#define ANA_UNITS_MIN     10         // interval jendela dalam satuan 10 ms: 100..250 ms
#define ANA_UNITS_MAX     25
#define ANA_UNITS_DEFAULT 20
#define ANA_LEVEL_MAX     2          // 0 = tiap 2 frame, 1 = tiap 4, 2 = tiap 8 (jendela juga 1x/2x/4x lebih panjang)

struct AnaRaw {                       // statistik mentah satu jendela (diisi Core 1)
  uint32_t sampled, frames, peak24, clip;
  uint64_t sumLL, sumRR, eBass, eMid, eTre;
  int64_t  sumLR;
};

struct AnaShared {                    // seqlock: seq ganjil = sedang menulis
  std::atomic<uint32_t> seq{0};
  AnaRaw raw{};
};
extern AnaShared g_anaShared;

struct AnaState {                     // milik Core 1 saja
  AnaRaw   acc{};
  int32_t  lp1 = 0, lp2 = 0;
  uint32_t sr = 0, windowFrames = 0, dec = 0;
  uint8_t  k1 = 5, k2 = 1;
};

static inline void __not_in_flash_func(anaReset)(AnaState& a) { a.acc = AnaRaw{}; a.lp1 = a.lp2 = 0; a.dec = 0; a.sr = 0; a.windowFrames = 0; }

// Satu frame (sampel 24-bit bertanda di int32). Biaya rata-rata kecil: ~25 instruksi/frame + ~30 pada frame yang disampel.
static inline void __not_in_flash_func(anaFrame)(AnaState& a, int32_t l, int32_t r, uint32_t sr, uint8_t level, uint8_t units,
                                                 AnaShared& sh) {
  if (sr != a.sr) {                   // ganti sample rate: jendela baru
    a.acc = AnaRaw{}; a.lp1 = a.lp2 = 0; a.dec = 0; a.sr = sr;
    const bool hi = sr >= 88000U; a.k1 = hi ? 6 : 5; a.k2 = hi ? 2 : 1;
    a.windowFrames = 0;
  }
  if (a.windowFrames == 0) a.windowFrames = (sr / 100U) * (uint32_t)units * (1U << level);

  const uint32_t al = (uint32_t)(l < 0 ? -l : l), ar = (uint32_t)(r < 0 ? -r : r);
  const uint32_t m = al > ar ? al : ar;
  if (m > a.acc.peak24) a.acc.peak24 = m;
  if (m >= ANA_CLIP_THRESH) a.acc.clip++;

  const int32_t mono = (l + r) >> 1;
  a.lp1 += (mono - a.lp1) >> a.k1;
  a.lp2 += (mono - a.lp2) >> a.k2;

  if ((++a.dec & ((2U << level) - 1U)) == 0) {            // hanya frame tersampel yang mengakumulasi kuadrat
    const int32_t sl = l >> 8, sr16 = r >> 8;             // +/-2^15 -> kuadrat <= 2^30 (muat int32)
    const int32_t b = a.lp1 >> 9, lo = a.lp2 >> 9, t = (mono - a.lp2) >> 9;
    a.acc.sumLL += (uint32_t)(sl * sl);
    a.acc.sumRR += (uint32_t)(sr16 * sr16);
    a.acc.sumLR += (int32_t)(sl * sr16);
    a.acc.eBass += (uint32_t)(b * b);
    const int32_t md = lo - b;
    a.acc.eMid  += (uint32_t)(md * md);
    a.acc.eTre  += (uint32_t)(t * t);
    a.acc.sampled++;
  }

  if (++a.acc.frames >= a.windowFrames) {                 // akhir jendela: salin ~64 byte lewat seqlock, tidak menunggu siapa pun
    a.acc.frames = a.windowFrames;
    const uint32_t base = sh.seq.load(std::memory_order_relaxed) & ~1U;
    sh.seq.store(base + 1U, std::memory_order_relaxed);
    std::atomic_thread_fence(std::memory_order_seq_cst);
    sh.raw = a.acc;
    std::atomic_thread_fence(std::memory_order_seq_cst);
    sh.seq.store(base + 2U, std::memory_order_relaxed);
    a.acc = AnaRaw{};
    a.windowFrames = 0;                                   // hitung ulang (level/units bisa berubah)
  }
}

// Pembaca (Core 0): maksimal 4 percobaan, tidak pernah menunggu. false = tidak ada snapshot konsisten/baru.
static inline bool anaRead(AnaShared& sh, AnaRaw* out, uint32_t* seqOut) {
  for (int i = 0; i < 4; i++) {
    const uint32_t s1 = sh.seq.load(std::memory_order_relaxed);
    if ((s1 & 1U) || s1 == 0) continue;
    std::atomic_thread_fence(std::memory_order_seq_cst);
    AnaRaw c = sh.raw;
    std::atomic_thread_fence(std::memory_order_seq_cst);
    if (sh.seq.load(std::memory_order_relaxed) == s1) { *out = c; if (seqOut) *seqOut = s1; return true; }
  }
  return false;
}

// ---------------- turunan (Core 0; boleh memakai pembagian/akar) ----------------
static inline uint32_t anaIsqrt64(uint64_t v) {
  uint64_t r = 0, bit = 1ULL << 62;
  while (bit > v) bit >>= 2;
  while (bit) { if (v >= r + bit) { v -= r + bit; r = (r >> 1) + bit; } else r >>= 1; bit >>= 2; }
  return (uint32_t)r;
}

struct AnaResult {
  bool    valid;
  uint16_t rmsQ15, peakQ15;     // 32768 = full scale
  uint8_t bass, mid, treble;    // pembagian energi 0..255 (jumlah ~255)
  int8_t  corr127;              // korelasi stereo -127..+127 (+127 = mono identik)
  uint8_t clip;                 // jumlah frame clip dalam jendela (jenuh di 255)
};

static inline AnaResult anaDerive(const AnaRaw& r) {
  AnaResult o{}; if (r.sampled == 0) return o;
  const uint64_t tot = r.sumLL + r.sumRR;
  uint32_t rms = anaIsqrt64(tot / (2ULL * r.sampled)); if (rms > 65535U) rms = 65535U;
  uint32_t pk = r.peak24 >> 8; if (pk > 65535U) pk = 65535U;
  o.rmsQ15 = (uint16_t)rms; o.peakQ15 = (uint16_t)pk;
  const uint64_t e = r.eBass + r.eMid + r.eTre;
  if (e > 0) {
    o.bass   = (uint8_t)((r.eBass * 255ULL) / e);
    o.mid    = (uint8_t)((r.eMid  * 255ULL) / e);
    o.treble = (uint8_t)((r.eTre  * 255ULL) / e);
  }
  const uint64_t a = anaIsqrt64(r.sumLL), b = anaIsqrt64(r.sumRR), den = a * b;
  if (den) {
    int64_t c = (r.sumLR * 127) / (int64_t)den; if (c > 127) c = 127; if (c < -127) c = -127; o.corr127 = (int8_t)c;
  }
  o.clip = r.clip > 255U ? 255 : (uint8_t)r.clip;
  o.valid = true; return o;
}

#define ANA_FLAG_ENABLED 0x01
#define ANA_FLAG_AUTOOFF 0x02
#define ANA_FLAG_CLIP    0x04
#define ANA_FLAG_VALID   0x08
#define ANA_PAYLOAD_LEN  11
static inline void anaEncodePayload(const AnaResult& r, bool enabled, bool autoOff, uint8_t seqLow, uint8_t* p) {
  p[0] = (uint8_t)((enabled ? ANA_FLAG_ENABLED : 0) | (autoOff ? ANA_FLAG_AUTOOFF : 0) | (r.clip ? ANA_FLAG_CLIP : 0) | (r.valid ? ANA_FLAG_VALID : 0));
  p[1] = (uint8_t)(r.rmsQ15 & 0xFF); p[2] = (uint8_t)(r.rmsQ15 >> 8); p[3] = (uint8_t)(r.peakQ15 & 0xFF); p[4] = (uint8_t)(r.peakQ15 >> 8);
  p[5] = r.bass; p[6] = r.mid; p[7] = r.treble; p[8] = (uint8_t)r.corr127; p[9] = r.clip; p[10] = seqLow;
}

// ---------------- kontrol & governor (Core 0) ----------------
enum AnaOff : uint8_t { ANA_OFF_NONE = 0, ANA_OFF_LOAD = 1, ANA_OFF_LATE = 2 };
#define ANA_LOAD_SLOW   650U   // permil beban DSP: mulai turunkan frekuensi analisis
#define ANA_LOAD_OFF    800U   // permil: matikan otomatis
#define ANA_LOAD_CALM   450U
#define ANA_GOV_PERIOD_MS 1000U

struct AnaCtl {
  bool want = false, autoOff = false; uint8_t reason = ANA_OFF_NONE, level = 0, units = ANA_UNITS_DEFAULT, calm = 0;
  uint32_t lastLate = 0, lastUnder = 0, lastEvalMs = 0; bool primed = false;
  bool effective() const { return want && !autoOff; }
};
extern AnaCtl g_anaCtl;

// Pengguna menyalakan: juga menghapus status auto-off (satu-satunya jalan kembali setelah dimatikan otomatis).
static inline void anaSetUser(AnaCtl& c, bool on, uint8_t units) {
  c.want = on; if (units >= ANA_UNITS_MIN && units <= ANA_UNITS_MAX) c.units = units;
  if (on) { c.autoOff = false; c.reason = ANA_OFF_NONE; c.level = 0; c.calm = 0; }
}
// Evaluasi tiap ANA_GOV_PERIOD_MS. Deteksi late/underrun memakai delta; delta dicatat juga saat analyzer mati agar tidak
// menuduh analyzer atas kejadian lama.
static inline void anaGovEval(AnaCtl& c, bool loadValid, uint32_t load, uint32_t late, uint32_t under) {
  const uint32_t dl = late - c.lastLate, du = under - c.lastUnder;
  c.lastLate = late; c.lastUnder = under;
  if (!c.primed) { c.primed = true; return; }
  if (!c.effective()) { c.calm = 0; return; }
  if ((dl || du) && (!loadValid || load >= ANA_LOAD_SLOW)) { c.autoOff = true; c.reason = ANA_OFF_LATE; return; }
  if ((dl || du) && c.level < ANA_LEVEL_MAX) { c.level++; c.calm = 0; return; }
  if ((dl || du)) { c.autoOff = true; c.reason = ANA_OFF_LATE; return; }
  if (!loadValid) return;
  if (load >= ANA_LOAD_OFF) { c.autoOff = true; c.reason = ANA_OFF_LOAD; return; }
  if (load >= ANA_LOAD_SLOW) {
    if (c.level < ANA_LEVEL_MAX) { c.level++; c.calm = 0; } else { c.autoOff = true; c.reason = ANA_OFF_LOAD; }
    return;
  }
  if (load < ANA_LOAD_CALM) { if (++c.calm >= 10 && c.level > 0) { c.level--; c.calm = 0; } } else c.calm = 0;
}
