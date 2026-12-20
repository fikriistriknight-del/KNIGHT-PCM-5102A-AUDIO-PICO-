// src/ui_display.h
#pragma once
#include <Arduino.h>
#include <Wire.h>
#include "edge_diag.h"
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <hardware/gpio.h>
#include <hardware/i2c.h>
#define I2C_OLED_HZ 400000UL
#include "wdt_diag.h"
#include "config.h"
#include "perf_protect.h"

// Deklarasi pendahuluan agar pengurasan paket USB Audio tetap berjalan selama splash screen
void uac2DrainRxTask();

class DisplayUi {
public:
  // clkDuring=800 kHz, clkAfter=400 kHz: library mengatur ulang clock di setiap transaksi,
  // jadi Wire.setClock() manual tidak berpengaruh.
  Adafruit_SSD1306 oled{OLED_WIDTH, OLED_HEIGHT, &Wire, -1, 400000UL, 400000UL};

  uint32_t lastActivityMs    = 0;
  uint32_t volOverlayUntilMs = 0;
  uint32_t lastVolSeq        = 0;
  uint32_t lastFrameHash     = 0;
  FreezeTimer frz;                      // v0.7.1-dev: beku render OLED sementara (uji A/B klik tepi stream)

  bool     isDimmed          = false;
  bool     isSleeping        = false;
  bool     tempWakeForVol    = false;
  bool     oledReady         = false;
  bool     isOff             = false;   // panel mati total (DISPLAYOFF + charge pump off)
  uint32_t rampStartMs       = 0;       // soft-start kecerahan saat layar menyala (0 = tidak aktif)
  uint32_t rampLastMs        = 0;
  uint32_t offTempUntilMs    = 0;       // WAKE eksplisit saat mode OFF: nyala sementara sampai waktu ini

  int      peakHoldL         = 0;
  int      peakHoldR         = 0;
  uint8_t  peakTimerL        = 0;
  uint8_t  peakTimerR        = 0;
  uint8_t  curPage           = 0;       // layout yang sedang tampil (v0.7.0)
  uint32_t pageSwitchMs      = 0;

  void begin() {
    pinMode(PIN_OLED_SDA, INPUT_PULLUP);
    pinMode(PIN_OLED_SCL, INPUT_PULLUP);
    Wire.setSDA(PIN_OLED_SDA);
    Wire.setSCL(PIN_OLED_SCL);
    Wire.begin();
    Wire.setClock(I2C_OLED_HZ);
    delay(100);                 // beri waktu modul OLED selesai power-up
    if (!initPanel()) {         // dicoba lagi otomatis oleh service()
      lastActivityMs = millis();
      return;
    }

    lastVolSeq = g_shared.volEventSeq.load();
    curPage = g_sysCfg.oled.layout; pageSwitchMs = millis();   // v0.7.0
    applyOrientationAndBrightness(false);

    if (g_sysCfg.bootLogoMs > 0 && g_sysCfg.screenMode != SCR_OFF) {
      oled.clearDisplay();
      oled.drawBitmap(0, 0, knight_logo, 128, 48, SSD1306_WHITE);
      oled.drawFastHLine(0, 49, 128, SSD1306_WHITE);
      oled.setTextSize(1);
      oled.setTextColor(SSD1306_WHITE);
      oled.setCursor(2, 53);
      oled.print("KNIGHT-PCM 5102A PICO");
      flushAll();

      uint32_t splashStart = millis();
      while ((uint32_t)(millis() - splashStart) < g_sysCfg.bootLogoMs) {
        uac2DrainRxTask();
        watchdog_update();
        delay(2);
      }
    }

    lastActivityMs = millis();
    lastFrameHash = 0;

    if (g_sysCfg.screenMode == SCR_OFF) {
      oled.clearDisplay();
      flushAll();
      powerOffPanel();
    }
  }

  // Aktivitas biasa (perintah EQ/preset/dll). Pada mode OFF layar TIDAK dinyalakan oleh aktivitas biasa.
  void wakeFromSleep() {
    if (!oledReady) return;
    if (g_sysCfg.screenMode == SCR_OFF) return;
    tempWakeForVol = false;
    if (isSleeping) {
      showPanel();
      isSleeping = false;
    }
    if (isDimmed) {
      isDimmed = false;
    }
    applyOrientationAndBrightness(false);
    lastActivityMs = millis();
    lastFrameHash = 0;
  }

