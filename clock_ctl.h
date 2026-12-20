// src/clock_ctl.h
// Auto Clock (v0.4.5, dirombak v0.5.7, sinkronisasi & retry v0.5.8): clock CPU mengikuti sample rate, default OFF.
//
// Aturan keselamatan:
//  * Hanya MENAIKKAN tegangan inti (vreg) dan hanya bila register VSEL yang SEBENARNYA lebih rendah dari yang
//    dibutuhkan (v0.5.8: dibaca dari register, tidak lagi mengandalkan asumsi tegangan awal).
//  * Batas clock CLK_MIN_MHZ..CLK_MAX_MHZ (100..312 MHz); nilai harus dapat dihasilkan PLL (clock_logic.h).
//  * Clock hanya diganti saat sample rate berganti, stream berhenti, atau stream belum "primed".
//  * Naik di atas clock boot hanya bila sistem stabil & bukan Mode Aman (clkRaiseAllowed, clock_sync.h).
//  * Core 1 TIDAK membaca g_sysCfg: konfigurasi diterima lewat satu word atomik (g_shared.clkCfgPacked).
//  * `applied` diperbarui hanya setelah clock terbukti berubah; gagal -> retry terbatas lalu menyerah (clock_sync.h).
#pragma once
#include <Arduino.h>
#include <pico/stdlib.h>
#include <hardware/clocks.h>
#include <hardware/vreg.h>
#include "config.h"
#include "wdt_diag.h"

static inline uint32_t clkNowKhz() { return clock_get_hz(clk_sys) / 1000UL; }

static inline enum vreg_voltage clkVregFor(uint32_t khz) {
  switch (clkVregLevelForKhz(khz)) {
    case 2:  return VREG_VOLTAGE_1_25;   // juga untuk 307,2 MHz
    case 1:  return VREG_VOLTAGE_1_20;
    default: return VREG_VOLTAGE_1_15;   // batas resmi 200 MHz membutuhkan >= 1,15 V
  }
}

// Kode VSEL yang sebenarnya diset regulator (nilai enum vreg_voltage = kode VSEL), dibaca dari register.
static inline uint32_t clkVregSelNow() { return (uint32_t)vreg_get_voltage(); }

// RAISE-ONLY: naikkan tegangan hanya bila register menunjukkan nilai lebih rendah dari kebutuhan untuk `khz`.
// Aman dipanggil berulang; tidak pernah menurunkan tegangan.
static inline void clkEnsureVreg(uint32_t khz) {
  const enum vreg_voltage need = clkVregFor(khz);
  if ((uint32_t)need > clkVregSelNow()) {
    vreg_set_voltage(need);
    busy_wait_us_32(2000);
  }
}

// Terapkan clock baru (kHz). true bila set_sys_clock_khz() menerima konfigurasi. Pemanggil (clkSyncStep) lalu
// memverifikasi dengan clkNowKhz(); nilai kembalian ini TIDAK dianggap bukti keberhasilan.
static inline bool clkApplyKhz(uint32_t khz) {
  if (!knightPllValidKhz(khz)) return false;
  if (khz > clkNowKhz()) clkEnsureVreg(khz);          // naik: tegangan dulu, lalu clock
  return set_sys_clock_khz(khz, false);
}

// ---- Core 0: publikasikan konfigurasi & gerbang stabilitas (dipanggil tiap loop() Core 0) ----
// Semua penulis g_sysCfg berjalan di Core 0 (serial/WebUSB/UI/Flash), jadi cukup satu titik publikasi di sini.
// Satu word atomik -> Core 1 selalu melihat kombinasi (Auto, 44,1k, 48k, 96k) yang utuh, tanpa mutex.
static inline void clkCore0Publish(uint32_t nowMs) {
  static uint32_t lastPacked = 0xFFFFFFFFUL;
  const uint32_t p = clkPackCfg(g_sysCfg.clkAuto != 0, g_sysCfg.clkMhz441, g_sysCfg.clkMhz48, g_sysCfg.clkMhz96);
  if (p != lastPacked) {
    lastPacked = p;
    g_shared.clkCfgPacked.store(p, std::memory_order_relaxed);
    g_shared.clkCfgGen.store(g_shared.clkCfgGen.load(std::memory_order_relaxed) + 1U, std::memory_order_release);
  }
  g_shared.clkRaiseOk.store(clkRaiseAllowed(bootModeIsSafe(g_sysCfg.safeMode), dbgWdtHistoryClean(), nowMs),
                            std::memory_order_relaxed);
}

// Perintah CLK RETRY: hapus status "menyerah" tanpa mengubah konfigurasi. Hanya Core 0 yang menulis clkCfgGen.
static inline void clkCore0RequestRetry() {
  g_shared.clkCfgGen.store(g_shared.clkCfgGen.load(std::memory_order_relaxed) + 1U, std::memory_order_release);
}

// ---- Core 1: dipanggil dari loop1. allowNow=false: hanya hitung, jangan ganti clock sekarang. ----
// Mengembalikan true bila clock BERUBAH (pemanggil menghitung ulang pembagi I2S/PWM).
static inline bool clkCore1Sync(uint32_t sr, bool allowNow, uint32_t nowMs) {
  static ClkSync  s;
  static uint32_t pubTarget = 0xFFFFFFFFUL;
  static uint8_t  pubStatus = 0xFF, pubFails = 0xFF;

  // gen dibaca (acquire) SEBELUM packed: bila gen baru terlihat, packed paling tidak sebaru itu.
  const uint32_t gen    = g_shared.clkCfgGen.load(std::memory_order_acquire);
  const uint32_t packed = g_shared.clkCfgPacked.load(std::memory_order_relaxed);
  const uint32_t want   = clkSelectKhzPacked(packed, sr, CLK_BOOT_KHZ);
  bool moved = false;
  const ClkResult r = clkSyncStep(s, want, allowNow, g_shared.clkRaiseOk.load(std::memory_order_relaxed),
                                  CLK_BOOT_KHZ, gen, nowMs, clkApplyKhz, clkNowKhz, &moved);
  if (moved) g_shared.clkActualKhz.store(s.applied, std::memory_order_relaxed);   // clock AKTUAL (bukan target)
  if (want != pubTarget)       { pubTarget = want;        g_shared.clkTargetKhz.store(want, std::memory_order_relaxed); }
  if ((uint8_t)r != pubStatus) { pubStatus = (uint8_t)r;  g_shared.clkStatus.store((uint8_t)r, std::memory_order_relaxed); }
  if (s.failCount != pubFails) { pubFails = s.failCount;  g_shared.clkFailCount.store(s.failCount, std::memory_order_relaxed); }
  return moved;
}
