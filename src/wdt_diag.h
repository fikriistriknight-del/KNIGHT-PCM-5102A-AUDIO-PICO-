// src/wdt_diag.h
// Diagnosis hang (v0.4.6-dev): watchdog hardware + "breadcrumb" tahap terakhir yang selamat dari reset watchdog.
//  * Bila Core 0 atau Core 1 macet > KNIGHT_WATCHDOG_MS, Pico reset sendiri (USB tersambung ulang, musik bisa lanjut).
//  * Tahap terakhir yang sedang dijalankan disimpan di scratch[0] watchdog; setelah reset, perintah STATUS menampilkannya.
//    Tahap: 1=kuras USB 2=serial/web 3=proteksi 4=daya layar 5=flash 6=siklus layar 66=kuras USB setelah layar
//           61=menggambar 62=hash frame 63=KIRIM I2C layar (display) 64=selesai kirim
//           99=Core1 macet  101=DISPLAYON 102=DISPLAYOFF(OFF) 103=charge pump(SLEEP) 104=DISPLAYOFF(SLEEP)
//           105=kecerahan 110/111=pemulihan bus I2C
#pragma once
#include <Arduino.h>
#include <hardware/watchdog.h>
#include "config.h"

static uint32_t g_resetCrumb = 0;
static bool     g_resetByWdt = false;

static bool g_crumbFreeze = false;      // true: tahap 99 dikunci agar tidak tertimpa loop Core 0
static inline void dbgCrumb(uint32_t id) { if (!g_crumbFreeze) watchdog_hw->scratch[0] = id; }

// g_wdtCount = jumlah reset watchdog BERUNTUN yang terjadi sebelum boot ini. Penghitung di scratch[1]
// dikembalikan ke 0 setelah WDT_STABLE_MS berjalan stabil (lihat dbgWatchdogTick), jadi dua hang yang
// berjarak jam-jam tidak lagi dianggap "beruntun" dan tidak mematikan overclock tanpa alasan.
#define WDT_STABLE_MS 180000UL
static uint32_t g_wdtCount = 0, g_faultPc = 0;
static bool     g_prevBootOc = false;       // v0.5.8: boot SEBELUM reset ini berjalan di overclock (scratch[2])
static bool     g_wdtStable  = false;       // true setelah WDT_STABLE_MS stabil (riwayat reset dianggap bersih)

// true bila tidak ada reset watchdog baru-baru ini: tak pernah reset, atau sudah stabil >= WDT_STABLE_MS.
static inline bool dbgWdtHistoryClean() { return g_wdtCount == 0 || g_wdtStable; }

// HardFault: catat alamat crash lalu reset segera (tidak diam macet)
extern "C" void __attribute__((used)) knightFault(uint32_t* sp) {
  watchdog_hw->scratch[3] = sp[6];
  watchdog_hw->scratch[0] = 200;
  watchdog_reboot(0, 0, 10);
  for (;;) {}
}
extern "C" void __attribute__((naked)) isr_hardfault() {
  __asm volatile("mrs r0, msp\n ldr r1, =knightFault\n bx r1\n");
}

static inline void dbgBootCapture() {
  g_resetCrumb = watchdog_hw->scratch[0];
  // scratch[2] hanya selamat dari reset watchdog (hilang saat power-on), jadi nilai basi tak bisa terbawa
  g_prevBootOc = (watchdog_hw->scratch[2] == OC_SCRATCH_MAGIC);
  watchdog_hw->scratch[2] = 0;
  g_resetByWdt = watchdog_enable_caused_reboot() || (watchdog_caused_reboot() && g_resetCrumb == 200);
  if (g_resetByWdt) {
    const uint32_t s = watchdog_hw->scratch[1];
    g_wdtCount = ((s & 0xFFFF0000UL) == 0x4B440000UL ? (s & 0xFFFFUL) : 0U) + 1U;
    if (g_resetCrumb == 200) g_faultPc = watchdog_hw->scratch[3];
  } else { g_resetCrumb = 0; g_prevBootOc = false; }
  watchdog_hw->scratch[1] = 0x4B440000UL | g_wdtCount;
  watchdog_hw->scratch[0] = 0;
}

// Core 0, tiap siklus loop(): beri makan watchdog selama Core 1 masih berdetak
static inline void dbgWatchdogTick(uint32_t now) {
#if KNIGHT_WATCHDOG_MS > 0
  static bool     init = false;
  static uint32_t lastBeat = 0, lastBeatMs = 0;
  if (!init) { init = true; lastBeatMs = now; }
  const uint32_t b = g_shared.core1Beat.load(std::memory_order_relaxed);
  if (b != lastBeat) { lastBeat = b; lastBeatMs = now; }
  static bool stableCleared = false;
  if ((uint32_t)(now - lastBeatMs) < 3000U) {
    g_crumbFreeze = false; watchdog_update();
    if (!stableCleared && now >= WDT_STABLE_MS) {            // stabil cukup lama -> riwayat "beruntun" dihapus
      stableCleared = true;
      g_wdtStable = true;
      watchdog_hw->scratch[1] = 0x4B440000UL;
    }
  }
  else { g_crumbFreeze = true; watchdog_hw->scratch[0] = 99; }   // Core 1 macet: berhenti memberi makan, watchdog mereset
#endif
}
