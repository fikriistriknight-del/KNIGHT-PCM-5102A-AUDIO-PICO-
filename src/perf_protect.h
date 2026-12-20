// src/perf_protect.h
// Automatic Performance Protection untuk RP2040.
//
// Pembagian kerja (tidak ada mutex, tidak ada alokasi memori, tidak ada kerja LCD di jalur audio):
//   * Core 1 (PerfMeter)  : hanya MENGUKUR waktu proses DSP per frame dengan timer hardware 1 MHz,
//                           lalu menerbitkan hasil per jendela 1024 sampel lewat atomic (satu penulis).
//   * Core 0 (PerfProtect): membaca hasil ukur, menerapkan ambang + hysteresis + waktu konfirmasi,
//                           lalu meminta Core 1 mem-bypass DSP lewat g_shared.protBypass.
//
// Yang DIUKUR (nyata, bukan perkiraan): waktu eksekusi DspEngine::processFrame() dibanding durasi satu
// frame audio (1/sample-rate). Angka ini disebut "DSP load", BUKAN persentase CPU total: RP2040 tidak
// punya counter siklus/CPU-usage hardware dan firmware ini tidak memalsukannya.
#pragma once
#include <Arduino.h>
#include <stdint.h>
#include "config.h"

#if defined(PERF_HOST_TEST)
extern uint32_t g_hostNowUs;
#define PERF_NOW_US() (g_hostNowUs)
#else
#include <hardware/timer.h>
#define PERF_NOW_US() (timer_hw->timerawl)
#endif

// ---------------------------------------------------------------------------
// Parameter (satuan permil dari durasi satu frame audio, ms untuk waktu)
// ---------------------------------------------------------------------------
#define PERF_WINDOW_SAMPLES     1024U   // sampel ukur per jendela (10.7 ms @96k, 21 ms @48k bila DSP aktif)
#define PERF_PROBE_DIVIDER      16U     // saat bypass: 1 dari 16 frame diukur lewat instance probe

#define PERF_WARN_LOAD          750U    // >= 75 %  -> WARNING
#define PERF_TRIP_LOAD          900U    // >= 90 %  -> kandidat proteksi
#define PERF_RECOVER_LOAD       600U    // < 60 %   -> boleh kembali ke DSP (jarak 30 % = hysteresis)
#define PERF_TRIP_CONFIRM_MS    300U    // beban tinggi harus bertahan selama ini (abaikan lonjakan sesaat)
#define PERF_LATE_TRIP          24U     // frame terlambat per 500 ms
#define PERF_RING_HI_PERMILLE   850U    // okupansi ring >= 85 %
#define PERF_RING_CONFIRM_MS    1000U
#define PERF_UNDERRUN_TRIP      3U      // episode ring kosong per 2 detik
#define PERF_WARN_HOLD_MS       3000U   // WARNING tetap tampil sekian lama setelah indikator hilang
#define PERF_RECOVER_BASE_MS    300U    // debounce singkat sebelum DSP aktif lagi
#define PERF_RECOVER_MAX_MS     5000U   // batas backoff bila proteksi kembali aktif saat masa uji
#define PERF_PROBATION_MS       3000U   // masa uji setelah kembali ke DSP
#define PERF_STRIKE_STEP        100U    // tiap gagal-balik: ambang kembali turun 10 % (agar tidak bolak-balik)
#define PERF_STRIKE_DECAY_MS    30000U  // tiap 30 dtk di bypass, satu "gagal" dimaafkan -> coba DSP lagi
#define PERF_STALE_MS           1500U   // tanpa jendela ukur baru selama ini -> pengukuran dianggap tidak valid
// v0.7.1-dev: pemicu tambahan (lihat CHANGELOG)
#define PERF_C1_TRIP            950U    // beban Core 1 TOTAL (g_diag.c1) >= 95 % dihitung sebagai beban tinggi, walau processFrame() < 90 %
#define PERF_HI_GRACE_MS        100U    // satu-dua jendela ukur yang turun sesaat tidak mereset hitungan konfirmasi beban tinggi
#define PERF_DROPOUT_TRIP       2U      // suara putus: dua episode ring-kosong ...
#define PERF_DROPOUT_WINDOW_MS  1500U   // ... dalam jangka ini -> langsung bypass (tanpa syarat beban)
#define PERF_PROBE_PEAK_MAX     1500U   // puncak probe >= 150 % periode frame menahan kembali (dulu 100 %: satu lonjakan IRQ saja sudah menahan)
#define PERF_STRIKE_FLOOR       300U    // ambang kembali tidak turun di bawah 30 % (dulu 10 %) oleh hukuman strike

