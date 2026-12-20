// src/edge_diag.h
// v0.7.1-dev: DIAGNOSTIK klik di tepi stream (start/stop). MURNI (tanpa Arduino/Pico SDK) agar dapat diuji di host.
// Tidak mengubah jalur audio: Core 1 hanya MENYALIN beberapa penghitung ke log kecil saat streamActive berubah dan
// selama jendela EDGE_POST_MS sesudahnya; Core 0 membacanya lewat perintah serial `DIAG EDGE`.
//
// Kepemilikan data:
//   EdgeLog::onEdge / tick  -> hanya Core 1 (satu penulis)
//   EdgeLog::snapshot / hide -> Core 0 (pembaca; seqlock, tanpa mutex)
//   FreezeTimer              -> hanya Core 0 (milik DisplayUi)
#pragma once
#include <stdint.h>
#include <atomic>

#ifndef __not_in_flash_func
#define __not_in_flash_func(f) f      // host: tidak ada Flash XIP
#endif

#define EDGE_LOG_N             8U      // jumlah edge terakhir yang disimpan
#define EDGE_POST_MS           250U    // jendela pengamatan sesudah edge
#define FREEZE_DEFAULT_S       120U    // beku OLED: bawaan
#define FREEZE_MAX_S           600U    // beku OLED: batas atas (otomatis berakhir sendiri)

// Nilai yang dibaca Core 1 pada satu saat (disusun oleh pemanggil di KnightDAC.ino)
struct EdgeSnap {
  uint32_t nowMs;
  int32_t  outL, outR;     // s_outL / s_outR: sampel terakhir yang dipancarkan
  uint32_t und;            // g_shared.perfUnderruns
  uint32_t c1;             // g_diag.c1 (permil)
  uint32_t ringRaw;        // writeIdx - readIdx MENTAH (sebelum flush clear() diterapkan)
  uint32_t ringAvail;      // g_audioRing.available() (memperhitungkan flush)
  uint32_t flush;          // g_diag.oledFlush  (jumlah frame OLED yang dikirim Core 0)
  uint32_t i2c;            // g_diag.i2cTx      (jumlah transfer I2C milik firmware)
  uint32_t rateChg;        // jumlah penggantian sample-rate/clock output oleh Core 1
  uint32_t sr;             // sample rate aktif
  bool     txBusy;         // halaman OLED sedang dikirim saat ini
  bool     frozen;         // render OLED sedang dibekukan
  uint8_t  dspMode;        // bit0 = Bit-Perfect, bit1 = bypass proteksi penuh, bit2 = Soft Fade aktif
};

struct EdgeRec {
  uint32_t idx;            // nomor urut edge sejak boot (1, 2, ...)
  uint8_t  start;          // 1 = stream mulai, 0 = stream berhenti
  uint8_t  done;           // 0 = jendela masih terbuka, 1 = selesai, 2 = dipotong edge berikutnya
  uint8_t  txBusy, frozen, dspMode;
  uint32_t atMs, sr;
  int32_t  outL, outR;
  uint32_t ringRaw, ringMin;       // ringMin: okupansi terendah (available) selama jendela
  uint32_t und0, und1, c10, c11;
  uint32_t flush0, flush1, iic0, iic1, rate0, rate1;
};

struct EdgeLog {
  EdgeRec               rec[EDGE_LOG_N];
  std::atomic<uint32_t> seq{0};        // genap = stabil, ganjil = sedang ditulis
  std::atomic<uint32_t> total{0};      // jumlah edge sejak boot
  std::atomic<uint32_t> hideUpTo{0};   // Core 0 menyembunyikan edge dengan idx <= nilai ini (CLEAR)
  bool                  pending = false;   // Core 1: jendela pasca-edge terbuka

  inline EdgeRec& __not_in_flash_func(cur)() { return rec[(total.load(std::memory_order_relaxed) - 1U) % EDGE_LOG_N]; }