  // Perintah WAKE eksplisit dari pengguna: pada mode OFF layar menyala sementara (AUTO_SLEEP_MS)
  // lalu mati lagi; pada mode lain sama seperti wakeFromSleep().
  void userWake() {
    if (!oledReady) return;
    if (g_sysCfg.screenMode != SCR_OFF) {
      wakeFromSleep();
      return;
    }
    if (isSleeping) {
      showPanel();
      isSleeping = false;
    }
    applyOrientationAndBrightness(false);
    offTempUntilMs = millis() + (uint32_t)g_sysCfg.oled.sleepSec * 1000UL;
    if (offTempUntilMs == 0) offTempUntilMs = 1;
    lastFrameHash = 0;
  }

  // Mode OFF: OLED SSD1306 tidak punya backlight terpisah; yang dimatikan adalah seluruh panel
  // (DISPLAYOFF). Charge pump SENGAJA dibiarkan hidup: menyalakannya kembali saat bangun
  // menarik arus lonjakan dan memerlukan tunggu ~100 ms di Core 0, yang diduga membuat musik
  // berhenti dan Pico hang. Pasokan VCC modul OLED tetap tersambung (bukan pemutusan daya fisik).
  void powerOffPanel() {
    if (!oledReady) return;
    tempWakeForVol = false;
    offTempUntilMs = 0;
    volOverlayUntilMs = 0;
    isDimmed   = false;
    isSleeping = true;
    isOff      = true;
    dbgCrumb(102);
    cmd(SSD1306_DISPLAYOFF);
  }

  void sleepNow() {
    if (!oledReady) return;
    tempWakeForVol = false;
    offTempUntilMs = 0;
    if (isOff) {                       // dari OFF ke SLEEP: hidupkan charge pump lagi agar wake normal berfungsi
      dbgCrumb(103);
      cmd(SSD1306_CHARGEPUMP);
      cmd(0x14);
      isOff = false;
    }
    isSleeping = true;
    dbgCrumb(104);
    cmd(SSD1306_DISPLAYOFF);
  }

  void applyOrientationAndBrightness(bool dimmed) {
    if (!oledReady) return;
    dbgCrumb(105);
    oled.setRotation(g_sysCfg.rotate180 ? 2 : 0);
    uint8_t contrast = dimmed ? 2 : (uint8_t)((g_sysCfg.brightnessPct * 255) / 100);
    if (contrast < 1) contrast = 1;
    if (rampStartMs != 0) {               // soft-start: kecerahan naik bertahap ~300 ms agar arus tidak melonjak
      uint32_t dt = millis() - rampStartMs;
      if (dt < 300U) {
        uint32_t c = ((uint32_t)contrast * (dt + 20U)) / 320U;
        contrast = (uint8_t)(c < 1U ? 1U : c);
      }
    }
    cmd(SSD1306_SETCONTRAST);
    cmd(contrast);
  }

  void updatePowerState() {
    if (!oledReady) return;
    if (renderFrozen()) return;       // v0.7.1-dev: tidak ada perintah daya/kecerahan panel selama uji beku
    uint32_t now = millis();

    if (rampStartMs != 0 && (uint32_t)(now - rampLastMs) >= 30U) {
      rampLastMs = now;
      bool done = (uint32_t)(now - rampStartMs) >= 300U;
      applyOrientationAndBrightness(isDimmed);
      if (done) rampStartMs = 0;
    }

    // ---- Mode OFF: tidak ada overlay volume, tidak ada bangun otomatis ----
    if (g_sysCfg.screenMode == SCR_OFF) {
      lastVolSeq = g_shared.volEventSeq.load();
      volOverlayUntilMs = 0;
      if (offTempUntilMs != 0) {
        if ((int32_t)(offTempUntilMs - now) > 0) return;   // masih dalam WAKE sementara
        offTempUntilMs = 0;
      }
      if (!isOff || !isSleeping) powerOffPanel();
      return;
    }
    if (isOff) {                      // keluar dari mode OFF (mode diganti lewat SCR)
      wakeFromSleep();
    }

    // Cek perubahan volume / mute dari HP (UAC2 Volume / Mute)
    uint32_t vSeq = g_shared.volEventSeq.load();
    if (vSeq != lastVolSeq) {
      lastVolSeq = vSeq;
      volOverlayUntilMs = now + VOL_OVERLAY_MS;
      lastFrameHash = 0;

      if (isSleeping) {
        rampStartMs = millis();
        if (rampStartMs == 0) rampStartMs = 1;
        rampLastMs = rampStartMs;
        cmd(SSD1306_DISPLAYON);
        isSleeping = false;
        tempWakeForVol = true;
        applyOrientationAndBrightness(false);
      } else if (isDimmed) {
        applyOrientationAndBrightness(false);
      }
    }

    bool volOverlayActive = (volOverlayUntilMs != 0 && (int32_t)(volOverlayUntilMs - now) > 0);
    if (!volOverlayActive && volOverlayUntilMs != 0) {
      volOverlayUntilMs = 0;
      lastFrameHash = 0;
      if (tempWakeForVol && g_sysCfg.screenMode == SCR_SLEEP) {
        tempWakeForVol = false;
        isSleeping = true;
        cmd(SSD1306_DISPLAYOFF);
        return;
      }
      tempWakeForVol = false;
    }

    if (volOverlayActive) return;

    uint32_t idle = now - lastActivityMs;
    const uint32_t dimMs   = (uint32_t)g_sysCfg.oled.dimSec * 1000UL;     // v0.7.0: dapat diatur (default 10 dtk / 15 dtk)
    const uint32_t sleepMs = (uint32_t)g_sysCfg.oled.sleepSec * 1000UL;

    if (g_sysCfg.screenMode == SCR_NORMAL) {
      if (isSleeping || isDimmed) wakeFromSleep();
    } else if (g_sysCfg.screenMode == SCR_MEREDUP) {
      if (isSleeping) wakeFromSleep();
      if (!isDimmed && idle >= dimMs) {
        isDimmed = true;
        applyOrientationAndBrightness(true);
      }
    } else if (g_sysCfg.screenMode == SCR_SLEEP) {
      if (!isDimmed && idle >= dimMs) {
        isDimmed = true;
        applyOrientationAndBrightness(true);
      }
      if (!isSleeping && idle >= sleepMs) {
        isSleeping = true;
        cmd(SSD1306_DISPLAYOFF);
      }
    }
  }

