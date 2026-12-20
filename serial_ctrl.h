// src/serial_ctrl.h
#pragma once
#include <Arduino.h>
#include <string.h>
#include <stdlib.h>
#include <ctype.h>
#include "config.h"
#include "wdt_diag.h"
#include "dsp_audio.h"
#include "usb_audio_hid.h"
#include "flash_storage.h"
#include "ui_display.h"
#include "eq_batch.h"
#include "ai_proto.h"
#include "perf_protect.h"
#include "cmd_parse.h"
#include "edge_diag.h"

class SerialController {
public:
  void begin() {
    Serial.begin(115200);
  }

  // Memeriksa perintah masuk dari USB CDC Serial maupun WebUSB Vendor Endpoint
  void poll(DisplayUi& ui) {
    while (Serial.available() > 0) {
      const CmdLineEvent ev = _cdc.feed((char)Serial.read());
      if (ev == CMDL_LINE) {
        processLine(_cdc.buf, ui, Serial, false);
        _cdc.reset();
        uac2DrainRxTask();
      } else if (ev == CMDL_TOO_LONG) {
        sendLine(Serial, false, "ERR: baris terlalu panjang");   // v0.7.1: tidak dipotong lalu dieksekusi
      }
    }

    while (g_usbWeb.available() > 0) {
      const CmdLineEvent ev = _web.feed((char)g_usbWeb.read());
      if (ev == CMDL_LINE) {
        processLine(_web.buf, ui, g_usbWeb, true);
        _web.reset();
        uac2DrainRxTask();
      } else if (ev == CMDL_TOO_LONG) {
        sendLine(g_usbWeb, true, "ERR: baris terlalu panjang");
      }
    }
  }

private:
  CmdLineBuf _cdc;   // v0.7.1: perakit baris dari cmd_parse.h (255 karakter maks; lebih = ERR)
  CmdLineBuf _web;

  static int16_t clamp16(int32_t v, int16_t mn, int16_t mx) {
    if (v < mn) return mn;
    if (v > mx) return mx;
    return (int16_t)v;
  }

  static void strToUpper(char* s) {
    while (*s) {
      *s = (char)toupper((unsigned char)*s);
      s++;
    }
  }

  static bool isOnStr(const char* s) {
    return (strcmp(s, "ON") == 0 || strcmp(s, "1") == 0 || strcmp(s, "TRUE") == 0);
  }

  // v0.7.1: argumen numerik KETAT. Input non-angka dibalas "ERR: ..." dan perintah tidak dijalankan (dulu atoi -> 0 diam-diam).
  static const int PRESET_SLOTS = 5;
  bool argSlot(Stream& io, bool isWeb, const char* cmd, const char* t, int* idx0) {
    if (cmdParseIndex(t, PRESET_SLOTS, idx0)) return true;
    char e[56]; snprintf(e, sizeof(e), "ERR: %s butuh slot 1..%d", cmd, PRESET_SLOTS);
    sendLine(io, isWeb, e); return false;
  }
  bool argInt(Stream& io, bool isWeb, const char* cmd, const char* t, int32_t* v) {
    if (cmdParseInt(t, v)) return true;
    char e[56]; snprintf(e, sizeof(e), "ERR: %s butuh angka bulat", cmd);
    sendLine(io, isWeb, e); return false;
  }
  bool argDb(Stream& io, bool isWeb, const char* cmd, const char* t, int16_t* v) {
    if (cmdParseDb01(t, v)) return true;
    char e[56]; snprintf(e, sizeof(e), "ERR: %s butuh angka dB (mis. -3.5)", cmd);
    sendLine(io, isWeb, e); return false;
  }

  // Kirim WebUSB TANPA bisa menggantung (write() bawaan berputar selamanya bila tab web berhenti membaca)
  void webWrite(const char* p, size_t n) {
    if ((int32_t)(millis() - _webMuteUntil) < 0) return;
    uint32_t t0 = millis();
    while (n && g_usbWeb.connected()) {
      size_t w = tud_vendor_write(p, n);
      p += w; n -= w;
      if (w) t0 = millis();                    // batas waktu hanya untuk kiriman yang macet
      if (!n) break;
      tud_vendor_flush();
      if ((uint32_t)(millis() - t0) > 30U) {
        g_diag.usbDrop.fetch_add(1U);
        _webMuteUntil = millis() + 500U;
        break;
      }
      uac2DrainRxTask();
      delay(1);
    }
  }
  uint32_t _webMuteUntil = 0;

  static const char* ocDecisionText(uint8_t d) {
    switch (d) {
      case OC_DEC_YES:        return "OVERCLOCK AKTIF";
      case OC_DEC_NO_BUILD:   return "tidak (build tanpa overclock)";
      case OC_DEC_NO_OPTIN:   return "tidak (belum disetujui)";
      case OC_DEC_NO_SAFE:    return "tidak (Mode Aman)";
      case OC_DEC_NO_WDT:     return "tidak (ada reset watchdog baru-baru ini)";
      case OC_DEC_NO_PLL:     return "tidak (PLL menolak target)";
      case OC_DEC_NO_LATCHED: return "tidak (overclock sebelumnya hang; persetujuan dicabut)";
      default:                return "?";
    }
  }
  static const char* clkStatusText() {
    switch (g_shared.clkStatus.load()) {
      case CLK_RES_IDLE:    return "Status clock: sesuai target";
      case CLK_RES_CHANGED: return "Status clock: berhasil diganti";
      case CLK_RES_HELD:    return g_shared.clkRaiseOk.load() ? "Status clock: ditahan (menunggu saat aman / backoff)"
                                                              : "Status clock: ditahan (gerbang stabilitas/Mode Aman: tidak naik di atas clock boot)";
      case CLK_RES_FAILED:  return "Status clock: percobaan gagal, akan dicoba lagi (terbatas)";
      case CLK_RES_GAVEUP:  return "Status clock: MENYERAH (target tak valid / percobaan habis); clock lama dipertahankan. CLK RETRY untuk coba lagi";
      default:              return "Status clock: ?";
    }
  }

  // v0.5.8: status clock/overclock dalam pesan JSON TERPISAH (ext sudah mendekati batas buffer). PWA lama mengabaikan tipe tak dikenal.
  void sendClkJson(Stream& io, bool isWeb) {
    char json[200];
    snprintf(json, sizeof(json),
      "{\"t\":\"clk\",\"act\":%lu,\"tgt\":%lu,\"st\":%u,\"fl\":%u,\"rz\":%u,\"oc\":%u,\"ocd\":%u,\"ocl\":%u,\"ocb\":%lu}",
      (unsigned long)g_shared.clkActualKhz.load(), (unsigned long)g_shared.clkTargetKhz.load(),
      (unsigned)g_shared.clkStatus.load(), (unsigned)g_shared.clkFailCount.load(), g_shared.clkRaiseOk.load() ? 1U : 0U,
      bootModeOcOptIn(g_sysCfg.safeMode) ? 1U : 0U, (unsigned)g_ocDecision, g_ocLatchedOff ? 1U : 0U,
      (unsigned long)KNIGHT_OVERCLOCK_KHZ);
    sendLine(io, isWeb, json);
  }

  void sendSysJson(Stream& io, bool isWeb) {
    char j[520];
    snprintf(j, sizeof(j),
      "{\"t\":\"sys\",\"c0\":%lu,\"c1\":%lu,\"temp\":%d,\"heap\":%lu,\"up\":%lu,\"wdt\":%lu,\"crumb\":%lu,"
      "\"pc\":%lu,\"i2c\":%lu,\"oled\":%d,\"oinit\":%lu,\"drop\":%lu,\"ovf\":%lu,\"und\":%lu,\"late\":%lu,\"bits\":%lu,\"kbs\":%lu,\"m0\":%lu,\"m1\":%lu,"
      "\"ring\":%lu,\"dmg\":%lu,\"dins\":%lu,\"dst\":%u}",
      (unsigned long)g_diag.c0.load(), (unsigned long)g_diag.c1.load(), (int)analogReadTemp(),
      (unsigned long)rp2040.getFreeHeap(), (unsigned long)(millis() / 1000U), (unsigned long)g_wdtCount,
      (unsigned long)g_resetCrumb, (unsigned long)g_faultPc, (unsigned long)g_diag.i2cErr.load(),
      g_diag.oledOk.load() ? 1 : 0, (unsigned long)g_diag.oledInit.load(), (unsigned long)g_diag.usbDrop.load(),
      (unsigned long)g_diag.ringOvf.load(), (unsigned long)g_shared.perfUnderruns.load(),
      (unsigned long)g_shared.perfLateFrames.load(),
      (unsigned long)g_diag.srcBits.load(), (unsigned long)g_diag.usbKBs.load(),
      (unsigned long)g_diag.mhz0.load(), (unsigned long)g_diag.mhz1.load(),
      (unsigned long)g_shared.perfRingMaxPermille.load(), (unsigned long)g_shared.driftMerges.load(),
      (unsigned long)g_shared.driftInserts.load(), (unsigned)g_shared.driftState.load());
    sendLine(io, isWeb, j);
  }

