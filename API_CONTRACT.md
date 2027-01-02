# Kontrak API Backend — JejakModal (Live Vercel)

Dokumen acuan integrasi untuk **Frontend (Fawwaz)** dan **AI (Amir)**.

## Informasi Umum
- **Base URL (Production):** `https://jejakmodal-backend-wq7h-alpha.vercel.app` *(semua endpoint juga tersedia dengan awalan `/api/`, misal `/api/health`)*
- **Project Firebase:** `jejakmodal-mvp` (Auth & Firestore online, paket Spark)
- **Format Data:** `application/json` (`Content-Type: application/json`)
- **CORS:** Aktif untuk semua origin (siap dipakai web maupun mobile)
- **Autentikasi:** Wajib login lewat **Firebase Authentication**, lalu kirim ID Token di header pada setiap request (kecuali `/health`):
  ```http
  Authorization: Bearer FIREBASE_ID_TOKEN
  ```
- **Format & Kode Error Standar:**
  ```json
  {
    "error": {
      "status": "KODE_ERROR",
      "message": "Penjelasan error"
    }
  }
  ```
  - `401` (`UNAUTHENTICATED`) — header token tidak ada, tidak valid, atau kedaluwarsa
  - `400` (`INVALID_ARGUMENT`) — input tidak lolos validasi Zod atau JSON body rusak
  - `404` (`NOT_FOUND`) — `transactionId` tidak ditemukan atau endpoint salah
  - `500` (`INTERNAL`) — kesalahan internal server

### Cek Status Server (Tanpa Login)
- **`GET /health`** (atau **`GET /`**)
  ```json
  {
    "status": "ok",
    "service": "JejakModal Backend API",
    "timestamp": "2026-12-29T04:44:00.000Z"
  }
  ```

---

## Bagian 1 — Untuk Frontend (Fawwaz)

### A. Akses Baca Langsung ke Firestore (Read-Only)
Aturan keamanan `firestore.rules` **mengunci semua penulisan langsung dari aplikasi** (`allow write: if false`). Semua tambah, ubah, dan hapus data wajib melalui REST API Vercel di bawah. Untuk **membaca** data milik user yang sedang login, aplikasi tetap boleh membaca langsung dari Firestore SDK:
- `users/{uid}` — profil usaha
- `users/{uid}/transactions` — daftar transaksi (untuk Halaman Transaksi & filter `status == "draft"`)
- `users/{uid}/monthly_summaries/{YYYY-MM}` — rekap bulanan
- `users/{uid}/readiness_scores/latest` — Skor Kesiapan Modal terbaru

### B. Daftar 7 Endpoint REST API

#### 1. `POST /saveUserProfile` — Simpan/ubah profil & checklist dokumen legal
**Body:**
```json
{
  "ownerName": "Bu Rina",
  "businessName": "Nasi Kotak Bu Rina",
  "businessCategory": "Kuliner Rumahan",
  "startedAt": "2025-05-10",
  "hasSeparateAccount": false,
  "hasBusinessQris": false,
  "legalDocs": {
    "ktp": true,
    "kk": true,
    "skuOrNib": false,
    "npwp": false
  }
}
```
**Response `200`:** `{ message, profile, latestScore }`

#### 2. `GET /getDashboardSummary` — Data Dashboard, Laporan, & Skor *(juga mendukung `POST`)*
**Body:** Tidak perlu (kosong).
**Response `200`:**
```json
{
  "profile": { "...": "UserProfile atau null jika belum onboarding" },
  "summaries": [
    {
      "monthKey": "2026-12",
      "totalIncome": 8300000,
      "totalExpense": 4700000,
      "netProfit": 3600000,
      "digitalIncome": 2500000,
      "digitalTxRatio": 0.3012,
      "txCount": 3,
      "updatedAt": "2026-12-29T02:53:23.944Z"
    }
  ],
  "latestScore": {
    "totalScore": 69,
    "breakdown": {
      "stability": 14,
      "trend": 15,
      "digitalTrail": 10,
      "separation": 0,
      "legality": 10,
      "repayment": 20
    },
    "categoryLabel": "Perlu Perbaikan",
    "calculatedAt": "2026-12-29T02:53:23.944Z"
  },
  "pendingReviewCount": 1
}
```
*Catatan:* `summaries` berisi maksimal 12 bulan terakhir, terurut dari bulan **terlama ke terbaru** (siap langsung dipakai grafik).