  // Dipanggil tiap loop(): kirim 1 halaman (~3 ms), jaga panel tetap hidup, dan sambung ulang bila hilang
  void service() {
    const uint32_t now = millis();
    const uint16_t mhz = clkActualMhzNow();
    if (mhz != lastMhz) { lastMhz = mhz; i2c_set_baudrate(i2c0, I2C_OLED_HZ); }
    if (!g_diag.oledOk.load()) {
      if ((uint32_t)(now - retryMs) >= 3000U) {
        retryMs = now;
        i2cUnstick();
        if (initPanel()) { applyOrientationAndBrightness(isDimmed); lastFrameHash = 0; }
      }
      return;
    }
    if (txPage >= 0) { sendPage(); return; }
    if ((uint32_t)(now - keepMs) >= 2000U) {   // pulihkan panel yang mati sendiri / perintah yang hilang
      keepMs = now;
      if (!isSleeping && !isOff && !renderFrozen()) {
        cmd(SSD1306_CHARGEPUMP); cmd(0x14);
        cmd(SSD1306_MEMORYMODE); cmd(0x00);
        cmd(SSD1306_DISPLAYON);
        lastFrameHash = 0;
      }
    }
  }

  // v0.7.0: dipanggil setelah konfigurasi OLED berubah (perintah OLED ...): halaman mulai dari layout terpilih.
  void oledCfgChanged() {
    curPage = g_sysCfg.oled.layout;
    pageSwitchMs = millis();
    lastFrameHash = 0;
    peakHoldL = peakHoldR = 0;
    wakeFromSleep();
  }
  uint8_t activeLayout() const { return curPage; }
  // Interval render untuk loop() Core 0 (ECO/NORMAL/FAST; FAST dibatasi pada >=96 kHz)
  uint32_t refreshIntervalMs(uint32_t sampleRate) const { return oledRefreshMs(g_sysCfg.oled.refresh, sampleRate); }

  // v0.7.1-dev: DIAG OLED FREEZE. Selama beku tidak ada render/flush, keepalive, atau perintah daya panel dari
  // firmware ini (penghitung g_diag.i2cTx membuktikannya). Berakhir otomatis; setelah itu frame digambar ulang.
  void freezeStart(uint32_t sec) { frz.start(millis(), sec); renderFrozen(); }
  void freezeStop()              { frz.stop(); renderFrozen(); }
  uint32_t freezeRemainS()       { return frz.remainingS(millis()); }
  bool renderFrozen() {
    const bool f = frz.active(millis());
    if (f != g_diag.oledFrozen.load()) {
      g_diag.oledFrozen.store(f);
      if (!f) lastFrameHash = 0;          // keluar dari beku: paksa gambar ulang
    }
    return f;
  }

