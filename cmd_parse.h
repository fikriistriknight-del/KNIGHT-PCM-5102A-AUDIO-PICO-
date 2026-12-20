// src/cmd_parse.h (v0.7.1) — logika MURNI parser perintah teks (tanpa Arduino/TinyUSB) agar bisa diuji di host,
// mengikuti pola oled_cfg.h. serial_ctrl.h memakai fungsi-fungsi ini; perilaku perintah VALID tidak berubah.
//  - cmdParseInt / cmdParseDb01 / cmdParseIndex / cmdParseRot : parser KETAT (input non-angka ditolak, bukan dianggap 0).
//  - CmdLineBuf  : perakit baris; baris > 255 karakter ditolak (tidak dipotong lalu dieksekusi).
//  - cmdParseName: ekstraksi indeks + nama untuk perintah NAME.
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#define CMD_INT_SAT 1000000000L   // bilangan yang berlebihan dijenuhkan (lalu di-clamp pemanggil, seperti perilaku lama), bukan overflow

// Bilangan bulat desimal: [+-]digit+ . Tidak boleh ada karakter lain (spasi, huruf, titik, kosong).
static inline bool cmdParseInt(const char* s, int32_t* out) {
  if (!s || !*s) return false;
  bool neg = false;
  if (*s == '-') { neg = true; s++; } else if (*s == '+') { s++; }
  if (!*s) return false;
  int64_t v = 0;
  for (; *s; s++) {
    if (*s < '0' || *s > '9') return false;
    if (v < CMD_INT_SAT) v = v * 10 + (*s - '0');
  }
  if (v > CMD_INT_SAT) v = CMD_INT_SAT;
  *out = (int32_t)(neg ? -v : v);
  return true;
}

// Indeks berbasis-1 (1..n) -> berbasis-0. Mengembalikan false bila bukan angka atau di luar 1..n.
static inline bool cmdParseIndex(const char* s, int n, int* idx0) {
  int32_t v;
  if (!cmdParseInt(s, &v)) return false;
  if (v < 1 || v > n) return false;
  *idx0 = (int)(v - 1);
  return true;
}

// Desimal dB ("+5.5", "-12", "3,5", ".5", "5.") -> satuan 0,1 dB, dijepit ke ±300 (sama seperti parseDb01 lama).
// Beda dari lama: karakter lain (mis. "5.5dB", "abc", "", "+", ".", "1e3") DITOLAK. Digit pecahan kedua dst. diabaikan
// (dipotong), seperti perilaku lama, mis. "3.25" -> 3,2 dB.
static inline bool cmdParseDb01(const char* s, int16_t* out) {
  if (!s || !*s) return false;
  int sign = 1;
  if (*s == '-') { sign = -1; s++; } else if (*s == '+') { s++; }
  int32_t whole = 0; bool any = false;
  while (*s >= '0' && *s <= '9') { any = true; if (whole < 10000) whole = whole * 10 + (*s - '0'); s++; }
  int32_t tenth = 0;
  if (*s == '.' || *s == ',') {
    s++;
    bool first = true;
    while (*s >= '0' && *s <= '9') { any = true; if (first) { tenth = *s - '0'; first = false; } s++; }
  }
  if (*s != '\0' || !any) return false;
  int32_t v = sign * (whole * 10 + tenth);
  if (v < -300) v = -300;
  if (v > 300) v = 300;
  *out = (int16_t)v;
  return true;
}

// ROT: "180"/"ON"/"1"/"TRUE" -> true (180 derajat); "0"/"OFF"/"FALSE" -> false (0 derajat); selain itu DITOLAK.
// Token diharapkan sudah huruf besar (firmware memanggil strToUpper pada baris).
static inline bool cmdParseRot(const char* s, bool* rot180) {
  if (!s) return false;
  if (!strcmp(s, "180") || !strcmp(s, "ON") || !strcmp(s, "1") || !strcmp(s, "TRUE")) { *rot180 = true;  return true; }
  if (!strcmp(s, "0")   || !strcmp(s, "OFF") || !strcmp(s, "FALSE"))                  { *rot180 = false; return true; }
  return false;
}

// ---- Perakit baris ----
// Kapasitas 256 B = 255 karakter + NUL. Karakter ke-256 (tanpa newline) menandai baris terlalu panjang:
// feed() mengembalikan CMDL_TOO_LONG SEKALI, lalu semua karakter dibuang sampai newline berikutnya (buffer di-reset di sana).
enum CmdLineEvent : uint8_t { CMDL_NONE = 0, CMDL_LINE = 1, CMDL_TOO_LONG = 2 };

struct CmdLineBuf {
  static const size_t CAP = 256;
  char   buf[CAP];
  size_t len = 0;
  bool   overflow = false;

  CmdLineEvent feed(char c) {
    if (c == '\r' || c == '\n') {
      if (overflow) { overflow = false; len = 0; return CMDL_NONE; }   // ERR sudah dikirim saat overflow terdeteksi
      if (len > 0) { buf[len] = '\0'; return CMDL_LINE; }              // pemanggil memproses lalu memanggil reset()
      return CMDL_NONE;
    }
    if (overflow) return CMDL_NONE;                                    // buang sisa baris panjang
    if (len < CAP - 1) { buf[len++] = c; return CMDL_NONE; }
    overflow = true; len = 0;                                          // 256+ karakter: tolak seluruh baris
    return CMDL_TOO_LONG;
  }
  void reset() { len = 0; }
};

// ---- NAME <1..5> <NAMA> ----
enum CmdNameResult : uint8_t { CMDNAME_OK = 0, CMDNAME_ERR_INDEX = 1, CMDNAME_ERR_EMPTY = 2 };

static inline bool cmdIsWs(char c) { return c == ' ' || c == '\t'; }

// raw = baris ASLI (huruf besar/kecil dipertahankan; nama di-huruf-besarkan di sini). out[10] selalu diakhiri NUL.
// Aturan nama sama dengan firmware lama: maks 9 karakter, hanya ASCII 32..126, '"' dan '\' menjadi '_', huruf besar.
static inline CmdNameResult cmdParseName(const char* raw, int nSlots, int* idx0, char out[10]) {
  memset(out, 0, 10);
  const char* s = raw ? raw : "";
  while (cmdIsWs(*s)) s++;
  while (*s && !cmdIsWs(*s)) s++;            // lewati kata perintah (NAME)
  while (cmdIsWs(*s)) s++;
  char idxTok[12]; size_t k = 0;
  while (*s && !cmdIsWs(*s)) { if (k < sizeof(idxTok) - 1) idxTok[k] = *s; k++; s++; }
  if (k == 0 || k >= sizeof(idxTok)) return CMDNAME_ERR_INDEX;   // indeks hilang / terlalu panjang untuk angka valid
  idxTok[k] = '\0';
  if (!cmdParseIndex(idxTok, nSlots, idx0)) return CMDNAME_ERR_INDEX;
  while (cmdIsWs(*s)) s++;
  size_t j = 0;
  for (size_t i = 0; s[i] != '\0' && j < 9; i++) {
    char ch = s[i];
    if (ch == '"' || ch == '\\') ch = '_';
    if (ch >= 32 && ch <= 126) out[j++] = (ch >= 'a' && ch <= 'z') ? (char)(ch - 32) : ch;
  }
  out[j] = '\0';
  return j > 0 ? CMDNAME_OK : CMDNAME_ERR_EMPTY;
}