#### 3. `POST /addTransactions` — Tambah transaksi (manual atau hasil AI)
**Body:**
```json
{
  "transactions": [
    {
      "date": "2026-12-20",
      "type": "income",
      "amount": 500000,
      "category": "Penjualan",
      "description": "Pesanan 20 kotak",
      "channel": "qris",
      "sourceType": "manual",
      "confidence": 1,
      "status": "confirmed"
    }
  ]
}
```
**Response `200`:** `{ message, addedCount, duplicateCount, transactions, latestScore }`
*(Jika tidak ada transaksi berstatus `confirmed` yang ditambahkan, `latestScore` bernilai `null`.)*

#### 4. `POST /confirmTransactions` — Konfirmasi transaksi `draft` setelah dicek user
**Body:**
```json
{
  "transactionIds": ["id_tx_1", "id_tx_2"]
}
```
**Response `200`:** `{ message, confirmedCount, summariesCount, latestScore }`
*(Otomatis mengubah `status` ke `"confirmed"`, mereset `needsReview` & `isDuplicate` ke `false`, lalu menghitung ulang rekap bulanan dan skor.)*

#### 5. `POST /updateTransaction` — Edit detail satu transaksi
Kirim `transactionId` + minimal 1 kolom yang diubah (`date`, `type`, `amount`, `category`, `description`, `channel`, atau `status`):
```json
{
  "transactionId": "id_tx_1",
  "amount": 750000,
  "category": "Penjualan",
  "status": "confirmed"
}
```
**Response `200`:** `{ message, transaction, summariesCount, latestScore }`

#### 6. `POST /deleteTransaction` — Hapus satu transaksi (misal duplikat WA vs QRIS)
**Body:**
```json
{
  "transactionId": "id_tx_1"
}
```
**Response `200`:** `{ message, deletedId, summariesCount, latestScore }`
*(Rekap bulan yang menjadi kosong otomatis ikut dibersihkan.)*

#### 7. `POST /simulateKur` — Simulasi cicilan KUR (basis rata-rata laba bersih 6 bulan)
**Body:**
```json
{
  "targetPlafond": 15000000,
  "tenorMonths": 24,
  "bankName": "BRI"
}
```
*Aturan input:* `targetPlafond` Rp1.000.000 – Rp100.000.000 | `tenorMonths` 3 – 60 (bilangan bulat) | `bankName` opsional (`"BRI"`, `"BNI"`, atau `"Bank Mandiri"`).

**Response `200`:**
```json
{
  "targetPlafond": 15000000,
  "tenorMonths": 24,
  "bankName": "BRI",
  "productName": "KUR Mikro",
  "annualInterestRate": 0.06,
  "monthlyInstallment": 664809,
  "averageNetProfit": 3800000,
  "installmentToProfitRatio": 0.1749,
  "isSafe": true,
  "maxSafePlafond": 25700000,
  "recommendation": "Aman diajukan lewat KUR Mikro. Estimasi cicilan Rp664.809/bulan (17% dari laba bersih, di bawah batas aman 30%)."
}
```

### C. Bobot Maksimal `ScoreBreakdown`
- `stability`: maks **20**
- `trend`: maks **15**
- `digitalTrail`: maks **15**
- `separation`: maks **15**
- `legality`: maks **15**
- `repayment`: maks **20**
- **Kategori (`categoryLabel`):** `0–49` = `"Belum Siap"` | `50–74` = `"Perlu Perbaikan"` | `75–100` = `"Siap Ajukan"`