  // Core 1: dipanggil TEPAT saat streamActive berubah.
  inline void __not_in_flash_func(onEdge)(bool start, const EdgeSnap& s) {
    seq.fetch_add(1U);                                   // -> ganjil
    if (pending && total.load(std::memory_order_relaxed) != 0U) cur().done = 2;   // jendela lama dipotong
    const uint32_t n = total.load(std::memory_order_relaxed) + 1U;
    EdgeRec& r = rec[(n - 1U) % EDGE_LOG_N];
    r.idx = n; r.start = start ? 1 : 0; r.done = 0;
    r.txBusy = s.txBusy ? 1 : 0; r.frozen = s.frozen ? 1 : 0; r.dspMode = s.dspMode;
    r.atMs = s.nowMs; r.sr = s.sr; r.outL = s.outL; r.outR = s.outR;
    r.ringRaw = s.ringRaw; r.ringMin = s.ringAvail;
    r.und0 = r.und1 = s.und; r.c10 = r.c11 = s.c1;
    r.flush0 = r.flush1 = s.flush; r.iic0 = r.iic1 = s.i2c; r.rate0 = r.rate1 = s.rateChg;
    total.store(n, std::memory_order_relaxed);
    pending = true;
    seq.fetch_add(1U);                                   // -> genap
  }

  // Core 1: dipanggil berkala HANYA selama pending. Memperbarui nilai akhir; menutup jendela sesudah EDGE_POST_MS.
  inline void __not_in_flash_func(tick)(const EdgeSnap& s) {
    if (!pending) return;
    seq.fetch_add(1U);
    EdgeRec& r = cur();
    if (s.ringAvail < r.ringMin) r.ringMin = s.ringAvail;
    r.und1 = s.und; r.c11 = s.c1; r.flush1 = s.flush; r.iic1 = s.i2c; r.rate1 = s.rateChg;
    if ((int32_t)(s.nowMs - r.atMs) >= (int32_t)EDGE_POST_MS) { r.done = 1; pending = false; }
    seq.fetch_add(1U);
  }

  // Core 0: sembunyikan semua edge yang sudah tercatat (CLEAR). Tidak menyentuh data milik Core 1.
  void hide() { hideUpTo.store(total.load()); }

  // Core 0: salin edge yang terlihat, URUT LAMA -> BARU. Mengembalikan jumlahnya (<= EDGE_LOG_N).
  uint8_t snapshot(EdgeRec* out) const {
    for (int attempt = 0; attempt < 8; attempt++) {
      const uint32_t s1 = seq.load();
      if (s1 & 1U) continue;
      const uint32_t tot = total.load();
      EdgeRec tmp[EDGE_LOG_N];
      for (uint32_t i = 0; i < EDGE_LOG_N; i++) tmp[i] = rec[i];
      if (seq.load() != s1) continue;
      const uint32_t hide = hideUpTo.load();
      const uint32_t first = (tot > EDGE_LOG_N) ? (tot - EDGE_LOG_N + 1U) : 1U;
      uint8_t n = 0;
      for (uint32_t k = first; k <= tot; k++) {
        if (k <= hide) continue;
        out[n++] = tmp[(k - 1U) % EDGE_LOG_N];
      }
      return n;
    }
    return 0;    // Core 1 menulis terus-menerus: jangan mengembalikan data robek
  }
};
extern EdgeLog g_edge;

// Timer beku render OLED (Core 0). Berakhir otomatis; tidak pernah beku selamanya.
struct FreezeTimer {
  bool     on = false;
  uint32_t untilMs = 0;

  void start(uint32_t nowMs, uint32_t sec) {
    if (sec == 0U) sec = FREEZE_DEFAULT_S;
    if (sec > FREEZE_MAX_S) sec = FREEZE_MAX_S;
    on = true;
    untilMs = nowMs + sec * 1000U;
  }
  void stop() { on = false; }
  // true selama beku; berakhir sendiri saat waktunya habis (aman terhadap luapan millis())
  bool active(uint32_t nowMs) {
    if (!on) return false;
    if ((int32_t)(untilMs - nowMs) > 0) return true;
    on = false;
    return false;
  }
  uint32_t remainingS(uint32_t nowMs) const {
    if (!on) return 0U;
    const int32_t d = (int32_t)(untilMs - nowMs);
    return d > 0 ? ((uint32_t)d + 999U) / 1000U : 0U;
  }
};