  void sendLine(Stream& io, bool isWeb, const char* msg) {
    if (!isWeb) { io.print(msg); io.print('\n'); return; }
    webWrite(msg, strlen(msg));
    webWrite("\n", 1);
    tud_vendor_flush();
  }

  void processLine(char* line, DisplayUi& ui, Stream& io, bool isWeb) {
    char rawCopy[256];
    strncpy(rawCopy, line, sizeof(rawCopy) - 1);
    rawCopy[sizeof(rawCopy) - 1] = '\0';

    strToUpper(line);
    char* tok[16] = { nullptr };
    int nTok = 0;
    char* p = strtok(line, " \t");
    while (p && nTok < 16) {
      tok[nTok++] = p;
      p = strtok(nullptr, " \t");
    }
    if (nTok == 0) return;

    const char* cmd = tok[0];

    // v0.6.0-dev: protokol AI berframe (AI:<hex>); baris tanpa prefix ini tidak tersentuh (kompatibel PWA lama)
    if (strncmp(cmd, "AI:", 3) == 0) { aiHandle(cmd + 3, ui, io, isWeb); return; }

    // Telemetri JSON untuk PWA WebUSB
    if (strcmp(cmd, "GET_STATE") == 0) {
      sendFullStateJson(io, isWeb);
      return;
    }
    if (strcmp(cmd, "GET_EXT") == 0) {
      sendExtJson(io, isWeb);
      return;
    }
    if (strcmp(cmd, "GET_OLED") == 0) {
      sendOledJson(io, isWeb);
      return;
    }
    // v0.7.1-dev: DIAG EDGE [CLEAR] | DIAG OLED FREEZE [ON [detik]|OFF]. Hanya diagnostik; `DIAG` polos dan
    // `DIAG <lain>` tetap membalas JSON sys seperti sebelumnya.
    if (strcmp(cmd, "DIAG") == 0 && nTok >= 2 && strcmp(tok[1], "EDGE") == 0) {
      if (nTok >= 3 && strcmp(tok[2], "CLEAR") == 0) { g_edge.hide(); sendLine(io, isWeb, "OK: log DIAG EDGE dikosongkan"); return; }
      if (nTok >= 3) { sendLine(io, isWeb, "ERR: DIAG EDGE [CLEAR]"); return; }
      printEdgeDiag(io, isWeb, ui);
      return;
    }
    if (strcmp(cmd, "DIAG") == 0 && nTok >= 2 && strcmp(tok[1], "OLED") == 0) {
      if (nTok < 3 || strcmp(tok[2], "FREEZE") != 0) { sendLine(io, isWeb, "ERR: DIAG OLED FREEZE [ON [1..600]|OFF]"); return; }
      if (nTok == 3) {
        char l[96];
        snprintf(l, sizeof(l), "OLED beku: %s (sisa %lu dtk) | i2cTx=%lu flush=%lu", ui.renderFrozen() ? "YA" : "tidak",
                 (unsigned long)ui.freezeRemainS(), (unsigned long)g_diag.i2cTx.load(), (unsigned long)g_diag.oledFlush.load());
        sendLine(io, isWeb, l);
        return;
      }
      if (strcmp(tok[3], "OFF") == 0 && nTok == 4) { ui.freezeStop(); sendLine(io, isWeb, "OK: render OLED aktif kembali"); return; }
      if (strcmp(tok[3], "ON") == 0 && nTok <= 5) {
        int32_t sec = (int32_t)FREEZE_DEFAULT_S;
        if (nTok == 5) {
          if (!argInt(io, isWeb, "DIAG OLED FREEZE", tok[4], &sec)) return;
          if (sec < 1 || sec > (int32_t)FREEZE_MAX_S) { sendLine(io, isWeb, "ERR: detik harus 1..600"); return; }
        }
        ui.freezeStart((uint32_t)sec);
        char l[96];
        snprintf(l, sizeof(l), "OK: render OLED DIBEKUKAN %ld dtk (berakhir otomatis). Jangan kirim perintah layar selama uji.", (long)sec);
        sendLine(io, isWeb, l);
        return;
      }
      sendLine(io, isWeb, "ERR: DIAG OLED FREEZE [ON [1..600]|OFF]");
      return;
    }
    if (strcmp(cmd, "GET_SYS") == 0 || strcmp(cmd, "DIAG") == 0) {
      sendSysJson(io, isWeb);
      return;
    }
    if (strcmp(cmd, "GET_VU") == 0) {
      sendVuJson(io, isWeb);
      return;
    }

    // Bantuan & Status Teks
    if (strcmp(cmd, "HELP") == 0 || strcmp(cmd, "?") == 0) {
      printHelp(io, isWeb);
      return;
    }
    if (strcmp(cmd, "STATUS") == 0 || strcmp(cmd, "INFO") == 0) {
      printStatus(io, isWeb);
      return;
    }

    // Manajemen 5 Slot Preset Flash
    if (strlen(cmd) == 2 && cmd[0] == 'P' && cmd[1] >= '1' && cmd[1] <= '5') {
      loadPresetSlot((uint8_t)(cmd[1] - '1'), ui, io, isWeb);
      return;
    }
    if (strcmp(cmd, "LOAD") == 0 && nTok >= 2) {
      int idx;
      if (argSlot(io, isWeb, "LOAD", tok[1], &idx)) loadPresetSlot((uint8_t)idx, ui, io, isWeb);
      return;
    }
    if (strcmp(cmd, "AUTOSAVE") == 0) {
      int idx = (int)g_sysCfg.activePresetIdx;
      if (nTok >= 2 && !argSlot(io, isWeb, "AUTOSAVE", tok[1], &idx)) return;
      if (idx >= 0 && idx < 5) {
        const bool written = syncAutoSaveSlot((uint8_t)idx);
        char out[72];
        snprintf(out, sizeof(out), written ? "OK: Auto-save tersimpan (%s)" : "OK: Auto-save DITUNDA, musik diputar (%s)",
                 g_presets[idx].name);
        sendLine(io, isWeb, out);
      }
      return;
    }
    if (strcmp(cmd, "SAVE") == 0) {
      int idx = (int)g_sysCfg.activePresetIdx;
      if (nTok >= 2 && !argSlot(io, isWeb, "SAVE", tok[1], &idx)) return;
      if (idx >= 0 && idx < 5) {
        g_sysCfg.activePresetIdx = (uint8_t)idx;
        g_presets[idx].dap = g_activeDap;
        const bool written = requestSaveAll();
        ui.wakeFromSleep();
        char out[72];
        snprintf(out, sizeof(out), written ? "OK: Tersimpan ke %s" : "OK: Simpan ke %s DITUNDA sampai musik berhenti",
                 g_presets[idx].name);
        sendLine(io, isWeb, out);
      }
      return;
    }
    if (strcmp(cmd, "NAME") == 0) {
      // v0.7.1: indeks salah / nama kosong dibalas ERR (dulu diam). Logika di cmd_parse.h (diuji di host).
      int idx = 0; char cleanName[10];
      const CmdNameResult nr = cmdParseName(rawCopy, PRESET_SLOTS, &idx, cleanName);
      if (nr == CMDNAME_ERR_INDEX) { sendLine(io, isWeb, "ERR: NAME butuh slot 1..5, mis. NAME 2 JAZZ"); return; }
      if (nr == CMDNAME_ERR_EMPTY) { sendLine(io, isWeb, "ERR: NAME butuh nama (ASCII yang dapat dicetak)"); return; }
      strncpy(g_presets[idx].name, cleanName, 10);
      g_presets[idx].name[9] = '\0';
      markConfigDirty();
      ui.wakeFromSleep();
      char out[48];
      snprintf(out, sizeof(out), "OK: Nama P%d = %s", idx + 1, g_presets[idx].name);
      sendLine(io, isWeb, out);
      return;
    }
    if (strcmp(cmd, "DEL") == 0 || strcmp(cmd, "DELETE") == 0) {
      int idx = (int)g_sysCfg.activePresetIdx;
      if (nTok >= 2 && !argSlot(io, isWeb, "DEL", tok[1], &idx)) return;
      if (idx >= 0 && idx < 5) {
        const bool written = deletePresetSlotNow((uint8_t)idx);
        ui.wakeFromSleep();
        char out[72];
        snprintf(out, sizeof(out), written ? "OK: Slot %d dihapus ke default" : "OK: Slot %d dihapus ke default (Flash DITUNDA sampai musik berhenti)",
                 idx + 1);
        sendLine(io, isWeb, out);
      }
      return;
    }
    if (strcmp(cmd, "RESET") == 0) {
      initDefaultPresets(g_sysCfg, g_presets);
      g_activeDap = g_presets[0].dap;
      publishDapConfigToCore1(g_activeDap, g_shared.sampleRateHz.load());
      g_shared.dacOutputMode.store(g_sysCfg.dacOutputMode);
      const bool written = requestSaveAll();
      ui.wakeFromSleep();
      sendLine(io, isWeb, written ? "OK: Semua preset direset ke default"
                                  : "OK: Semua preset direset ke default (Flash DITUNDA sampai musik berhenti)");
      return;
    }

    // Pemilihan Jalur Output DAC & Nada Uji 1 kHz
    if (strcmp(cmd, "OUT") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "PCM") == 0 || strcmp(tok[1], "I2S") == 0) {
        g_sysCfg.dacOutputMode = DAC_OUT_PCM_I2S;
        g_shared.dacOutputMode.store(DAC_OUT_PCM_I2S);
        markConfigDirty();
        ui.wakeFromSleep();
        sendLine(io, isWeb, "OK: Output = PCM I2S");
      } else if (strcmp(tok[1], "PWM") == 0) {
        g_sysCfg.dacOutputMode = DAC_OUT_PICO_PWM;
        g_shared.dacOutputMode.store(DAC_OUT_PICO_PWM);
        markConfigDirty();
        ui.wakeFromSleep();
        sendLine(io, isWeb, "OK: Output = PICO PWM");
      }
      return;
    }
    if (strcmp(cmd, "TEST") == 0 && nTok >= 2) {
      bool on = isOnStr(tok[1]);
      g_shared.pcmTestTone.store(on);
      ui.wakeFromSleep();
      sendLine(io, isWeb, on ? "OK: Tes Nada 1kHz = ON" : "OK: Tes Nada 1kHz = OFF");
      return;
    }

    // Pengaturan Layar OLED & VU Meter
    if (strcmp(cmd, "VU") == 0 && nTok >= 2) {
      g_sysCfg.vuMeterEnabled = isOnStr(tok[1]);
      markUiConfigDirty();
      ui.wakeFromSleep();
      sendLine(io, isWeb, g_sysCfg.vuMeterEnabled ? "OK: VU Meter = ON" : "OK: VU Meter = OFF");
      return;
    }
    if (strcmp(cmd, "VUSENS") == 0 && nTok >= 2) {
      int32_t sv;
      if (!argInt(io, isWeb, "VUSENS", tok[1], &sv)) return;
      int s = (int)sv;
      if (s < 50) s = 50;
      if (s > 400) s = 400;
      g_sysCfg.vuSensitivityPct = (uint16_t)s;
      markUiConfigDirty();
      ui.wakeFromSleep();
      char out[40];
      snprintf(out, sizeof(out), "OK: Sensitivitas VU = %d%%", s);
      sendLine(io, isWeb, out);
      return;
    }
    if (strcmp(cmd, "BOOTMS") == 0 && nTok >= 2) {
      int32_t msv;
      if (!argInt(io, isWeb, "BOOTMS", tok[1], &msv)) return;
      int ms = (int)msv;
      if (ms < 0) ms = 0;
      if (ms > 5000) ms = 5000;
      g_sysCfg.bootLogoMs = (uint16_t)ms;
      markUiConfigDirty();
      ui.wakeFromSleep();
      char out[44];
      snprintf(out, sizeof(out), "OK: Durasi Logo Boot = %d ms", ms);
      sendLine(io, isWeb, out);
      return;
    }
    if (strcmp(cmd, "WAKE") == 0) {
      ui.userWake();
      sendLine(io, isWeb, (g_sysCfg.screenMode == SCR_OFF) ? "OK: Layar OLED menyala sementara (mode OFF)"
                                                           : "OK: Layar OLED aktif");
      return;
    }
    if (strcmp(cmd, "SCR") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "NORMAL") == 0) {
        g_sysCfg.screenMode = SCR_NORMAL;
        ui.wakeFromSleep();
      } else if (strcmp(tok[1], "DIM") == 0 || strcmp(tok[1], "MEREDUP") == 0) {
        g_sysCfg.screenMode = SCR_MEREDUP;
        ui.wakeFromSleep();
      } else if (strcmp(tok[1], "SLEEP") == 0) {
        g_sysCfg.screenMode = SCR_SLEEP;
        ui.sleepNow();
      } else if (strcmp(tok[1], "OFF") == 0 || strcmp(tok[1], "MATI") == 0) {
        // Mode keempat: panel OLED mati total & tetap mati. Audio/USB/DSP tidak terpengaruh.
        // (Catatan: pada firmware lama "SCR OFF" adalah alias SLEEP; sekarang SLEEP harus ditulis eksplisit.)
        g_sysCfg.screenMode = SCR_OFF;
        ui.powerOffPanel();
      } else {
        sendLine(io, isWeb, "ERR: SCR NORMAL/DIM/SLEEP/OFF");
        return;
      }
      markUiConfigDirty();
      sendLine(io, isWeb, "OK: Mode layar diperbarui");
      return;
    }
    if (strcmp(cmd, "BRI") == 0 && nTok >= 2) {
      int32_t bv;
      if (!argInt(io, isWeb, "BRI", tok[1], &bv)) return;
      int b = (int)bv;
      if (b < 10) b = 10;
      if (b > 100) b = 100;
      g_sysCfg.brightnessPct = (uint8_t)b;
      ui.wakeFromSleep();
      markUiConfigDirty();
      char out[36];
      snprintf(out, sizeof(out), "OK: Kecerahan = %d%%", b);
      sendLine(io, isWeb, out);
      return;
    }
    if (strcmp(cmd, "ROT") == 0 && nTok >= 2) {
      bool rot180;
      if (!cmdParseRot(tok[1], &rot180)) { sendLine(io, isWeb, "ERR: ROT butuh 0, 180, ON, atau OFF"); return; }
      g_sysCfg.rotate180 = rot180;
      ui.wakeFromSleep();
      markUiConfigDirty();
      sendLine(io, isWeb, g_sysCfg.rotate180 ? "OK: Rotasi = 180" : "OK: Rotasi = 0");
      return;
    }

    // ---- v0.7.0: konfigurasi tampilan OLED (semua nilai divalidasi di sini; balasan OK + pesan JSON "oled" sebagai konfirmasi) ----
    // OLED GET | LAYOUT <nama> | TIMEOUT <dim> <sleep> | CYCLE <0|3..60> | PAGES <mask> | INFO <mask> | SENS <5..40>
    //      | REFRESH <NORMAL|ECO|FAST> | CUSTOM <i0> <i1> <i2> <i3> | DEFAULT
    if (strcmp(cmd, "OLED") == 0 && nTok >= 2) {
      if (handleOledCmd(tok, nTok, ui, io, isWeb)) return;
    }
    // ANA ON/OFF: nyalakan/matikan Audio Analyzer ringan (default OFF) — dibutuhkan layout OLED "ANALYZER" (3 pita).
    if (strcmp(cmd, "ANA") == 0 && nTok >= 2) {
      const bool on = isOnStr(tok[1]);
      anaSetUser(g_anaCtl, on, g_anaCtl.units);
      sendLine(io, isWeb, on ? "OK: Analyzer = ON (dimatikan otomatis bila beban tinggi)" : "OK: Analyzer = OFF");
      sendOledJson(io, isWeb);
      return;
    }

    // Automatic Performance Protection
    if (strcmp(cmd, "PROT") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "RECOVER") == 0) {
        g_perf.forceRecover(millis());
        sendLine(io, isWeb, "OK: DSP dikembalikan ke mode normal (dipantau ulang)");
      } else {
        g_sysCfg.perfProtectEnabled = isOnStr(tok[1]) ? 1 : 0;
        markUiConfigDirty();
        sendLine(io, isWeb, g_sysCfg.perfProtectEnabled ? "OK: Automatic Performance Protection = ON"
                                                        : "OK: Automatic Performance Protection = OFF");
      }
      return;
    }
    if (strcmp(cmd, "PROTAUTO") == 0 && nTok >= 2) {
      g_sysCfg.perfAutoRecover = isOnStr(tok[1]) ? 1 : 0;
      markUiConfigDirty();
      sendLine(io, isWeb, g_sysCfg.perfAutoRecover ? "OK: Auto-kembali dari bypass = ON"
                                                   : "OK: Auto-kembali dari bypass = OFF (manual: PROT RECOVER)");
      return;
    }
    if (strcmp(cmd, "PROTREC") == 0 && nTok >= 2) {
      int32_t pv;
      if (!argInt(io, isWeb, "PROTREC", tok[1], &pv)) return;
      int v = (int)pv;
      if (v < 10) v = 10;
      if (v > 90) v = 90;
      g_sysCfg.perfRecoverPct = (uint8_t)v;
      markUiConfigDirty();
      char cb[64];
      snprintf(cb, sizeof(cb), "OK: Auto-kembali ke DSP normal bila beban < %d %%", v);
      sendLine(io, isWeb, cb);
      return;
    }
    if (strcmp(cmd, "CLK") == 0) {
      char cb[112];
      if (nTok >= 2 && (strcmp(tok[1], "ON") == 0 || strcmp(tok[1], "OFF") == 0)) {
        g_sysCfg.clkAuto = (strcmp(tok[1], "ON") == 0) ? 1 : 0;
        markUiConfigDirty();
        sendLine(io, isWeb, g_sysCfg.clkAuto ? "OK: Auto Clock = ON (berlaku saat sample rate berganti / stream berhenti)"
                                              : "OK: Auto Clock = OFF (kembali ke clock boot saat aman)");
      } else if (nTok == 2 && strcmp(tok[1], "RETRY") == 0) {
        // v0.5.8: hapus status "menyerah" (retry Auto Clock habis) tanpa mengubah konfigurasi
        clkCore0RequestRetry();
        sendLine(io, isWeb, "OK: status gagal Auto Clock dihapus; target dicoba lagi pada saat aman");
      } else if (nTok == 2 && strcmp(tok[1], "BOOT") == 0) {
        // v0.5.7: kembali ke clock boot: Auto Clock OFF dan ketiga nilai = "ikut clock boot"
        g_sysCfg.clkAuto = 0;
        g_sysCfg.clkMhz441 = g_sysCfg.clkMhz48 = g_sysCfg.clkMhz96 = 0;
        markUiConfigDirty();
        sendLine(io, isWeb, "OK: Clock kembali ke clock boot (Auto Clock OFF)");
      } else if (nTok >= 3) {
        int32_t rate32;
        if (!cmdParseInt(tok[1], &rate32)) { sendLine(io, isWeb, "ERR: CLK <441|48|96> <MHz|BOOT>"); return; }
        const int rate = (int)rate32;
        uint16_t cfg = 0;
        // Argumen: MHz bulat valid PLL, "BOOT", atau persis clock boot (mis. 307.2)
        if (!clkParseToken(tok[2], CLK_BOOT_KHZ, &cfg)) {
          snprintf(cb, sizeof(cb), "ERR: clock harus BOOT atau MHz bulat %d..%d yang dapat dihasilkan PLL", CLK_MIN_MHZ, CLK_MAX_MHZ);
          sendLine(io, isWeb, cb);
          return;
        }
        if (rate == 441)      g_sysCfg.clkMhz441 = cfg;
        else if (rate == 48)  g_sysCfg.clkMhz48  = cfg;
        else if (rate == 96)  g_sysCfg.clkMhz96  = cfg;
        else { sendLine(io, isWeb, "ERR: CLK <441|48|96> <MHz|BOOT>"); return; }
        markUiConfigDirty();
        if (cfg) snprintf(cb, sizeof(cb), "OK: clock %s kHz = %u MHz", rate == 441 ? "44.1" : (rate == 48 ? "48" : "96"), (unsigned)cfg);
        else     snprintf(cb, sizeof(cb), "OK: clock %s kHz = BOOT (%lu kHz)", rate == 441 ? "44.1" : (rate == 48 ? "48" : "96"),
                          (unsigned long)CLK_BOOT_KHZ);
        sendLine(io, isWeb, cb);
      } else {
        snprintf(cb, sizeof(cb), "Auto Clock: %s | 44.1k=%u 48k=%u 96k=%u MHz (0=BOOT) | aktual=%lu kHz | target=%lu kHz | boot=%lu kHz",
                 g_sysCfg.clkAuto ? "ON" : "OFF", (unsigned)g_sysCfg.clkMhz441, (unsigned)g_sysCfg.clkMhz48,
                 (unsigned)g_sysCfg.clkMhz96, (unsigned long)g_shared.clkActualKhz.load(),
                 (unsigned long)g_shared.clkTargetKhz.load(), (unsigned long)CLK_BOOT_KHZ);
        sendLine(io, isWeb, cb);
        sendLine(io, isWeb, clkStatusText());
      }
      return;
    }
    // v0.5.7: Mode Aman. Boot berikutnya tanpa overclock (240 MHz). Tersimpan di Flash.
    // v0.5.8: hanya bit0 yang diubah; persetujuan overclock (bit1) dipertahankan.
    if (strcmp(cmd, "SAFE") == 0) {
      if (nTok >= 2 && (strcmp(tok[1], "ON") == 0 || strcmp(tok[1], "OFF") == 0)) {
        const bool on = (strcmp(tok[1], "ON") == 0);
        g_sysCfg.safeMode = on ? (uint8_t)(g_sysCfg.safeMode | BOOTMODE_SAFE) : (uint8_t)(g_sysCfg.safeMode & ~BOOTMODE_SAFE);
        const bool written = requestSaveAll();
        char cb[112];
        snprintf(cb, sizeof(cb), "OK: Mode Aman = %s (berlaku setelah cabut-colok; Auto Clock tidak akan naik di atas clock boot)%s",
                 on ? "ON" : "OFF", written ? "" : " | simpan DITUNDA sampai musik berhenti");
        sendLine(io, isWeb, cb);
      } else {
        sendLine(io, isWeb, bootModeIsSafe(g_sysCfg.safeMode) ? "Mode Aman: ON (boot tanpa overclock)" : "Mode Aman: OFF");
      }
      return;
    }
    // v0.5.8: persetujuan overclock saat boot (DEFAULT OFF). Hanya berlaku bila build menyertakannya, bukan Mode Aman,
    // dan tidak ada reset watchdog baru-baru ini. Berlaku setelah cabut-colok. Kestabilan BELUM terbukti di hardware.
    if (strcmp(cmd, "OC") == 0) {
      if (nTok >= 2 && (strcmp(tok[1], "ON") == 0 || strcmp(tok[1], "OFF") == 0)) {
        const bool on = (strcmp(tok[1], "ON") == 0);
        g_sysCfg.safeMode = on ? (uint8_t)(g_sysCfg.safeMode | BOOTMODE_OC_OPTIN) : (uint8_t)(g_sysCfg.safeMode & ~BOOTMODE_OC_OPTIN);
        const bool written = requestSaveAll();
        char cb[160];
        snprintf(cb, sizeof(cb), "OK: Overclock saat boot = %s (berlaku setelah cabut-colok; di luar spesifikasi RP2040, tanpa jaminan stabil)%s",
                 on ? "DISETUJUI" : "OFF", written ? "" : " | simpan DITUNDA sampai musik berhenti");
        sendLine(io, isWeb, cb);
      } else {
        char cb[128];
        snprintf(cb, sizeof(cb), "Overclock: persetujuan=%s | keputusan boot ini=%s | target build=%lu kHz | clock boot=%lu kHz",
                 bootModeOcOptIn(g_sysCfg.safeMode) ? "ON" : "OFF", ocDecisionText(g_ocDecision),
                 (unsigned long)KNIGHT_OVERCLOCK_KHZ, (unsigned long)CLK_BOOT_KHZ);
        sendLine(io, isWeb, cb);
      }
      return;
    }
    if (strcmp(cmd, "PROTBYP") == 0 && nTok >= 2) {
      g_sysCfg.perfAutoBypass = isOnStr(tok[1]) ? 1 : 0;
      markUiConfigDirty();
      sendLine(io, isWeb, g_sysCfg.perfAutoBypass ? "OK: Automatic DSP Bypass = ON"
                                                  : "OK: Automatic DSP Bypass = OFF");
      return;
    }
    if (strcmp(cmd, "PERF") == 0) {
      printPerf(io, isWeb);
      return;
    }

    // v0.6.0-dev: EQ Batch teks. 10 nilai dB WAJIB valid (tanpa clamping); satu saja salah -> seluruhnya ditolak.
    // Satu kali hitung koefisien + satu kali publish ke Core 1 (commitDapChange sekali).
    if (strcmp(cmd, "EQBATCH") == 0) {
      int16_t g[EQB_BANDS]; int bad = -1;
      const uint8_t r = eqbParseTokens((const char* const*)&tok[1], nTok - 1, false, g, &bad);
      if (r != EQB_OK) {
        char cb[64];
        snprintf(cb, sizeof(cb), "ERR: EQBATCH %s (band %d); tidak ada yang diterapkan",
                 r == EQB_ERR_COUNT ? "butuh tepat 10 nilai" : (r == EQB_ERR_RANGE ? "di luar -12..+12 dB" : "format salah"), bad + 1);
        sendLine(io, isWeb, cb);
        return;
      }
      eqbApply(g_activeDap, g, &_eqPrev);
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: EQ Batch diterapkan (1 transaksi)");
      return;
    }

    // Equalizer Parametrik 10-Band
    if (strcmp(cmd, "EQ") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "FLAT") == 0 || strcmp(tok[1], "RESET") == 0) {
        for (int i = 0; i < EQ_BAND_COUNT; i++) g_activeDap.eqGain01dB[i] = 0;
        g_activeDap.eqEnabled = false;
      } else if (nTok >= 3) {
        int16_t eqv[EQ_BAND_COUNT]; int eqn = 0;
        for (int i = 0; i < EQ_BAND_COUNT && i + 1 < nTok; i++, eqn++) {
          if (!argDb(io, isWeb, "EQ", tok[i + 1], &eqv[i])) return;   // satu salah -> tidak ada yang diterapkan
        }
        for (int i = 0; i < eqn; i++) g_activeDap.eqGain01dB[i] = clamp16(eqv[i], -120, 120);
        g_activeDap.eqEnabled = true;
      } else {
        g_activeDap.eqEnabled = isOnStr(tok[1]);
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: 10-Band EQ diperbarui");
      return;
    }
    if (strcmp(cmd, "EQB") == 0 && nTok >= 3) {
      int band; int16_t gv;
      if (!cmdParseIndex(tok[1], EQ_BAND_COUNT, &band)) { sendLine(io, isWeb, "ERR: EQB butuh band 1..10"); return; }
      if (!argDb(io, isWeb, "EQB", tok[2], &gv)) return;
      {
        g_activeDap.eqGain01dB[band] = clamp16(gv, -120, 120);
        if (g_activeDap.eqGain01dB[band] != 0) g_activeDap.eqEnabled = true;
        commitDapChange(ui);
        sendLine(io, isWeb, "OK: Band EQ diperbarui");
      }
      return;
    }

    // Modul DSP Audio (Bit-Perfect, Pre-Amp, Balance, Crossfeed, Night, Limiter, Fade)
    if (strcmp(cmd, "BYP") == 0 && nTok >= 2) {
      g_activeDap.bitPerfectBypass = isOnStr(tok[1]);
      commitDapChange(ui);
      sendLine(io, isWeb, g_activeDap.bitPerfectBypass ? "OK: Bit-Perfect = ON" : "OK: Bit-Perfect = OFF");
      return;
    }
    if (strcmp(cmd, "PRE") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "OFF") == 0) {
        g_activeDap.preampEnabled = false;
      } else if (strcmp(tok[1], "ON") == 0) {
        g_activeDap.preampEnabled = true;
      } else {
        int16_t pdb;
        if (!argDb(io, isWeb, "PRE", tok[1], &pdb)) return;
        g_activeDap.preamp01dB = clamp16(pdb, -240, 240);
        g_activeDap.preampEnabled = (g_activeDap.preamp01dB != 0);
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: Pre-Amp diperbarui");
      return;
    }
    if (strcmp(cmd, "BAL") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "OFF") == 0) {
        g_activeDap.balanceEnabled = false;
      } else if (strcmp(tok[1], "ON") == 0) {
        g_activeDap.balanceEnabled = true;
      } else {
        int16_t bdb;
        if (!argDb(io, isWeb, "BAL", tok[1], &bdb)) return;
        g_activeDap.balance01dB = clamp16(bdb, -60, 60);
        g_activeDap.balanceEnabled = (g_activeDap.balance01dB != 0);
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: L/R Balance diperbarui");
      return;
    }
    if (strcmp(cmd, "CF") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "OFF") == 0) {
        g_activeDap.crossfeedEnabled = false;
      } else if (strcmp(tok[1], "ON") == 0) {
        g_activeDap.crossfeedEnabled = true;
      } else {
        int32_t cv;
        if (!argInt(io, isWeb, "CF", tok[1], &cv)) return;
        g_activeDap.crossfeedLevelPct = (uint8_t)clamp16(cv, 10, 100);
        g_activeDap.crossfeedEnabled = true;
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: Crossfeed diperbarui");
      return;
    }
    if (strcmp(cmd, "NIGHT") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "OFF") == 0) {
        g_activeDap.nightEnabled = false;
      } else if (strcmp(tok[1], "ON") == 0) {
        g_activeDap.nightEnabled = true;
      } else {
        int32_t nv;
        if (!argInt(io, isWeb, "NIGHT", tok[1], &nv)) return;
        g_activeDap.nightIntensityPct = (uint8_t)clamp16(nv, 10, 100);
        g_activeDap.nightEnabled = true;
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: Night/Gaming mode diperbarui");
      return;
    }
    if (strcmp(cmd, "LIM") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "OFF") == 0) {
        g_activeDap.limiterEnabled = false;
        g_activeDap.limiterMode = LIM_MODE_OFF;
      } else if (strcmp(tok[1], "HARD") == 0) {
        g_activeDap.limiterEnabled = true;
        g_activeDap.limiterMode = LIM_MODE_HARD;
      } else {
        g_activeDap.limiterEnabled = true;
        g_activeDap.limiterMode = LIM_MODE_SOFT;
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: Limiter diperbarui");
      return;
    }
    if (strcmp(cmd, "LIMTH") == 0 && nTok >= 2) {
      int16_t lth;
      if (!argDb(io, isWeb, "LIMTH", tok[1], &lth)) return;
      g_activeDap.limiterThresh01dB = clamp16(lth, -240, 0);
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: Limiter Threshold diperbarui");
      return;
    }
    if (strcmp(cmd, "FADE") == 0 && nTok >= 2) {
      if (strcmp(tok[1], "OFF") == 0) {
        g_activeDap.softFadeEnabled = false;
      } else if (strcmp(tok[1], "ON") == 0) {
        g_activeDap.softFadeEnabled = true;
      } else {
        int32_t fv;
        if (!argInt(io, isWeb, "FADE", tok[1], &fv)) return;
        g_activeDap.softFadeMs = (uint16_t)clamp16(fv, 10, 200);
        g_activeDap.softFadeEnabled = true;
      }
      commitDapChange(ui);
      sendLine(io, isWeb, "OK: Soft Fade diperbarui");
      return;
    }

    sendLine(io, isWeb, "ERR: Perintah tidak dikenal (ketik HELP)");
  }

  void loadPresetSlot(uint8_t idx, DisplayUi& ui, Stream& io, bool isWeb) {
    g_sysCfg.activePresetIdx = idx;
    g_activeDap = g_presets[idx].dap;
    publishDapConfigToCore1(g_activeDap, g_shared.sampleRateHz.load());
    markConfigDirty();
    ui.wakeFromSleep();
    char out[48];
    snprintf(out, sizeof(out), "OK: Preset aktif = %s", g_presets[idx].name);
    sendLine(io, isWeb, out);
  }

  // ---- Protokol AI (Fase 2/3). Firmware memvalidasi SETIAP nilai; Cloud/Android tidak bisa mengirim perintah bebas. ----
  AipSession _aip;
  EqSnapshot _eqPrev = {{0}, false, false};

  void aiSend(Stream& io, bool isWeb, uint8_t cmd, uint8_t seq, const uint8_t* pl, uint8_t len, bool cache) {
    uint8_t fr[AIP_MAX_FRAME];
    const size_t n = aipEncode(cmd, seq, pl, len, fr);
    if (n == 0) return;
    if (cache) { memcpy(_aip.lastReply, fr, n); _aip.lastReplyLen = (uint8_t)n; }
    char line[3 + 2 * AIP_MAX_FRAME + 1];
    memcpy(line, "AI:", 3); aipToHex(fr, n, line + 3);
    sendLine(io, isWeb, line);
  }
  void aiNack(Stream& io, bool isWeb, uint8_t seq, uint8_t cmd, uint8_t why, bool cache) {
    const uint8_t pl[2] = {cmd, why}; aiSend(io, isWeb, AIP_CMD_NACK, seq, pl, 2, cache);
  }

  void aiHandle(const char* hex, DisplayUi& ui, Stream& io, bool isWeb) {
    uint8_t buf[AIP_MAX_FRAME + 2]; AipFrame f;
    const size_t n = aipFromHex(hex, buf, sizeof(buf));
    const uint8_t err = n ? aipDecode(buf, n, &f) : (uint8_t)AIP_NACK_FORMAT;
    if (err) {   // paket rusak (CRC/format/panjang/versi): NACK, TIDAK ada perubahan state
      aiNack(io, isWeb, n >= 4 ? buf[3] : 0, n >= 3 ? buf[2] : 0, err, false);
      return;
    }
    if (f.cmd == AIP_CMD_SYNC) {   // Fase 5: sinkron sesi pada seq apa pun (tidak menyentuh audio/DSP)
      if (f.len != 0) { aiNack(io, isWeb, f.seq, f.cmd, AIP_NACK_LEN, false); return; }
      aipSyncSession(_aip, f.seq);
      const uint8_t pl[1] = {f.cmd}; aiSend(io, isWeb, AIP_CMD_ACK, f.seq, pl, 1, true);
      return;
    }
    const uint8_t v = aipCheckSeq(_aip, f.seq);
    if (v == AIP_SEQ_DUP && _aip.lastReplyLen) {   // retransmit: kirim ulang balasan lama, jangan eksekusi lagi
      char line[3 + 2 * AIP_MAX_FRAME + 1]; memcpy(line, "AI:", 3); aipToHex(_aip.lastReply, _aip.lastReplyLen, line + 3);
      sendLine(io, isWeb, line);
      return;
    }
    if (v == AIP_SEQ_BAD) { aiNack(io, isWeb, f.seq, f.cmd, AIP_NACK_SEQ, false); return; }

    uint8_t nack = AIP_NACK_NONE;
    switch (f.cmd) {
      case AIP_CMD_PING: break;
      case AIP_CMD_EQ_BATCH: {
        int16_t g[EQB_BANDS];
        if (f.len != EQB_BANDS) { nack = AIP_NACK_LEN; break; }
        for (int i = 0; i < EQB_BANDS; i++) g[i] = (int16_t)(int8_t)f.pl[i];
        if (g_activeDap.bitPerfectBypass) { nack = AIP_NACK_BITPERFECT; break; }   // Bit-Perfect: prioritas tertinggi
        const uint8_t r = eqbValidate(g, EQB_BANDS, true, nullptr);
        if (r == EQB_ERR_RANGE) { nack = AIP_NACK_RANGE; break; }
        if (r == EQB_ERR_POLICY) { nack = AIP_NACK_POLICY; break; }
        eqbApply(g_activeDap, g, &_eqPrev);
        commitDapChange(ui);
        break;
      }
      case AIP_CMD_EQ_RESTORE:
        if (g_activeDap.bitPerfectBypass) { nack = AIP_NACK_BITPERFECT; break; }
        if (!eqbRestore(g_activeDap, &_eqPrev)) { nack = AIP_NACK_NOSNAPSHOT; break; }
        commitDapChange(ui);
        break;
      case AIP_CMD_ANA_CFG:
        // Analyzer boleh tetap berjalan saat Bit-Perfect (hanya MEMBACA sampel). Governor Core 0 tetap berwenang mematikannya.
        if (f.len != 2 || f.pl[0] > 1 || f.pl[1] < ANA_UNITS_MIN || f.pl[1] > ANA_UNITS_MAX) { nack = AIP_NACK_RANGE; break; }
        anaSetUser(g_anaCtl, f.pl[0] != 0, f.pl[1]);
        break;
      case AIP_CMD_ANA_GET: {
        AnaRaw raw; uint32_t sq = 0; AnaResult res{};
        if (anaRead(g_anaShared, &raw, &sq) && g_anaCtl.effective()) res = anaDerive(raw);
        uint8_t pl[ANA_PAYLOAD_LEN];
        anaEncodePayload(res, g_anaCtl.effective(), g_anaCtl.autoOff, (uint8_t)(sq >> 1), pl);
        _aip.started = true; _aip.lastSeq = f.seq;
        aiSend(io, isWeb, AIP_CMD_ANA_DATA, f.seq, pl, ANA_PAYLOAD_LEN, true);
        return;
      }
      default: nack = AIP_NACK_CMD; break;
    }
    _aip.started = true; _aip.lastSeq = f.seq;
    if (nack) aiNack(io, isWeb, f.seq, f.cmd, nack, true);
    else { const uint8_t pl[1] = {f.cmd}; aiSend(io, isWeb, AIP_CMD_ACK, f.seq, pl, 1, true); }
  }

  void commitDapChange(DisplayUi& ui) {
    if (g_sysCfg.activePresetIdx < 5) {
      g_presets[g_sysCfg.activePresetIdx].dap = g_activeDap;
    }
    publishDapConfigToCore1(g_activeDap, g_shared.sampleRateHz.load());
    markConfigDirty();
    ui.wakeFromSleep();
  }

  void sendVuJson(Stream& io, bool isWeb) {
    char json[256];
    snprintf(json, sizeof(json),
      "{\"t\":\"vu\",\"l\":%lu,\"r\":%lu,\"gr\":%lu,\"sr\":%lu,\"act\":%d,\"mute\":%d,\"test\":%d,\"dirty\":%d,"
      "\"ps\":%u,\"pr\":%u,\"dm\":%u,\"ld\":%lu,\"lv\":%d,\"lp\":%d}",
      (unsigned long)g_shared.vuLeftMilli.load(),
      (unsigned long)g_shared.vuRightMilli.load(),
      (unsigned long)g_shared.limiterGr01dB.load(),
      (unsigned long)g_shared.sampleRateHz.load(),
      g_shared.streamActive.load() ? 1 : 0,
      g_shared.hostMuted.load() ? 1 : 0,
      g_shared.pcmTestTone.load() ? 1 : 0,
      isConfigDirty() ? 1 : 0,
      (unsigned int)g_perf.state, (unsigned int)g_perf.reason, (unsigned int)g_perf.dspMode(),
      (unsigned long)g_perf.loadPermille,
      (g_perf.loadValid ? 1 : 0), (g_perf.loadFromProbe ? 1 : 0)
    );
    sendLine(io, isWeb, json);
  }

  // Field v0.4.5 dikirim sebagai pesan terpisah agar JSON state tetap di bawah batas buffer
  void sendExtJson(Stream& io, bool isWeb) {
    char json[260];
    // v0.5.7: clock aktual & boot dalam kHz ("ckh","bkh"); nilai c441/c48/c96 = MHz bulat, 0 = ikut clock boot; sm = Mode Aman
    snprintf(json, sizeof(json),
      "{\"t\":\"ext\",\"ver\":\"%s\",\"rc\":%u,\"ra\":%u,\"cA\":%u,\"c441\":%u,\"c48\":%u,\"c96\":%u,"
      "\"clk\":%u,\"ckh\":%lu,\"bkh\":%lu,\"sm\":%u,\"cmin\":%d,\"cmax\":%d,\"cboot\":%u}",
      FW_VERSION, (unsigned)g_sysCfg.perfRecoverPct, (unsigned)g_sysCfg.perfAutoRecover, (unsigned)g_sysCfg.clkAuto,
      (unsigned)g_sysCfg.clkMhz441, (unsigned)g_sysCfg.clkMhz48, (unsigned)g_sysCfg.clkMhz96,
      (unsigned)clkActualMhzNow(), (unsigned long)g_shared.clkActualKhz.load(), (unsigned long)CLK_BOOT_KHZ,
      bootModeIsSafe(g_sysCfg.safeMode) ? 1U : 0U, CLK_MIN_MHZ, CLK_MAX_MHZ, (unsigned)CLK_BOOT_MHZ);
    sendLine(io, isWeb, json);
  }

  // v0.7.0: konfigurasi OLED dalam pesan JSON terpisah (state sudah mendekati batas buffer). PWA lama mengabaikan tipe ini.
  void sendOledJson(Stream& io, bool isWeb) {
    const OledCfg& o = g_sysCfg.oled;
    char json[300];
    snprintf(json, sizeof(json),
      "{\"t\":\"oled\",\"lay\":%u,\"dim\":%u,\"slp\":%u,\"cyc\":%u,\"pg\":%u,\"inf\":%u,\"sens\":%u,\"ref\":%u,"
      "\"cus\":[%u,%u,%u,%u],\"scr\":%u,\"ok\":%d,\"ana\":%d,\"anaOff\":%d}",
      (unsigned)o.layout, (unsigned)o.dimSec, (unsigned)o.sleepSec, (unsigned)o.cycleSec, (unsigned)o.pageMask,
      (unsigned)o.infoMask, (unsigned)o.anaSens10, (unsigned)o.refresh,
      (unsigned)o.custom[0], (unsigned)o.custom[1], (unsigned)o.custom[2], (unsigned)o.custom[3],
      (unsigned)g_sysCfg.screenMode, g_diag.oledOk.load() ? 1 : 0,
      g_anaCtl.effective() ? 1 : 0, g_anaCtl.autoOff ? 1 : 0);
    sendLine(io, isWeb, json);
  }

  // Mengembalikan true bila perintah sudah ditangani (balasan terkirim). Logika validasi ada di oled_cfg.h (diuji di host).
  bool handleOledCmd(char** tok, int nTok, DisplayUi& ui, Stream& io, bool isWeb) {
    const char* err = "";
    switch (oledApplyCmd(g_sysCfg.oled, tok, nTok, &err)) {
      case OLEDCMD_NOT_MINE: return false;
      case OLEDCMD_ERR:      sendLine(io, isWeb, err); return true;
      case OLEDCMD_GET:      sendOledJson(io, isWeb); return true;
      default: break;
    }
    ui.oledCfgChanged();
    markUiConfigDirty();
    sendLine(io, isWeb, "OK: Konfigurasi OLED diperbarui");
    sendOledJson(io, isWeb);
    return true;
  }

  void sendFullStateJson(Stream& io, bool isWeb) {
    char json[1024];
    snprintf(json, sizeof(json),
      "{\"t\":\"state\",\"cpu\":%lu,\"sr\":%lu,\"out\":%u,\"test\":%d,\"preset\":%u,\"dirty\":%d,"
      "\"names\":[\"%s\",\"%s\",\"%s\",\"%s\",\"%s\"],"
      "\"vuEn\":%d,\"vuSens\":%u,\"bootMs\":%u,\"scr\":%u,\"bri\":%u,\"rot\":%d,"
      "\"byp\":%d,\"eqEn\":%d,\"eq\":[%d,%d,%d,%d,%d,%d,%d,%d,%d,%d],"
      "\"preEn\":%d,\"pre\":%d,\"balEn\":%d,\"bal\":%d,"
      "\"cfEn\":%d,\"cf\":%u,\"ngtEn\":%d,\"ngt\":%u,"
      "\"limEn\":%d,\"limM\":%u,\"limTh\":%d,\"fadeEn\":%d,\"fadeMs\":%u,"
      "\"pen\":%d,\"pab\":%d,\"ps\":%u,\"prs\":%u,\"dm\":%u,\"ld\":%lu,\"lv\":%d,\"lp\":%d,"
      "\"trip\":%lu,\"late\":%lu,\"und\":%lu,\"srr\":0}",
      (unsigned long)(rp2040.f_cpu() / 1000000UL),
      (unsigned long)g_shared.sampleRateHz.load(),
      (unsigned int)g_sysCfg.dacOutputMode,
      g_shared.pcmTestTone.load() ? 1 : 0,
      (unsigned int)g_sysCfg.activePresetIdx,
      isConfigDirty() ? 1 : 0,
      g_presets[0].name, g_presets[1].name, g_presets[2].name, g_presets[3].name, g_presets[4].name,
      g_sysCfg.vuMeterEnabled ? 1 : 0,
      (unsigned int)g_sysCfg.vuSensitivityPct,
      (unsigned int)g_sysCfg.bootLogoMs,
      (unsigned int)g_sysCfg.screenMode,
      (unsigned int)g_sysCfg.brightnessPct,
      g_sysCfg.rotate180 ? 1 : 0,
      g_activeDap.bitPerfectBypass ? 1 : 0,
      g_activeDap.eqEnabled ? 1 : 0,
      (int)g_activeDap.eqGain01dB[0], (int)g_activeDap.eqGain01dB[1], (int)g_activeDap.eqGain01dB[2],
      (int)g_activeDap.eqGain01dB[3], (int)g_activeDap.eqGain01dB[4], (int)g_activeDap.eqGain01dB[5],
      (int)g_activeDap.eqGain01dB[6], (int)g_activeDap.eqGain01dB[7], (int)g_activeDap.eqGain01dB[8],
      (int)g_activeDap.eqGain01dB[9],
      g_activeDap.preampEnabled ? 1 : 0, (int)g_activeDap.preamp01dB,
      g_activeDap.balanceEnabled ? 1 : 0, (int)g_activeDap.balance01dB,
      g_activeDap.crossfeedEnabled ? 1 : 0, (unsigned int)g_activeDap.crossfeedLevelPct,
      g_activeDap.nightEnabled ? 1 : 0, (unsigned int)g_activeDap.nightIntensityPct,
      g_activeDap.limiterEnabled ? 1 : 0, (unsigned int)g_activeDap.limiterMode,
      (int)g_activeDap.limiterThresh01dB,
      g_activeDap.softFadeEnabled ? 1 : 0, (unsigned int)g_activeDap.softFadeMs,
      g_sysCfg.perfProtectEnabled ? 1 : 0, g_sysCfg.perfAutoBypass ? 1 : 0,
      (unsigned int)g_perf.state, (unsigned int)g_perf.reason, (unsigned int)g_perf.dspMode(),
      (unsigned long)g_perf.loadPermille, (g_perf.loadValid ? 1 : 0), (g_perf.loadFromProbe ? 1 : 0),
      (unsigned long)g_perf.tripCount,
      (unsigned long)g_shared.perfLateFrames.load(), (unsigned long)g_shared.perfUnderruns.load()
    );
    // Panjang JSON dijaga di bawah ukuran buffer; bila terpotong, jangan kirim JSON rusak.
    if (strlen(json) >= sizeof(json) - 1) { sendLine(io, isWeb, "ERR: state terlalu panjang"); return; }
    sendLine(io, isWeb, json);
    sendExtJson(io, isWeb);
    sendClkJson(io, isWeb);
    sendOledJson(io, isWeb);
  }

  void printStatus(Stream& io, bool isWeb) {
    uint8_t pIdx = (g_sysCfg.activePresetIdx < 5) ? g_sysCfg.activePresetIdx : 0;
    sendLine(io, isWeb, "=== KNIGHT-PCM 5102A PICO (10-BAND) ===");
    char line[96];
    snprintf(line, sizeof(line), "Versi  : %s", FW_VERSION);
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "Reset  : %s (tahap %lu)", g_resetByWdt ? "WATCHDOG (hang terdeteksi)" : "normal",
             (unsigned long)g_resetCrumb);
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "CPU    : %lu.%03lu MHz (Auto Clock %s, Mode Aman %s)",
             (unsigned long)(g_shared.clkActualKhz.load() / 1000UL), (unsigned long)(g_shared.clkActualKhz.load() % 1000UL),
             g_sysCfg.clkAuto ? "ON" : "OFF", bootModeIsSafe(g_sysCfg.safeMode) ? "ON" : "OFF");
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "Overclock: %s", ocDecisionText(g_ocDecision));
    sendLine(io, isWeb, line);
    sendLine(io, isWeb, clkStatusText());
    snprintf(line, sizeof(line), "Preset : %s", g_presets[pIdx].name);
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "Rate   : %lu Hz | Out: %s",
             (unsigned long)g_shared.sampleRateHz.load(),
             g_sysCfg.dacOutputMode == DAC_OUT_PCM_I2S ? "PCM I2S" : "PICO PWM");
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "EQ (%s): %.1f %.1f %.1f %.1f %.1f | %.1f %.1f %.1f %.1f %.1f",
             g_activeDap.eqEnabled ? "ON" : "OFF",
             g_activeDap.eqGain01dB[0] / 10.0f, g_activeDap.eqGain01dB[1] / 10.0f,
             g_activeDap.eqGain01dB[2] / 10.0f, g_activeDap.eqGain01dB[3] / 10.0f,
             g_activeDap.eqGain01dB[4] / 10.0f, g_activeDap.eqGain01dB[5] / 10.0f,
             g_activeDap.eqGain01dB[6] / 10.0f, g_activeDap.eqGain01dB[7] / 10.0f,
             g_activeDap.eqGain01dB[8] / 10.0f, g_activeDap.eqGain01dB[9] / 10.0f);
    sendLine(io, isWeb, line);
  }

  // v0.7.1-dev: laporan DIAG EDGE. Hanya MEMBACA log g_edge; tidak menyentuh audio.
  void printEdgeDiag(Stream& io, bool isWeb, DisplayUi& ui) {
    EdgeRec r[EDGE_LOG_N];
    const uint8_t n = g_edge.snapshot(r);
    char line[200];
    snprintf(line, sizeof(line), "=== DIAG EDGE === tercatat=%lu | OLED beku: %s (sisa %lus) | i2cTx=%lu flush=%lu",
             (unsigned long)g_edge.total.load(), g_diag.oledFrozen.load() ? "YA" : "tidak",
             (unsigned long)ui.freezeRemainS(), (unsigned long)g_diag.i2cTx.load(), (unsigned long)g_diag.oledFlush.load());
    sendLine(io, isWeb, line);
    if (n == 0) { sendLine(io, isWeb, "(belum ada edge; putar lalu hentikan musik)"); return; }
    for (uint8_t i = 0; i < n; i++) {
      const EdgeRec& e = r[i];
      snprintf(line, sizeof(line), "#%lu %s t=%lums sr=%lu out=%ld/%ld ring=%lu min=%lu dsp=%s%s jendela=%s",
               (unsigned long)e.idx, e.start ? "START" : "STOP ", (unsigned long)e.atMs, (unsigned long)e.sr,
               (long)e.outL, (long)e.outR, (unsigned long)e.ringRaw, (unsigned long)e.ringMin,
               (e.dspMode & 1U) ? "BP" : ((e.dspMode & 2U) ? "BYP" : "DSP"), (e.dspMode & 4U) ? "+FADE" : "",
               e.done == 1 ? "lengkap" : (e.done == 2 ? "dipotong" : "TERBUKA"));
      sendLine(io, isWeb, line);
      snprintf(line, sizeof(line), "   und %lu>%lu c1 %lu>%lu flush %lu>%lu i2c %lu>%lu rate %lu>%lu txBusy=%u beku=%u",
               (unsigned long)e.und0, (unsigned long)e.und1, (unsigned long)e.c10, (unsigned long)e.c11,
               (unsigned long)e.flush0, (unsigned long)e.flush1, (unsigned long)e.iic0, (unsigned long)e.iic1,
               (unsigned long)e.rate0, (unsigned long)e.rate1, (unsigned)e.txBusy, (unsigned)e.frozen);
      sendLine(io, isWeb, line);
    }
    sendLine(io, isWeb, "Catatan: out = sampel terakhir yang dipancarkan saat edge (skala 32-bit); ring = isi ring MENTAH saat edge (STOP: sebelum clear() diterapkan); min = okupansi terendah dalam jendela 250 ms; und/c1/flush/i2c/rate = nilai saat edge > akhir jendela.");
  }

  void printPerf(Stream& io, bool isWeb) {
    char line[96];
    sendLine(io, isWeb, "=== AUTOMATIC PERFORMANCE PROTECTION ===");
    snprintf(line, sizeof(line), "Protection : %s | Auto DSP Bypass: %s",
             g_sysCfg.perfProtectEnabled ? "ON" : "OFF", g_sysCfg.perfAutoBypass ? "ON" : "OFF");
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "Performance: %s | Reason: %s", g_perf.stateText(), g_perf.reasonText());
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "DSP Mode   : %s | Sample Rate: %lu Hz",
             g_perf.dspModeText(), (unsigned long)g_shared.sampleRateHz.load());
    sendLine(io, isWeb, line);
    if (g_perf.loadValid) {
      snprintf(line, sizeof(line), "DSP load   : %lu.%lu %% of frame time (%s)",
               (unsigned long)(g_perf.loadPermille / 10U), (unsigned long)(g_perf.loadPermille % 10U),
               g_perf.loadFromProbe ? "estimated via probe, DSP bypassed" : "measured");
    } else {
      snprintf(line, sizeof(line), "DSP load   : no measurement (no active stream)");
    }
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "Auto-kembali: %s (beban < %u %%)", g_sysCfg.perfAutoRecover ? "ON" : "OFF", (unsigned)g_sysCfg.perfRecoverPct);
    sendLine(io, isWeb, line);
    snprintf(line, sizeof(line), "Counters   : trips=%lu late=%lu underruns=%lu",
             (unsigned long)g_perf.tripCount, (unsigned long)g_shared.perfLateFrames.load(),
             (unsigned long)g_shared.perfUnderruns.load());
    sendLine(io, isWeb, line);
    sendLine(io, isWeb, "Auto Sample Rate Reduction: UNAVAILABLE (not supported by UAC2 path)");
  }

  void printHelp(Stream& io, bool isWeb) {
    sendLine(io, isWeb, "=== PERINTAH CADANGAN KNIGHT DAC ===");
    sendLine(io, isWeb, "P1..P5 | SAVE [1..5] | AUTOSAVE [1..5] | DEL [1..5] | NAME <1..5> <NAMA> | RESET");
    sendLine(io, isWeb, "EQ b1..b10 | EQB <1..10> <dB> | EQ ON/OFF/FLAT | EQBATCH <10 nilai dB> (all-or-nothing) | AI:<hex frame>");
    sendLine(io, isWeb, "BYP ON/OFF | PRE <-24..24> | BAL <-6..6>");
    sendLine(io, isWeb, "CF <10..100/OFF> | NIGHT <10..100/OFF>");
    sendLine(io, isWeb, "LIM SOFT/HARD/OFF | LIMTH <-24..0> | FADE <10..200>");
    sendLine(io, isWeb, "  SOFT = penghalus menuju 0 dBFS (puncak tidak dijamin = threshold); HARD = batas keras di threshold");
    sendLine(io, isWeb, "OUT PCM/PWM | TEST ON/OFF");
    sendLine(io, isWeb, "DIAG EDGE [CLEAR] | DIAG OLED FREEZE [ON [1..600]|OFF]  (diagnostik klik di tepi stream; tidak mengubah audio)");
    sendLine(io, isWeb, "VU ON/OFF | VUSENS <50..400> | BOOTMS <0..5000>");
    sendLine(io, isWeb, "SCR NORMAL/DIM/SLEEP/OFF | WAKE | BRI <10..100> | ROT <0/180>");
    sendLine(io, isWeb, "OLED LAYOUT <CLASSIC|VUPEAK|ANALYZER|INFO|SYSTEM|COMPACT|CUSTOM> | OLED TIMEOUT <dim> <sleep> | OLED CYCLE <0|3..60>");
    sendLine(io, isWeb, "OLED PAGES <mask> | OLED INFO <mask> | OLED SENS <5..40> | OLED REFRESH <NORMAL|ECO|FAST> | OLED CUSTOM <i0..i3> | OLED GET|DEFAULT | ANA ON/OFF");
    sendLine(io, isWeb, "PROT ON/OFF/RECOVER | PROTBYP ON/OFF | PROTAUTO ON/OFF | PROTREC <10..90> | PERF");
    sendLine(io, isWeb, "CLK | CLK ON/OFF | CLK BOOT | CLK RETRY | CLK <441|48|96> <MHz|BOOT> (100..312, hanya nilai valid PLL)");
    sendLine(io, isWeb, "SAFE ON/OFF (Mode Aman: boot berikutnya 240 MHz, tanpa overclock) | OC ON/OFF (setujui overclock saat boot, default OFF)");
    sendLine(io, isWeb, "STATUS | DIAG | HELP");
  }
};