### D. Contoh Panggilan Cepat (`fetch`)
```javascript
const idToken = await firebaseUser.getIdToken();
const res = await fetch(
  "[https://jejakmodal-backend-wq7h-alpha.vercel.app/getDashboardSummary](https://jejakmodal-backend-wq7h-alpha.vercel.app/getDashboardSummary)",
  {
    method: "GET",
    headers: { Authorization: `Bearer \${idToken}` },
  }
);
const data = await res.json();
```

---

## Bagian 2 — Untuk AI Developer (Amir)

Output ekstraksi Gemini (nota, chat WA, mutasi QRIS) dikirim lewat **`POST /addTransactions`** dengan array `transactions` (1–200 item per kirim):

| Field | Tipe | Wajib | Aturan / Nilai yang Diterima |
|---|---|---|---|
| `date` | `string` | Ya | Format ketat `"YYYY-MM-DD"` |
| `type` | `string` | Ya | `"income"` atau `"expense"` |
| `amount` | `number` | Ya | Rupiah, angka positif (tanpa `"Rp"` atau titik), maks `1000000000` |
| `category` | `string` | Ya | Misal `"Penjualan"`, `"Bahan Baku"`, `"Operasional"` |
| `description` | `string` | Tidak | Maks 300 karakter |
| `channel` | `string` | Ya | `"cash"`, `"qris"`, atau `"transfer"` |
| `sourceType` | `string` | Ya | `"receipt_img"` (nota), `"wa_chat_txt"` (chat WA), `"qris_mutation"` (mutasi QRIS), atau `"manual"` |
| `sourceId` | `string` | Tidak | ID file bukti jika ada |
| `confidence` | `number` | Tidak | Skor keyakinan AI `0` sampai `1` (default `1`) |
| `status` | `string` | Tidak | `"draft"` atau `"confirmed"` |

### Aturan Penting untuk Hasil AI
1. **Confidence di bawah `0.85`:** kirim dengan **`status: "draft"`** agar tidak langsung masuk omzet sebelum dicek user. Backend otomatis memberi tanda `needsReview: true`.
2. **Deteksi Duplikat Otomatis:** Backend mengecek transaksi dari **`sourceType` berbeda** dengan selisih tanggal maksimal 1 hari dan selisih nominal maksimal 1%. Jika terindikasi ganda, otomatis ditahan sebagai `status: "draft"`, `isDuplicate: true`, dan `needsReview: true`.
3. **Skor & Kalkulasi:** AI **tidak perlu** menghitung omzet, laba, skor kesiapan modal, atau cicilan KUR — semuanya dihitung deterministik oleh backend.

## Pembaruan Final (Freeze MVP — 30 Des 2026)
- **`POST /saveUserProfile`**: menerima field opsional berpasangan `targetPlafond` (`1000000–100000000`) dan `targetTenorMonths` (`3–60`). Jika tidak dikirim saat edit profil, target lama tetap dipertahankan.
- **`POST /addTransactions`**: transaksi dengan `confidence < 0.85` otomatis dipaksa `status: "draft"` dan `needsReview: true` di server (menambah `lowConfidenceCount` di response).
- **`GET /getDashboardSummary`**: response kini menyertakan `scoreHistory` (array snapshot bulanan `readiness_scores/{YYYY-MM}`, urut lama ke baru, maks 12 bulan) untuk grafik progres skor.
- **`POST /simulateKur`**: menerima flag opsional `saveAsTarget: true` untuk menyimpan plafon & tenor ke profil user sekaligus mengembalikan `latestScore` terbaru (`loanTarget` berisi `{ targetPlafond, targetTenorMonths, source }` atau `null` jika belum diisi).
- **`POST /deleteAccountData`** *(Endpoint ke-8)*: menghapus seluruh data user di Firestore (`profile`, `transactions`, `monthly_summaries`, `readiness_scores`). Kirim `{ "deleteAuthUser": true }` jika ingin sekaligus menghapus akun Firebase Auth.

