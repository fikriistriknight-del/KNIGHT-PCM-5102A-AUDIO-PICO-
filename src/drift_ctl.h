// src/drift_ctl.h
// Kontrol drift clock dua arah (v0.5.7), murni (diuji di host).
// Endpoint UAC2 bertipe ADAPTIVE tanpa feedback: I2S berjalan bebas dari clock host.
//  * okupansi ring naik  -> GABUNG dua frame menjadi satu (buang 1 frame)
//  * okupansi ring turun -> SISIP satu frame hasil interpolasi linear
// Histeresis mencegah bolak-balik. Koreksi maks 1 frame per 256 frame (~0,39 %).
#pragma once
#include <stdint.h>

#ifndef __not_in_flash_func
#define __not_in_flash_func(f) f      // host: tidak ada Flash XIP
#endif

#ifndef AUDIO_RING_FRAMES
#define AUDIO_RING_FRAMES 4096
#endif

#define DRIFT_TARGET_FRAMES  (AUDIO_RING_FRAMES / 2)          // prime ~50 %
#define DRIFT_HI_ON          ((AUDIO_RING_FRAMES * 5U) / 8U)  // 62,5 % -> mulai gabung
#define DRIFT_HI_OFF         ((AUDIO_RING_FRAMES * 9U) / 16U) // 56,3 % -> berhenti gabung
#define DRIFT_LO_ON          ((AUDIO_RING_FRAMES * 3U) / 8U)  // 37,5 % -> mulai sisip
#define DRIFT_LO_OFF         ((AUDIO_RING_FRAMES * 7U) / 16U) // 43,8 % -> berhenti sisip

// mode: 0 = diam, +1 = gabung (ring terlalu penuh), -1 = sisip (ring terlalu kosong)
// Dipanggil dari Core 1: HARUS di SRAM (tidak boleh menyentuh Flash saat Flash ditulis)
static inline int8_t __not_in_flash_func(driftNextMode)(int8_t mode, uint32_t avail) {
  if (mode == 0) {
    if (avail > DRIFT_HI_ON) return 1;
    if (avail < DRIFT_LO_ON) return -1;
    return 0;
  }
  if (mode > 0) return (avail < DRIFT_HI_OFF) ? (int8_t)0 : (int8_t)1;
  return (avail > DRIFT_LO_OFF) ? (int8_t)0 : (int8_t)-1;
}