// ---------------------------------------------------------------------------
// CORE 1: pengukur (dipanggil dari loop1, tanpa pembagian 64-bit di jalur per-frame)
// ---------------------------------------------------------------------------
struct PerfMeter {
  uint32_t sumUs   = 0;
  uint32_t maxUs   = 0;
  uint32_t n       = 0;
  bool     probe   = false;

  inline void __not_in_flash_func(add)(uint32_t dtUs, uint32_t sr, bool fromProbe) {
    if (fromProbe != probe) {          // sumber berganti (DSP <-> probe): mulai jendela baru
      probe = fromProbe;
      sumUs = maxUs = n = 0;
    }
    if (dtUs > 20000U) dtUs = 20000U;  // 20000 * 96000 < 2^32
    sumUs += dtUs;
    if (dtUs > maxUs) maxUs = dtUs;
    // Terlambat = waktu proses melebihi satu periode frame (dt/1e6 > 1/sr). Hanya DSP nyata yang dihitung.
    if (!fromProbe && (dtUs * sr) > 1000000U) {
      g_shared.perfLateFrames.store(g_shared.perfLateFrames.load(std::memory_order_relaxed) + 1U,
                                    std::memory_order_relaxed);
    }
    if (++n >= PERF_WINDOW_SAMPLES) publish(sr);
  }

  // Dipanggil ~tiap 1024 frame dari loop1 (di luar bagian yang diukur)
  inline void __not_in_flash_func(publishRing)(uint32_t ringMaxFrames) {
    g_shared.perfRingMaxPermille.store((ringMaxFrames * 125U) >> 9, std::memory_order_relaxed); // *1000/4096
  }

private:
  inline void __not_in_flash_func(publish)(uint32_t sr) {
    // load(permil) = sum / (n * periode_us) * 1000 = sum * sr / (n * 1000)
    uint32_t load = (uint32_t)(((uint64_t)sumUs * sr) / ((uint64_t)n * 1000ULL));
    uint32_t peak = (uint32_t)(((uint64_t)maxUs * sr) / 1000ULL);
    g_shared.perfLoadPermille.store(load, std::memory_order_relaxed);
    g_shared.perfPeakPermille.store(peak, std::memory_order_relaxed);
    g_shared.perfFromProbe.store(probe, std::memory_order_relaxed);
    g_shared.perfWindowSeq.store(g_shared.perfWindowSeq.load(std::memory_order_relaxed) + 1U);
    sumUs = maxUs = n = 0;
  }
};

// ---------------------------------------------------------------------------
// CORE 0: pengambil keputusan
// ---------------------------------------------------------------------------
class PerfProtect {
public:
  PerfState  state  = PERF_STATE_NORMAL;
  PerfReason reason = PERF_REASON_NONE;     // penyebab proteksi aktif / peringatan terakhir

  uint32_t loadPermille = 0;                // jendela ukur terakhir
  uint32_t peakPermille = 0;
  uint32_t ringPermille = 0;
  bool     loadValid    = false;            // ada jendela ukur baru dalam PERF_STALE_MS
  bool     loadFromProbe = false;           // angka berasal dari probe (estimasi biaya DSP saat di-bypass)
  uint32_t tripCount    = 0;
  uint32_t recoverDelayMs = PERF_RECOVER_BASE_MS;