  void render() {
    if (renderFrozen()) return;
    if (!oledReady || isSleeping || txPage >= 0 || !g_diag.oledOk.load()) return;
    dbgCrumb(61);
    advancePage();
    oled.clearDisplay();
    oled.setTextSize(1);
    oled.setTextColor(SSD1306_WHITE);
    drawMainScreen();

    // Dirty-screen check: jangan kirim paket I2C kalau tampilan OLED tidak berubah
    dbgCrumb(62);
    uint32_t h = computeFrameHash();
    if (h != lastFrameHash) {
      lastFrameHash = h;
      dbgCrumb(63);
      flushDisplay();
      dbgCrumb(64);
    }
  }

private:
  // Pulihkan bus I2C yang mungkin macet (SDA tertahan rendah): sampai 9 pulsa SCL + kondisi STOP,
  // lalu aktifkan Wire lagi. Pada bus sehat tidak berefek (hanya satu STOP kosong).
  void i2cUnstick() {
    dbgCrumb(110);
    Wire.end();
    gpio_init(PIN_OLED_SCL);
    gpio_init(PIN_OLED_SDA);
    gpio_set_dir(PIN_OLED_SDA, GPIO_IN);
    gpio_pull_up(PIN_OLED_SDA);
    gpio_pull_up(PIN_OLED_SCL);
    gpio_put(PIN_OLED_SCL, 0);
    gpio_put(PIN_OLED_SDA, 0);
    // open-drain tiruan: OUT = tarik rendah, IN = lepas (pull-up)
    auto line = [](uint pin, bool high) { gpio_set_dir(pin, high ? GPIO_IN : GPIO_OUT); busy_wait_us_32(5); };
    for (int i = 0; i < 9 && !gpio_get(PIN_OLED_SDA); i++) { line(PIN_OLED_SCL, false); line(PIN_OLED_SCL, true); }
    line(PIN_OLED_SDA, false); line(PIN_OLED_SCL, true); line(PIN_OLED_SDA, true);
    Wire.setSDA(PIN_OLED_SDA);
    Wire.setSCL(PIN_OLED_SCL);
    Wire.begin();
    Wire.setClock(I2C_OLED_HZ);
    dbgCrumb(111);
  }

  // Penulisan I2C ber-timeout. Gagal -> pulihkan bus; 3x beruntun -> panel dianggap hilang lalu di-init ulang.
  uint8_t  i2cFails = 0;
  int8_t   txPage   = -1;                 // halaman yang sedang dikirim (-1 = tidak ada)
  uint8_t  txBuf[OLED_WIDTH * OLED_HEIGHT / 8];
  uint32_t retryMs = 0, keepMs = 0;
  uint16_t lastMhz = CLK_BOOT_MHZ;

  bool i2cWrite(const uint8_t* d, size_t n) {
    g_diag.i2cTx.fetch_add(1U);
    dbgCrumb(120);
    int r = i2c_write_timeout_us(i2c0, OLED_I2C_ADDR, d, n, false, 10000);
    dbgCrumb(121);
    if (r == (int)n) { i2cFails = 0; return true; }
    g_diag.i2cErr.fetch_add(1U);
    i2cUnstick();
    if (++i2cFails >= 3) { i2cFails = 0; g_diag.oledOk.store(false); txPage = -1; g_diag.oledTxBusy.store(false); retryMs = millis(); }
    return false;
  }

  bool initPanel() {
    const uint8_t nop[2] = {0x00, 0xE3};
    if (i2c_write_timeout_us(i2c0, OLED_I2C_ADDR, nop, 2, false, 10000) != 2) return false;
    oledReady = oled.begin(SSD1306_SWITCHCAPVCC, OLED_I2C_ADDR);
    i2c_set_baudrate(i2c0, I2C_OLED_HZ);
    if (!oledReady) return false;
    g_diag.oledOk.store(true);
    g_diag.oledInit.fetch_add(1U);
    cmd(0xD9); cmd(0x22); cmd(0xDB); cmd(0x20);   // arus pre-charge & VCOMH rendah
    if (isSleeping) cmd(SSD1306_DISPLAYOFF);
    return true;
  }

  void cmd(uint8_t c) {
    if (!g_diag.oledOk.load()) return;
    uint8_t b[2] = {0x00, c};
    i2cWrite(b, 2);
  }

  void flushDisplay() {
    const uint8_t* buf = oled.getBuffer();
    if (!buf || !g_diag.oledOk.load()) return;
    static const uint8_t addr[] = {0x00, 0x22, 0x00, 0xFF, 0x21, 0x00, (uint8_t)(OLED_WIDTH - 1)};
    if (!i2cWrite(addr, sizeof(addr))) { lastFrameHash = 0; return; }
    memcpy(txBuf, buf, sizeof(txBuf));
    txPage = 0;
    g_diag.oledFlush.fetch_add(1U);
    g_diag.oledTxBusy.store(true);
  }

