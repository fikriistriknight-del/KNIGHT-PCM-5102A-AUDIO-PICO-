// src/ai_proto.h  (v0.6.0-dev, Fase 2) — Protokol AI hemat data di atas Vendor/CDC. MURNI (diuji di host).
// Frame biner (maks 31 byte, muat FIFO vendor 64 B), dikirim sebagai SATU BARIS teks "AI:<hex>\n" agar hidup
// berdampingan dengan protokol baris lama (PWA lama tidak terpengaruh; baris tanpa prefix "AI:" tidak disentuh).
//   [0]=0xA5 magic  [1]=versi  [2]=cmd  [3]=seq  [4]=len(0..24)  [5..]=payload  [..]=CRC16-CCITT(FALSE) LE atas byte 0..akhir payload
// Balasan: cmd 0x80 ACK payload [cmd asal] ; cmd 0x81 NACK payload [cmd asal, alasan]; seq balasan = seq permintaan.
#pragma once
#include <stdint.h>
#include <string.h>

#define AIP_MAGIC      0xA5
#define AIP_VER        1
#define AIP_MAX_PAYLOAD 24
#define AIP_MAX_FRAME  (5 + AIP_MAX_PAYLOAD + 2)

enum AipCmd : uint8_t {
  AIP_CMD_PING       = 0x01,   // payload kosong -> ACK
  AIP_CMD_SYNC       = 0x02,   // Fase 5: sinkron ulang sesi (seq) setelah PWA tersambung ulang; diterima pada seq APA PUN -> ACK
  AIP_CMD_EQ_BATCH   = 0x10,   // payload 10 x int8 (0,1 dB) -> kebijakan AI + validasi firmware
  AIP_CMD_EQ_RESTORE = 0x11,   // kembalikan EQ sebelum perubahan AI terakhir
  AIP_CMD_ANA_GET    = 0x20,   // minta snapshot analyzer terakhir -> balasan AIP_CMD_ANA_DATA (11 byte, lihat analyzer.h)
  AIP_CMD_ANA_CFG    = 0x21,   // payload [enable 0/1, interval 10..25 (x10 ms)] -> ACK; analyzer DEFAULT OFF
  AIP_CMD_ACK        = 0x80,
  AIP_CMD_NACK       = 0x81,
  AIP_CMD_ANA_DATA   = 0x90
};
enum AipNack : uint8_t {
  AIP_NACK_NONE = 0, AIP_NACK_VERSION = 1, AIP_NACK_CRC = 2, AIP_NACK_LEN = 3, AIP_NACK_SEQ = 4, AIP_NACK_CMD = 5,
  AIP_NACK_RANGE = 6, AIP_NACK_POLICY = 7, AIP_NACK_BITPERFECT = 8, AIP_NACK_NOSNAPSHOT = 9, AIP_NACK_FORMAT = 10
};

static inline uint16_t aipCrc16(const uint8_t* d, size_t n) {
  uint16_t c = 0xFFFF;
  for (size_t i = 0; i < n; i++) { c ^= (uint16_t)d[i] << 8; for (int b = 0; b < 8; b++) c = (c & 0x8000) ? (uint16_t)((c << 1) ^ 0x1021) : (uint16_t)(c << 1); }
  return c;
}

static inline size_t aipEncode(uint8_t cmd, uint8_t seq, const uint8_t* pl, uint8_t len, uint8_t* out) {
  if (len > AIP_MAX_PAYLOAD) return 0;
  out[0] = AIP_MAGIC; out[1] = AIP_VER; out[2] = cmd; out[3] = seq; out[4] = len;
  if (len) memcpy(out + 5, pl, len);
  const uint16_t c = aipCrc16(out, 5 + len);
  out[5 + len] = (uint8_t)(c & 0xFF); out[6 + len] = (uint8_t)(c >> 8);
  return 7 + (size_t)len;
}

struct AipFrame { uint8_t cmd, seq, len; uint8_t pl[AIP_MAX_PAYLOAD]; };