  void update(uint32_t now) {
    pullMeasurements(now);

    // ---- Proteksi dimatikan pengguna: kembalikan audio ke mode normal secara eksplisit ----
    if (!g_sysCfg.perfProtectEnabled) {
      if (state == PERF_STATE_ACTIVE) exitActive(now, false);
      state  = PERF_STATE_OFF;
      reason = PERF_REASON_NONE;
      clearEvidence();
      return;
    }
    if (state == PERF_STATE_OFF) {
      state = PERF_STATE_NORMAL;
      resyncCounters(now);
    }
    const bool autoBypass = (g_sysCfg.perfAutoBypass != 0);

    if (state == PERF_STATE_ACTIVE && !autoBypass) {   // Automatic DSP Bypass dimatikan pengguna
      exitActive(now, false);
    }

    const bool streaming = g_shared.streamActive.load();
    if (!streaming) {                                  // jeda stream: bukti lama tidak boleh menumpuk
      hiSince = ringSince = loSince = 0;
      undT0 = undT1 = 0;
      underSeen = g_shared.perfUnderruns.load();
    } else if (!streamWas) {
      resyncCounters(now);                             // stream baru mulai: ring-kosong saat awal/jeda bukan "suara putus"
    }
    streamWas = streaming;

    if (probationUntil != 0 && (int32_t)(now - probationUntil) >= 0) {
      probationUntil = 0;
      strikes = 0;
      recoverDelayMs = PERF_RECOVER_BASE_MS;           // lolos masa uji: backoff direset
    }

    if (state == PERF_STATE_ACTIVE) {
      updateActive(now);
      return;
    }

    // ---- Evaluasi indikator saat DSP berjalan normal ----
    // Beban tinggi = processFrame() >= 90 % ATAU beban Core 1 total >= 95 % (I2S/PWM, ring, drift, analyzer ikut dihitung).
    const uint32_t c1 = g_shared.streamActive.load() ? g_diag.c1.load() : 0U;
    if (newWindow && !loadFromProbe) {
      const bool hi = (loadPermille >= PERF_TRIP_LOAD) || (c1 >= PERF_C1_TRIP);
      if (hi) { if (!hiSince) hiSince = now; loSince = 0; }
      else if (hiSince) {                              // turun sesaat tidak langsung membatalkan konfirmasi
        if (!loSince) loSince = now;
        else if ((uint32_t)(now - loSince) >= PERF_HI_GRACE_MS) { hiSince = 0; loSince = 0; }
      }
      if (loadPermille >= PERF_WARN_LOAD || c1 >= PERF_C1_TRIP) markWarn(now, PERF_REASON_DSP_LOAD);

      if (ringPermille >= PERF_RING_HI_PERMILLE && hi) { if (!ringSince) ringSince = now; }
      else ringSince = 0;
    }

    bool lateTrip = false, dropTrip = false;
    if ((uint32_t)(now - lateBaseMs) >= 500U) {
      uint32_t late = g_shared.perfLateFrames.load();
      uint32_t d = late - lateBase;
      lateBase = late; lateBaseMs = now;
      // Penghitung hanya bertambah dari frame DSP nyata; banyak frame terlambat = DSP memang tidak muat, tanpa syarat rata-rata 90 %
      if (d >= PERF_LATE_TRIP && loadValid) lateTrip = true;
      if (d >= 1U) markWarn(now, PERF_REASON_LATE);
    }
    {
      // Deteksi suara putus: tiap episode ring kosong dicatat waktunya; dua episode dalam PERF_DROPOUT_WINDOW_MS = trip segera.
      const uint32_t u = g_shared.perfUnderruns.load();
      const uint32_t nNew = u - underSeen;
      underSeen = u;
      const uint32_t t = now ? now : 1U;
      if (nNew >= 2U)      { undT1 = t; undT0 = t; }
      else if (nNew == 1U) { undT1 = undT0; undT0 = t; }
      if (nNew) markWarn(now, PERF_REASON_UNDERRUN);
      if (undT1 != 0 && undT0 != 0 && (uint32_t)(now - undT1) <= PERF_DROPOUT_WINDOW_MS) dropTrip = true;
    }

    if (autoBypass && streaming && !g_activeDap.bitPerfectBypass) {
      if (dropTrip)                                                      { enterActive(now, PERF_REASON_UNDERRUN); return; }
      if (hiSince && (uint32_t)(now - hiSince) >= PERF_TRIP_CONFIRM_MS)  { enterActive(now, PERF_REASON_DSP_LOAD); return; }
      if (lateTrip)                                                      { enterActive(now, PERF_REASON_LATE);     return; }
      if (ringSince && (uint32_t)(now - ringSince) >= PERF_RING_CONFIRM_MS) { enterActive(now, PERF_REASON_RING);  return; }
    }

    if (warnUntil != 0 && (int32_t)(warnUntil - now) > 0) {
      state = PERF_STATE_WARN;
    } else {
      warnUntil = 0;
      state  = PERF_STATE_NORMAL;
      reason = PERF_REASON_NONE;
    }
  }