  void sendPage() {
    uint8_t pkt[1 + OLED_WIDTH];
    pkt[0] = 0x40;
    memcpy(pkt + 1, txBuf + txPage * OLED_WIDTH, OLED_WIDTH);
    if (!i2cWrite(pkt, sizeof(pkt))) { txPage = -1; g_diag.oledTxBusy.store(false); lastFrameHash = 0; return; }
    if (++txPage >= OLED_HEIGHT / 8) { txPage = -1; g_diag.oledTxBusy.store(false); }
  }

  void flushAll() {
    flushDisplay();
    while (txPage >= 0) { sendPage(); uac2DrainRxTask(); }
  }

  void showPanel() {
    i2cUnstick();
    isOff = false;
    rampStartMs = millis();
    if (rampStartMs == 0) rampStartMs = 1;
    rampLastMs = rampStartMs;
    dbgCrumb(101);
    cmd(SSD1306_DISPLAYON);
  }

  uint32_t computeFrameHash() {
    const uint8_t* buf = oled.getBuffer();
    if (!buf) return 1;
    uint32_t h = 2166136261UL;
    for (size_t i = 0; i < (OLED_WIDTH * OLED_HEIGHT / 8); i++) {
      h ^= buf[i];
      h *= 16777619UL;
    }
    return (h == 0) ? 1UL : h;
  }

  // ==========================================================================
  // v0.7.0: layout OLED. Semua layout hanya MEMBACA data yang sudah ada (tanpa DSP tambahan di Pico).
  // ==========================================================================
  void advancePage() {
    const OledCfg& c = g_sysCfg.oled;
    if (curPage >= OLED_L_COUNT) curPage = OLED_L_CLASSIC;
    if (c.cycleSec == 0) {                              // layout tetap
      if (curPage != c.layout) { curPage = c.layout; lastFrameHash = 0; }
      return;
    }
    const uint32_t now = millis();
    if ((uint32_t)(now - pageSwitchMs) >= (uint32_t)c.cycleSec * 1000UL) {
      pageSwitchMs = now;
      curPage = oledNextPage(c.pageMask, curPage);
      lastFrameHash = 0;
    }
  }

  void fillCtx(OledCtx& x) {
    memset(&x, 0, sizeof x);
    const uint8_t pIdx = (g_sysCfg.activePresetIdx < 5) ? g_sysCfg.activePresetIdx : 0;
    strncpy(x.preset, g_presets[pIdx].name, sizeof(x.preset) - 1);
    x.test      = g_shared.pcmTestTone.load();
    x.sr        = x.test ? 48000U : g_shared.sampleRateHz.load();
    x.bits      = x.test ? 24U : g_diag.srcBits.load();
    x.usbKBs    = g_diag.usbKBs.load();
    x.pcmKbps   = x.sr * x.bits * 2U / 1000U;
    x.active    = g_shared.streamActive.load();
    x.muted     = g_shared.hostMuted.load();
    x.pwmOut    = (g_shared.dacOutputMode.load() == DAC_OUT_PICO_PWM);
    x.bitPerfect = g_activeDap.bitPerfectBypass;
    x.eqOn      = g_activeDap.eqEnabled;
    x.limOn     = g_activeDap.limiterEnabled;
    x.cfOn      = g_activeDap.crossfeedEnabled;
    x.cpuMhz    = clkActualMhzNow();
    x.c0Permil  = g_diag.c0.load();
    x.c1Permil  = g_diag.c1.load();
    x.dspLoadPermille = g_perf.loadPermille;
    x.loadValid = g_perf.loadValid;
    x.ringPermille = g_shared.perfRingMaxPermille.load();
    x.und       = g_shared.perfUnderruns.load();
    x.late      = g_shared.perfLateFrames.load();
    x.ovf       = g_diag.ringOvf.load();
    x.protState = (uint8_t)g_perf.state;
  }

  // Peak hold dalam permil: tahan ~18 siklus render lalu turun ~19 permil/siklus (setara 2 px pada bar 106 px di tampilan lama).
  static void stepPeak(uint32_t vu, int& hold, uint8_t& timer) {
    if ((int)vu >= hold) { hold = (int)vu; timer = 18; }
    else if (timer > 0) timer--;
    else { hold -= 19; if (hold < 0) hold = 0; }
  }

