# Cloud AI Assistant (Fase 7) — instalasi, keamanan, protokol
Status: kode + tes dengan upstream TIRUAN. **BELUM diuji dengan API nyata, browser nyata, atau hardware.**

## Pasang backend
Butuh Node >= 18 (tanpa dependensi npm). Di server Anda (bukan di HP, bukan di firmware):
```
cd backend
cp .env.example .env     # isi ANTHROPIC_API_KEY, ALLOWED_ORIGIN (origin PWA), dan ACCESS_TOKEN, lalu:
set -a; . ./.env; set +a; node server.js
```
`ACCESS_TOKEN` **wajib**: tanpa itu server menolak start (kode keluar 1). Buat token acak panjang:
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
Letakkan di belakang HTTPS (reverse proxy: Caddy/nginx/Cloudflare Tunnel). PWA mewajibkan `https://` (http hanya untuk `localhost`).
**Di belakang reverse proxy** set `TRUST_PROXY=1` (jumlah proxy tepercaya). Tanpa itu, semua klien terlihat berasal dari alamat proxy dan berbagi satu batas laju. Aktifkan hanya bila proxy benar-benar menambahkan `X-Forwarded-For`; bila server terbuka langsung ke internet, biarkan mati (header dari klien akan diabaikan, jadi tidak bisa dipalsukan).
`GET /health` terbuka tanpa token dan HANYA membalas `{ok:true, service, v}`. Field `keyConfigured` (true/false; kunci tidak pernah ditampilkan) hanya ikut bila permintaan membawa `Authorization: Bearer <ACCESS_TOKEN>` yang valid, supaya orang tak berwenang tidak bisa mengetahui apakah kunci server sudah terpasang. Tanpa kunci: `/v1/recommend` -> 503; dengan token valid PWA menampilkan ERROR "kunci API belum dipasang" (bukan "terhubung").
Di PWA: tab AI -> AI ASSISTANT -> isi alamat backend dan **token akses** -> PERIKSA KONEKSI. URL disimpan di browser; token hanya disimpan di `sessionStorage` (hilang saat tab ditutup, tidak pernah di `localStorage`) dan dikirim hanya sebagai header `Authorization: Bearer <token>` (bukan di URL/body) ke `/v1/recommend`, `/v1/chat`, `/v1/models`, serta ke `/health` bila kolom token sudah terisi (agar `keyConfigured` dilaporkan). Bila token kosong/salah, `/health` tetap membalas 200 tanpa `keyConfigured`; PWA lalu menampilkan "TERHUBUNG" dengan catatan kunci server belum diverifikasi, dan token yang salah baru ketahuan saat kirim (HTTP 401 -> pesan token, bukan "terhubung" palsu).

## Yang dikirim ke backend (POST /v1/recommend, <= 8192 BYTE)
`{v:1, instruction (<=300 huruf), context:{sr, bitPerfect, eq[10], ana|null, pref|null, maxAbs, maxBoost}}`.
`ana` = ringkasan analyzer (rms/puncak dB, persen bass/mid/treble, korelasi, clip). Tidak ada audio mentah, nama profil/IEM, catatan, atau kunci. Field lain ditolak (400). Batas badan 8192 **byte** (bukan karakter; emoji/aksen memakai 2-4 byte). Badan lebih besar -> **413** `terlalu_besar` dengan `Connection: close`: balasan dikirim dulu, sisa badan dibuang tanpa disimpan, lalu soket ditutup (bukan koneksi diputus tanpa balasan). Berlaku juga untuk badan chunked tanpa `Content-Length`. Badan dikumpulkan sebagai byte dan di-decode UTF-8 sekali di akhir, sehingga karakter multibyte yang terpotong di batas paket tidak rusak.

## Yang dikembalikan
`{ok:true, v:1, intent: eq_proposal|explain_only|restore_hint, gains: [10 int, 0,1 dB]|null, explanation (<=400)}`. Hanya itu. Output model divalidasi ketat di backend DAN di PWA
(kunci tak dikenal, intent asing, gains di luar kebijakan, boost berlebih, HTML/karakter kontrol -> ditolak). Cloud AI tidak pernah mengirim kode/perintah firmware.
PWA hanya mengisi PRATINJAU; EQ berubah setelah APPLY EQ (EQ_BATCH, divalidasi lagi oleh firmware; Bit-Perfect menolak). Instruksi pengguna dibungkus sebagai DATA di prompt (mitigasi prompt injection; bukan jaminan mutlak, karena itu keluaran tetap divalidasi).

## Keamanan
Kunci API hanya di environment server; tidak ada di firmware, PWA, repo, respons, atau log (diuji). CORS hanya untuk `ALLOWED_ORIGIN`; origin lain 403. **Header `Origin` hanya dikirim browser dan mudah dipalsukan klien lain (curl, skrip), jadi pemeriksaan Origin saja tidak melindungi biaya API Anda.** Karena itu `POST /v1/recommend` mewajibkan `Authorization: Bearer <ACCESS_TOKEN>`: tanpa token atau token salah = **401** dan permintaan tidak pernah diteruskan ke Anthropic. Perbandingan token constant-time (hash SHA-256 lalu `timingSafeEqual`). Server tanpa `ACCESS_TOKEN` gagal-tertutup (tidak start; bila dibuat lewat kode, membalas 503).
Urutan pemeriksaan: Origin (403) -> batas laju per IP (429) -> token (401) -> kunci API terpasang (503) -> validasi badan. Batas laju dihitung sebelum token sehingga tebak-token pun dibatasi.
Batas laju: default 20/menit per IP (`RATE_LIMIT_PER_MIN`), jendela geser 60 dtk, di memori. IP klien = alamat soket; dengan `TRUST_PROXY=N` = entri ke-N dari **kanan** `X-Forwarded-For` (entri kiri ditulis klien sehingga bisa palsu; entri bukan alamat IP diabaikan). Memori terbatas: Map dibersihkan tiap `RATE_SWEEP_MS` (30 dtk) dari IP tanpa hit dalam 60 dtk, dibatasi `MAX_TRACKED_IPS` (10000, yang paling lama tak aktif dibuang), dan larik per-IP dipangkas.
Timeout upstream 20 dtk, PWA 25 dtk. Tidak ada retry otomatis. Batasan: pembatas laju per proses (bukan terdistribusi); satu token bersama untuk semua pengguna PWA (bukan akun per pengguna) — ganti token bila bocor; token yang diketik di PWA tersimpan di memori sesi browser sehingga rentan bila halaman terkena XSS.