  // Perintah pengguna "PROT RECOVER": kembalikan DSP ke normal sekarang (akan trip lagi bila masih berat)
  void forceRecover(uint32_t now) {
    if (state == PERF_STATE_ACTIVE) exitActive(now, true);
  }

  bool isActive() const { return state == PERF_STATE_ACTIVE; }

  const char* stateText() const {
    switch (state) {
      case PERF_STATE_OFF:    return "OFF";
      case PERF_STATE_NORMAL: return "NORMAL";
      case PERF_STATE_WARN:   return "WARNING";
      default:                return "PROTECTION ACTIVE";
    }
  }
  static const char* reasonText(PerfReason r) {
    switch (r) {
      case PERF_REASON_DSP_LOAD: return "DSP LOAD HIGH";
      case PERF_REASON_LATE:     return "LATE DSP FRAMES";
      case PERF_REASON_RING:     return "BUFFER FULL";
      case PERF_REASON_UNDERRUN: return "BUFFER UNDERRUN";
      case PERF_REASON_MANUAL:   return "MANUAL";
      default:                   return "NONE";
    }
  }
  const char* reasonText() const { return reasonText(reason); }

  // 0 = NORMAL, 1 = BIT-PERFECT (pilihan pengguna), 2 = BYPASS (proteksi)
  uint8_t dspMode() const {
    if (g_activeDap.bitPerfectBypass) return 1;
    return g_shared.dspBypassActive.load() ? 2 : 0;
  }
  const char* dspModeText() const {
    uint8_t m = dspMode();
    return (m == 1) ? "BIT-PERFECT" : (m == 2) ? "BYPASS (PROT)" : "NORMAL";
  }

private:
  uint32_t lastSeq = 0, lastWinMs = 0;
  bool     newWindow = false;

  uint32_t hiSince = 0, ringSince = 0, warnUntil = 0;
  uint32_t lateBase = 0, lateBaseMs = 0, underSeen = 0, undT0 = 0, undT1 = 0, loSince = 0;
  bool     streamWas = false;
  uint32_t activeSinceMs = 0, okSince = 0, probationUntil = 0, strikeDecayMs = 0;
  uint8_t  strikes = 0;                      // berapa kali DSP gagal bertahan sesudah kembali dari bypass

  void pullMeasurements(uint32_t now) {
    uint32_t seq = g_shared.perfWindowSeq.load();
    newWindow = (seq != lastSeq);
    if (newWindow) {
      lastSeq       = seq;
      lastWinMs     = now ? now : 1U;
      loadPermille  = g_shared.perfLoadPermille.load();
      peakPermille  = g_shared.perfPeakPermille.load();
      loadFromProbe = g_shared.perfFromProbe.load();
    }
    ringPermille = g_shared.perfRingMaxPermille.load();
    loadValid    = (lastWinMs != 0) && ((uint32_t)(now - lastWinMs) < PERF_STALE_MS);
  }

  void markWarn(uint32_t now, PerfReason r) {
    warnUntil = now + PERF_WARN_HOLD_MS;
    reason    = r;
  }

  void clearEvidence() {
    hiSince = ringSince = loSince = warnUntil = okSince = 0;
    undT0 = undT1 = 0;
  }