  void vuLevels(uint32_t& l, uint32_t& r) {
    const uint32_t sens = g_sysCfg.vuSensitivityPct;
    l = (g_shared.vuLeftMilli.load() * sens) / 100U;
    r = (g_shared.vuRightMilli.load() * sens) / 100U;
    if (l > 1000U) l = 1000U;
    if (r > 1000U) r = 1000U;
    stepPeak(l, peakHoldL, peakTimerL);
    stepPeak(r, peakHoldR, peakTimerR);
  }

  // Bar horizontal berbingkai; milli 0..1000; hold = peak hold (permil) atau -1 untuk tanpa penanda.
  void drawBar(int x, int y, int w, int h, uint32_t milli, int hold) {
    oled.drawRect(x, y, w, h, SSD1306_WHITE);
    const int inner = w - 4;
    const int fw = (int)((milli * (uint32_t)inner) / 1000U);
    if (fw > 0) oled.fillRect(x + 2, y + 2, fw, h - 4, SSD1306_WHITE);
    if (hold > 19) {
      int px = (int)(((uint32_t)hold * (uint32_t)inner) / 1000U);
      if (px > inner) px = inner;
      oled.drawFastVLine(x + 1 + px, y + 1, h - 2, SSD1306_WHITE);
    }
  }

  void printItem(int x, int y, uint8_t item, const OledCtx& cx) {
    char b[40];
    oledItemText(item, cx, b, sizeof b);
    oled.setCursor(x, y);
    oled.print(b);
  }

  void drawMainScreen() {
    OledCtx cx;
    fillCtx(cx);
    switch (curPage) {
      case OLED_L_VUPEAK:   drawVuPeak(cx);   break;
      case OLED_L_ANALYZER: drawAnalyzer(cx); break;
      case OLED_L_INFO:     drawInfo(cx);     break;
      case OLED_L_SYSTEM:   drawSystem(cx);   break;
      case OLED_L_COMPACT:  drawCompact(cx);  break;
      case OLED_L_CUSTOM:   drawCustom(cx);   break;
      default:              drawClassic(cx);  break;
    }
  }

  // ---- CLASSIC: identik dengan v0.6.0 bila semua elemen aktif (infoMask default) ----
  void drawClassic(const OledCtx& cx) {
    const uint8_t im = g_sysCfg.oled.infoMask;
    printItem(0, 0, OLED_I_OUTPUT, cx);
    if (im & OLED_INFO_PRESET) {
      oled.setCursor(62, 0);
      oled.print("[");
      oled.print(cx.preset);
      oled.print("]");
    }
    if (im & OLED_INFO_FORMAT) printItem(0, 9, OLED_I_FORMAT, cx);
    if (im & OLED_INFO_BADGE) {
      if (cx.bitPerfect && !cx.test) { oled.setCursor(108, 9); oled.print("BYP"); }
      else if (g_perf.isActive() && !cx.test) { oled.setCursor(108, 9); oled.print("PRT"); }
    }
    if ((im & OLED_INFO_USB) && cx.active && !cx.test) printItem(0, 18, OLED_I_RATE, cx);

    if (g_sysCfg.vuMeterEnabled) {
      uint32_t vl, vr; vuLevels(vl, vr);
      const bool pk = (im & OLED_INFO_PEAK) != 0;
      oled.setCursor(0, 26); oled.print("L");
      drawBar(10, 26, 110, 7, vl, pk ? peakHoldL : -1);
      oled.setCursor(0, 36); oled.print("R");
      drawBar(10, 36, 110, 7, vr, pk ? peakHoldR : -1);
    } else {
      oled.drawFastHLine(0, 34, 128, SSD1306_WHITE);
      oled.setCursor(18, 38);
      oled.print(cx.bitPerfect ? "BIT-PERFECT MODE" : "DSP ENGINE READY");
    }

    if (im & OLED_INFO_DSPBAR) {
      oled.drawFastHLine(0, 50, 128, SSD1306_WHITE);
      oled.setCursor(0, 54);
      if (cx.bitPerfect) {
        oled.print("DIRECT BIT-PERFECT");
      } else if (g_perf.state == PERF_STATE_ACTIVE) {
        char pb[24];
        uint32_t ld = g_perf.loadValid && g_perf.loadFromProbe ? g_perf.loadPermille / 10U : 0U;
        if (ld > 999U) ld = 999U;
        if (ld) snprintf(pb, sizeof(pb), "PROT:BYPASS est%lu%%", (unsigned long)ld);
        else    snprintf(pb, sizeof(pb), "PROT:DSP BYPASS");
        oled.print(pb);
      } else if (g_perf.state == PERF_STATE_WARN) {
        char pw[24];
        uint32_t ld = g_perf.loadPermille / 10U;
        if (ld > 999U) ld = 999U;
        snprintf(pw, sizeof(pw), "PERF WARN DSP %lu%%", (unsigned long)ld);
        oled.print(pw);
      } else {
        char dspBar[24];
        snprintf(dspBar, sizeof(dspBar), "10EQ:%s LM:%s CF:%s",
                 cx.eqOn ? "ON" : "OF", cx.limOn ? "ON" : "OF", cx.cfOn ? "ON" : "OF");
        oled.print(dspBar);
      }
    }
  }