// Decode biner; hasil AIP_NACK_NONE = valid. Urutan cek: panjang -> magic/versi -> len -> CRC.
static inline uint8_t aipDecode(const uint8_t* b, size_t n, AipFrame* f) {
  if (n < 7) return AIP_NACK_LEN;
  if (b[0] != AIP_MAGIC) return AIP_NACK_FORMAT;
  if (b[1] != AIP_VER) return AIP_NACK_VERSION;
  const uint8_t len = b[4];
  if (len > AIP_MAX_PAYLOAD || n != (size_t)(7 + len)) return AIP_NACK_LEN;
  const uint16_t c = aipCrc16(b, 5 + len);
  if (b[5 + len] != (uint8_t)(c & 0xFF) || b[6 + len] != (uint8_t)(c >> 8)) return AIP_NACK_CRC;
  f->cmd = b[2]; f->seq = b[3]; f->len = len; if (len) memcpy(f->pl, b + 5, len);
  return AIP_NACK_NONE;
}

// Hex <-> biner (huruf besar/kecil; token sudah di-uppercase oleh processLine). Mengembalikan panjang biner, 0 bila salah.
static inline int aipHexVal(char c) { if (c >= '0' && c <= '9') return c - '0'; if (c >= 'A' && c <= 'F') return c - 'A' + 10; if (c >= 'a' && c <= 'f') return c - 'a' + 10; return -1; }
static inline size_t aipFromHex(const char* h, uint8_t* out, size_t maxOut) {
  size_t n = strlen(h); if (n == 0 || (n & 1) || n / 2 > maxOut) return 0;
  for (size_t i = 0; i < n / 2; i++) { int a = aipHexVal(h[2 * i]), b = aipHexVal(h[2 * i + 1]); if (a < 0 || b < 0) return 0; out[i] = (uint8_t)(a * 16 + b); }
  return n / 2;
}
static inline void aipToHex(const uint8_t* d, size_t n, char* out) {
  static const char* H = "0123456789ABCDEF";
  for (size_t i = 0; i < n; i++) { out[2 * i] = H[d[i] >> 4]; out[2 * i + 1] = H[d[i] & 15]; } out[2 * n] = 0;
}

// Validasi nomor urut. Pertama setelah boot: terima apa saja. Duplikat (retransmit karena ACK hilang): jangan eksekusi
// ulang, kirim ulang balasan terakhir. Selain seq+1: NACK_SEQ.
enum AipSeqVerdict : uint8_t { AIP_SEQ_NEW = 0, AIP_SEQ_DUP = 1, AIP_SEQ_BAD = 2 };
struct AipSession { bool started = false; uint8_t lastSeq = 0; uint8_t lastReply[AIP_MAX_FRAME]; uint8_t lastReplyLen = 0; };
static inline uint8_t aipCheckSeq(const AipSession& s, uint8_t seq) {
  if (!s.started) return AIP_SEQ_NEW;
  if (seq == s.lastSeq) return AIP_SEQ_DUP;
  if (seq == (uint8_t)(s.lastSeq + 1)) return AIP_SEQ_NEW;
  return AIP_SEQ_BAD;
}
// Fase 5: SYNC. PWA tidak tahu lastSeq perangkat setelah reload/reconnect; tanpa SYNC frame pertamanya NACK_SEQ.
// SYNC membuang sesi lama (termasuk balasan cache) dan menetapkan seq SYNC sebagai lastSeq. Tidak mengubah state audio/DSP.
static inline void aipSyncSession(AipSession& s, uint8_t seq) { s.started = true; s.lastSeq = seq; s.lastReplyLen = 0; }
// Timeout sisi host: tidak ada ACK dalam AIP_ACK_TIMEOUT_MS -> kirim ulang dengan seq SAMA (maks AIP_MAX_RETRY), lalu lapor gagal.
#define AIP_ACK_TIMEOUT_MS 300
#define AIP_MAX_RETRY      3
static inline bool aipTimedOut(uint32_t sentMs, uint32_t nowMs) { return (uint32_t)(nowMs - sentMs) >= AIP_ACK_TIMEOUT_MS; }