  void resyncCounters(uint32_t now) {
    lateBase  = g_shared.perfLateFrames.load();  lateBaseMs  = now;
    underSeen = g_shared.perfUnderruns.load();   undT0 = undT1 = 0;
    clearEvidence();
  }

  void enterActive(uint32_t now, PerfReason r) {
    if (probationUntil != 0 && (int32_t)(probationUntil - now) > 0) {
      // Kembali bermasalah tepat setelah dicoba normal: perpanjang waktu tunggu (backoff ganda)
      recoverDelayMs = (recoverDelayMs * 2U > PERF_RECOVER_MAX_MS) ? PERF_RECOVER_MAX_MS : recoverDelayMs * 2U;
      if (strikes < 8U) strikes++;
    }
    probationUntil = 0;
    tripCount++;
    reason        = r;
    state         = PERF_STATE_ACTIVE;
    activeSinceMs = now;
    strikeDecayMs = now;
    clearEvidence();
    // Urutan: probe dulu, baru bypass; Core 1 melakukan crossfade ~8 ms (tanpa klik, tanpa reset USB).
    g_shared.probeWanted.store(true);
    g_shared.protBypass.store(true);
  }

  void exitActive(uint32_t now, bool startProbation) {
    g_shared.protBypass.store(false);
    g_shared.probeWanted.store(false);
    state  = PERF_STATE_NORMAL;
    reason = PERF_REASON_NONE;
    okSince = 0;
    resyncCounters(now);
    probationUntil = startProbation ? (now + PERF_PROBATION_MS) : 0;
  }

  // Ambang kembali ke DSP dari slider web (10..90 %). Dibatasi 5 % di bawah ambang trip agar tidak langsung trip lagi.
  uint32_t recoverLoad() const {
    uint32_t pct = g_sysCfg.perfRecoverPct;
    if (pct < 10U || pct > 90U) return PERF_RECOVER_LOAD;
    uint32_t v = pct * 10U;
    return (v > PERF_TRIP_LOAD - 50U) ? (PERF_TRIP_LOAD - 50U) : v;
  }

  // Aturan: beban DSP di bawah angka slider -> DSP aktif lagi (bukan bypass).
  void updateActive(uint32_t now) {
    if (!g_sysCfg.perfAutoRecover) return;
    // Probe hanya mengukur RATA-RATA; frame terlambat tidak terlihat. Jika DSP sudah pernah gagal bertahan,
    // ambang kembali diperketat bertahap (strikes) dan dilonggarkan lagi tiap PERF_STRIKE_DECAY_MS.
    if (strikes && (uint32_t)(now - strikeDecayMs) >= PERF_STRIKE_DECAY_MS) { strikes--; strikeDecayMs = now; }
    uint32_t thr = recoverLoad();
    const uint32_t cut = (uint32_t)strikes * PERF_STRIKE_STEP;
    const uint32_t floorLoad = (thr < PERF_STRIKE_FLOOR) ? thr : PERF_STRIKE_FLOOR;   // hukuman tidak boleh melampaui slider pengguna
    thr = (thr > cut + floorLoad) ? (thr - cut) : floorLoad;
    if (newWindow && loadFromProbe) {
      // Beban di bawah angka slider -> DSP aktif lagi; probe dengan puncak >= PERF_PROBE_PEAK_MAX menahan
      if (loadPermille < thr && peakPermille < PERF_PROBE_PEAK_MAX) { if (!okSince) okSince = now ? now : 1U; }
      else okSince = 0;
    }
    // Tidak ada yang perlu dilindungi (musik berhenti / mute / Bit-Perfect): jangan tertahan di bypass
    const bool idle = !g_shared.streamActive.load() || !loadValid || g_activeDap.bitPerfectBypass;
    if ((idle && (uint32_t)(now - activeSinceMs) >= PERF_STALE_MS) ||
        (okSince != 0 && (uint32_t)(now - okSince) >= recoverDelayMs)) {
      exitActive(now, true);
    }
  }
};

extern PerfProtect g_perf;