  // ---- VU + PEAK: bar tebal, peak hold, skala dB (bar LINEAR; tanda dB mengikuti sensitivitas VU) ----
  void drawVuPeak(const OledCtx& cx) {
    uint32_t vl, vr; vuLevels(vl, vr);
    const bool pk = (g_sysCfg.oled.infoMask & OLED_INFO_PEAK) != 0;
    oled.setCursor(0, 0); oled.print("VU PEAK");
    char sb[20];
    snprintf(sb, sizeof sb, "%lu.%luk", (unsigned long)(cx.sr / 1000U), (unsigned long)((cx.sr % 1000U) / 100U));
    oled.setCursor(128 - 6 * (int)strlen(sb), 0); oled.print(sb);
    oled.setCursor(0, 15); oled.print("L");
    drawBar(10, 12, 116, 14, vl, pk ? peakHoldL : -1);
    oled.setCursor(0, 33); oled.print("R");
    drawBar(10, 30, 116, 14, vr, pk ? peakHoldR : -1);
    static const uint16_t kPos[5] = {100, 251, 501, 708, 1000};   // 20/12/6/3/0 dB di bawah skala penuh (amplitudo linear)
    static const char* const kLbl[5] = {"20", "12", "6", "3", "0"};
    oled.setCursor(0, 52); oled.print("-dB");
    for (int i = 0; i < 5; i++) {
      const uint32_t pos = ((uint32_t)kPos[i] * g_sysCfg.vuSensitivityPct) / 100U;
      if (pos > 1000U) continue;
      const int tx = 12 + (int)((pos * 112U) / 1000U);
      oled.drawFastVLine(tx, 46, 4, SSD1306_WHITE);
      int lx = tx - 3 * (int)strlen(kLbl[i]);
      if (lx < 20) lx = 20;
      if (lx > 122) lx = 122;
      oled.setCursor(lx, 52); oled.print(kLbl[i]);
    }
  }

  // ---- ANALYZER 3-PITA: energi bass/mid/treble dari Audio Analyzer ringan (bukan FFT 32-bar) ----
  AnaResult anaCache{};
  void drawAnalyzer(const OledCtx&) {
    oled.setCursor(0, 0); oled.print("3-BAND");
    if (!g_anaCtl.effective()) {
      oled.setCursor(0, 20); oled.print(g_anaCtl.autoOff ? "ANALYZER AUTO-OFF" : "ANALYZER OFF");
      oled.setCursor(0, 32); oled.print(g_anaCtl.autoOff ? "(beban DSP tinggi)" : "aktifkan lewat web");
      oled.setCursor(0, 42); oled.print("atau perintah ANA ON");
      return;
    }
    AnaRaw raw;
    if (anaRead(g_anaShared, &raw, nullptr)) {
      AnaResult r = anaDerive(raw);
      if (r.valid) anaCache = r;
    }
    if (!anaCache.valid) { oled.setCursor(0, 28); oled.print("MENUNGGU DATA..."); return; }
    char hb[24];
    const int corr = ((int)anaCache.corr127 * 100) / 127;
    snprintf(hb, sizeof hb, "COR%+d", corr);
    oled.setCursor(44, 0); oled.print(hb);
    if (anaCache.clip) { oled.setCursor(96, 0); oled.print("CLIP"); }
    const uint8_t v[3] = {anaCache.bass, anaCache.mid, anaCache.treble};
    static const char* const lbl[3] = {"BASS", "MID", "TREB"};
    const uint32_t sens = g_sysCfg.oled.anaSens10;        // 5..40 (x10 %)
    for (int i = 0; i < 3; i++) {
      uint32_t h = ((uint32_t)v[i] * 38U * sens) / (255U * 10U);
      if (h > 38U) h = 38U;
      const int x = 8 + i * 38;
      oled.drawRect(x, 11, 28, 40, SSD1306_WHITE);
      if (h) oled.fillRect(x + 1, 50 - (int)h, 26, (int)h, SSD1306_WHITE);
      oled.setCursor(x + 14 - 3 * (int)strlen(lbl[i]), 55);
      oled.print(lbl[i]);
    }
  }

