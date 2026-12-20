// src/audio_ring.h
// Ring buffer audio lock-free (Core 0 produsen -> Core 1 konsumen). Dipisah dari usb_audio_hid.h (v0.5.7)
// agar dapat diuji di host tanpa TinyUSB.
#pragma once
#include <stdint.h>
#include <atomic>

#ifndef __not_in_flash_func
#define __not_in_flash_func(f) f      // host: tidak ada Flash XIP
#endif

// Kapasitas 4096 frame (~42.7 ms pada 96 kHz, ~85.3 ms pada 48 kHz) di SRAM RP2040
#define AUDIO_RING_FRAMES 4096
#define AUDIO_RING_MASK   (AUDIO_RING_FRAMES - 1)

struct StereoSample24 {
  int32_t l;
  int32_t r;
};

// Lock-Free Single-Producer (Core 0) / Single-Consumer (Core 1) Ring Buffer
// Menggunakan flushTargetIdx agar perintah clear() hanya membuang sampel lama
// tanpa menghapus paket awal dari lagu atau sample rate baru yang masuk setelahnya.
struct AudioRingBuffer {
  StereoSample24 buf[AUDIO_RING_FRAMES];
  std::atomic<uint32_t> writeIdx{0};
  std::atomic<uint32_t> readIdx{0};
  std::atomic<uint32_t> flushTargetIdx{0};
  std::atomic<bool>     flushPending{false};

  inline uint32_t __not_in_flash_func(available)() const {
    uint32_t w = writeIdx.load();
    uint32_t r = readIdx.load();
    if (flushPending.load()) {
      uint32_t target = flushTargetIdx.load();
      if ((int32_t)(target - r) > 0) {
        r = target;
      }
    }
    return (w - r);
  }

  inline void __not_in_flash_func(clear)() {
    uint32_t w = writeIdx.load();
    uint32_t r = readIdx.load();
    if (w != r) {
      flushTargetIdx.store(w);
      flushPending.store(true);
    }
  }

  // Ruang kosong dihitung dari readIdx MENTAH (bukan target flush): slot yang baru di-clear() baru
  // boleh ditimpa setelah Core 1 benar-benar memajukan readIdx. Jika tidak, produsen bisa menimpa slot
  // yang masih akan dibaca konsumen saat ring hampir penuh (sampel korup).
  inline uint32_t __not_in_flash_func(freeSpace)() const {
    uint32_t used = writeIdx.load() - readIdx.load();
    if (used >= (AUDIO_RING_FRAMES - 1)) return 0;
    return (AUDIO_RING_FRAMES - 1) - used;
  }

  inline bool __not_in_flash_func(push)(int32_t l, int32_t r) {
    uint32_t w    = writeIdx.load();
    uint32_t rIdx = readIdx.load();   // lihat catatan di freeSpace(): jangan memakai target flush di sini
    if ((w - rIdx) >= (AUDIO_RING_FRAMES - 1)) {
      return false;
    }
    buf[w & AUDIO_RING_MASK].l = l;
    buf[w & AUDIO_RING_MASK].r = r;
    writeIdx.store(w + 1);
    return true;
  }

  // Konsumen (Core 1) memproses permintaan flush. v0.5.7: dipanggil juga saat stream BELUM primed;
  // sebelumnya flush hanya diproses di pop(), sehingga setelah clear() pada ring hampir penuh readIdx
  // tidak maju, freeSpace() tetap kecil dan produsen terkunci.
  // exchange() dulu, baru baca target: bila clear() dipanggil lagi di antara kedua langkah,
  // flag naik kembali dan permintaan flush berikutnya diproses pada panggilan berikutnya (tidak hilang).
  inline void __not_in_flash_func(applyFlush)() {
    if (flushPending.exchange(false)) {
      const uint32_t r = readIdx.load();
      const uint32_t target = flushTargetIdx.load();
      if ((int32_t)(target - r) > 0) readIdx.store(target);
    }
  }

  inline bool __not_in_flash_func(pop)(StereoSample24& out) {
    applyFlush();
    const uint32_t r = readIdx.load();
    uint32_t w = writeIdx.load();
    if (r == w) {
      return false;
    }
    out = buf[r & AUDIO_RING_MASK];
    readIdx.store(r + 1);
    return true;
  }
};