## Chat AI: `POST /v1/chat` dan `GET /v1/models` (Fase 5A)
Dipakai kartu CHAT AI (`ai_chat.js`, mesin kontrol `ai_ctrl.js`). Backend hanya **perantara stateless**: web mengirim riwayat, backend meneruskan ke provider dan mengembalikan **teks mentah**. Backend tidak menafsirkan atau menjalankan apa pun dari teks itu (blok `[[KD ...]]` diparse dan divalidasi di PWA oleh `ai_ctrl.js`; firmware tetap memvalidasi lagi). Modul: `backend/chat.js`; perilaku `/v1/recommend` tidak berubah.
- **Auth**: `Authorization: Bearer <ACCESS_TOKEN>` yang sama. Urutan: token (401, gagal dihitung di pembatas terpisah `CHAT_AUTH_FAIL_PER_MIN`) -> batas laju per token (`CHAT_RATE_PER_MIN_TOKEN`) dan per IP (`CHAT_RATE_PER_MIN_IP`) -> validasi.
- **`POST /v1/chat`**: `{v:1, messages:[{role:user|assistant, content}], system?, model?, provider?, apiKey?, baseUrl?, maxTokens?}`; riwayat harus diawali dan diakhiri `user`. Balasan: `{ok, v:1, text, model, provider, usage:{in,out}}`. Batas: `CHAT_MAX_BODY` (98304 byte; lebih -> 413 dengan pola yang sama seperti di atas), `CHAT_MAX_MESSAGES`, `CHAT_MAX_MSG_CHARS`, `CHAT_MAX_TOTAL_CHARS`, `CHAT_MAX_SYSTEM_CHARS`, `CHAT_MAX_TOKENS`, `CHAT_TIMEOUT_MS`. Model harus ada di `AI_ALLOWED_MODELS` (akhiran `*` = awalan).
- **`GET /v1/models`**: daftar model dari provider disaring whitelist; bila provider tak punya `/models`, balik ke whitelist (`sumber: whitelist`). BYOK lewat header `X-AI-Key`, `X-AI-Base-URL`, `X-AI-Provider` (bukan query, karena query masuk log proxy).
- **Provider**: `AI_PROVIDER=openai` (format `/chat/completions`, default; BangunWeb `router.bangunweb.com`) atau `anthropic` (`/messages`; otomatis untuk host `api.anthropic.com`). Kunci server: `AI_API_KEY`.
- **BYOK**: web boleh mengirim `apiKey` sendiri (bidang badan untuk chat, header untuk models) bila `AI_ALLOW_BYOK=1`. Kunci hanya dipakai sebagai header ke provider; tidak masuk log, galat, atau respons, dan bila muncul di teks balasan provider disamarkan menjadi `[disembunyikan]`. Kunci server tidak pernah dikirim ke alamat kustom (alamat kustom wajib BYOK).
- **Anti-SSRF**: alamat provider (`baseUrl`) harus https dengan host persis di `AI_ALLOWED_HOSTS`; tanpa kredensial/query/fragmen; tanpa redirect. IP/localhost/http hanya bila `AI_ALLOW_LOCAL=1` DAN host itu tercantum eksplisit (mis. Ollama `localhost:11434`).
- **Di PWA**: kunci BYOK hanya di `sessionStorage` tab (hilang saat tab ditutup; tidak pernah di `localStorage`, riwayat, log, ekspor, atau cache SW). Service worker tidak menyentuh `/v1/*`. Mode "langsung dari browser" (tanpa backend) bersifat eksperimen dan sering diblokir CORS oleh provider.
- Semua variabel lingkungan Chat AI: `backend/.env.example`. **Belum diuji dengan API provider nyata** (hanya upstream tiruan).

## Pemantau darurat (`kd_monitor.js`) dan backend
Pemantau berjalan sepenuhnya di PWA dan membaca data diagnostik firmware. Info/peringatan tidak memanggil backend. Hanya kejadian KRITIS yang berlanjut yang dikirim ke backend, lewat **Chat AI** (`/v1/chat`, token dan pembatas laju yang sama) sebagai giliran darurat `[[KD-EVENT {...}]]` berisi angka/enum hasil sanitasi (bukan teks bebas) plus laporan keadaan. Jeda >= 5 menit antar-panggilan dan maks 3 per jam; bila Chat AI belum siap atau backend gagal, tidak ada panggilan dan kejadian tetap tampil lokal. Setiap perubahan yang diusulkan AI pada giliran ini WAJIB persetujuan pengguna (dipaksa di `ai_ctrl.js`). Backend tidak tahu bedanya dengan chat biasa.

## Offline / gagal
Internet atau backend mati: status OFFLINE/ERROR, tidak ada rekomendasi baru, tidak ada request; musik, DSP, EQ manual, dan profil tersimpan tetap berfungsi. Tombol CEK CLIPPING / KONDISI DSP membaca telemetri lokal (ditandai "LOKAL (bukan AI)").