  // ---- INFO AUDIO ----
  void drawInfo(const OledCtx& cx) {
    printItem(0, 0, OLED_I_OUTPUT, cx);
    if (g_sysCfg.oled.infoMask & OLED_INFO_PRESET) { oled.setCursor(62, 0); oled.print("["); oled.print(cx.preset); oled.print("]"); }
    char big[20];
    snprintf(big, sizeof big, "%lu.%lukHz", (unsigned long)(cx.sr / 1000U), (unsigned long)((cx.sr % 1000U) / 100U));
    oled.setTextSize(2); oled.setCursor(0, 12); oled.print(big); oled.setTextSize(1);
    char l2[32];
    snprintf(l2, sizeof l2, "%lu-BIT STEREO PCM", (unsigned long)cx.bits);
    oled.setCursor(0, 32); oled.print(l2);
    printItem(0, 42, OLED_I_RATE, cx);
    oled.setCursor(0, 54);
    oled.print(cx.pwmOut ? "OUT PWM" : "OUT PCM I2S");
    if (cx.bitPerfect) { oled.setCursor(96, 54); oled.print("BYP"); }
    else if (g_perf.isActive()) { oled.setCursor(96, 54); oled.print("PRT"); }
  }

  // ---- MONITORING SISTEM ----
  uint32_t tempMs = 0; int tempC = 0;
  void drawSystem(const OledCtx& cx) {
    const uint32_t now = millis();
    if (tempMs == 0 || (uint32_t)(now - tempMs) >= 2000U) { tempMs = now ? now : 1; tempC = (int)analogReadTemp(); }
    char h[40];
    snprintf(h, sizeof h, "SYS %luMHz %dC", (unsigned long)cx.cpuMhz, tempC);
    oled.setCursor(0, 0); oled.print(h);
    const uint32_t cl[2] = {cx.c0Permil > 1000U ? 1000U : cx.c0Permil, cx.c1Permil > 1000U ? 1000U : cx.c1Permil};
    for (int i = 0; i < 2; i++) {
      const int y = 10 + i * 10;
      char t[12]; snprintf(t, sizeof t, "C%d", i);
      oled.setCursor(0, y); oled.print(t);
      drawBar(14, y - 1, 86, 9, cl[i], -1);
      snprintf(t, sizeof t, "%lu%%", (unsigned long)oledPct(cl[i]));
      oled.setCursor(104, y); oled.print(t);
    }
    printItem(0, 32, OLED_I_DSPLOAD, cx);
    printItem(0, 42, OLED_I_PROT, cx);
    printItem(0, 52, OLED_I_ERRORS, cx);
  }

  // ---- COMPACT ----
  void drawCompact(const OledCtx& cx) {
    printItem(0, 0, OLED_I_OUTPUT, cx);
    if (g_sysCfg.oled.infoMask & OLED_INFO_PRESET) { oled.setCursor(62, 0); oled.print(cx.preset); }
    printItem(0, 10, OLED_I_FORMAT, cx);
    if (g_sysCfg.vuMeterEnabled) {
      uint32_t vl, vr; vuLevels(vl, vr);
      const bool pk = (g_sysCfg.oled.infoMask & OLED_INFO_PEAK) != 0;
      drawBar(0, 24, 128, 8, vl, pk ? peakHoldL : -1);
      drawBar(0, 34, 128, 8, vr, pk ? peakHoldR : -1);
    }
    printItem(0, 52, OLED_I_DSPFLAGS, cx);
  }

  // ---- CUSTOM: 4 baris pilihan pengguna (+ VU bila VU aktif) ----
  void drawCustom(const OledCtx& cx) {
    const bool vuOn = g_sysCfg.vuMeterEnabled;
    const int step = vuOn ? 10 : 15;
    for (int i = 0; i < 4; i++) {
      if (g_sysCfg.oled.custom[i] != OLED_I_NONE) printItem(0, i * step, g_sysCfg.oled.custom[i], cx);
    }
    if (vuOn) {
      uint32_t vl, vr; vuLevels(vl, vr);
      const bool pk = (g_sysCfg.oled.infoMask & OLED_INFO_PEAK) != 0;
      drawBar(0, 42, 128, 9, vl, pk ? peakHoldL : -1);
      drawBar(0, 53, 128, 9, vr, pk ? peakHoldR : -1);
    }
  }
};