---

## Pembaruan Landing Page API (2 Jan 2027)

- **`GET /public/landing`** *(Publik / Tanpa Login — Endpoint ke-9)*
  - Juga tersedia di `/api/public/landing`.
  - Header respons: `Cache-Control: public, max-age=60, s-maxage=300`.
  - Seluruh teks statis sudah diselaraskan dengan 9 bagian desain Figma landing page.
  - **Catatan integrasi untuk Frontend (Fawwaz):**
    - Pastikan environment variable `NEXT_PUBLIC_API_BASE_URL` di frontend diisi `https://jejakmodal-backend-wq7h-alpha.vercel.app`.
    - `steps` berisi **4 item berurutan** (`1. Kumpulkan bukti`, `2. Tinjau transaksi`, `3. Lihat laporan`, `4. Pahami kesiapan`) — siapkan interaksi geser/slider agar kartu ke-4 dapat dilihat.
    - `scorePreview.factors` berisi **6 komponen skor asli** dari `scoring.ts` (total maks **100**), bukan 4 batang contoh di mockup:
      1. `stability` — Stabilitas Omzet (maks 20)
      2. `trend` — Tren Usaha (maks 15)
      3. `digitalTrail` — Jejak Digital (maks 15)
      4. `separation` — Pemisahan Keuangan (maks 15)
      5. `legality` — Kelengkapan Legal (maks 15)
      6. `repayment` — Kemampuan Bayar (maks 20)
  - **Perilaku `DEMO_UID`:** jika variabel `DEMO_UID` di-set di environment Vercel dan dokumen `users/{DEMO_UID}/readiness_scores/latest` tersedia di Firestore, `scorePreview` otomatis menarik skor *live* (`isLiveDemoSnapshot: true`). Jika tidak, API mengirim nilai *fallback* (`totalScore: 58`, `categoryLabel: "Perlu Perbaikan"`, `isLiveDemoSnapshot: false`, `targetPlafond: 15000000`, `targetTenorMonths: 24`).
  - **Status Production (per 2 Jan 2027):** `DEMO_UID` sudah aktif di Vercel Production (akun demo Bu Rina), sehingga respons *live* mengembalikan `isLiveDemoSnapshot: true`.
  - **Ringkasan struktur JSON (contoh respons *live*):**
    ```json
    {
      "brandName": "JejakModal",
      "tagline": "Rapikan catatan usaha. Pahami kesiapan modal.",
      "hero": {
        "subtitle": "...",
        "primaryCtaLabel": "Login",
        "secondaryCtaLabel": "Mulai Sekarang",
        "stallSignText": "JejakModal",
        "floatingBadges": ["...", "..."]
      },
      "problems": [{ "title": "...", "description": "..." }],
      "pillars": [{ "step": 1, "title": "...", "description": "..." }],
      "steps": [{ "step": 1, "title": "...", "description": "..." }],
      "featuredHighlight": { "title": "Pengumpulan Bukti Transaksi", "description": "..." },
      "highlights": [{ "title": "...", "description": "..." }],
      "faqs": [{ "question": "...", "answer": "..." }],
      "disclaimer": "...",
      "scorePreview": {
        "totalScore": 58,
        "categoryLabel": "Perlu Perbaikan",
        "isLiveDemoSnapshot": true,
        "targetPlafond": 15000000,
        "targetTenorMonths": 24,
        "factors": [
          { "key": "stability", "label": "Stabilitas Omzet", "score": 14, "maxScore": 20 }
        ]
      },
      "endpoints": {
        "health": "/health",
        "dashboard": "/getDashboardSummary",
        "simulateKur": "/simulateKur",
        "deleteAccountData": "/deleteAccountData"
      },
      "updatedAt": "2027-01-02T07:14:26.377Z"
    }
    ```
    *(Catatan jumlah item array: `problems` 3, `pillars` 3, `steps` 4, `highlights` 4, `faqs` 5, `scorePreview.factors` 6.)*
