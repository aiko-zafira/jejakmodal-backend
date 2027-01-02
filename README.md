<div align="center">
  <h1>JejakModal Backend</h1>
  <p><strong>Backend API untuk mengelola autentikasi, data usaha di Cloud Firestore, skor kesiapan pembiayaan (<code>scoring.ts</code>), simulasi cicilan KUR, dan data publik landing page.</strong></p>

  <p>
    <a href="https://jejakmodal-backend-wq7h-alpha.vercel.app/health"><img src="https://img.shields.io/badge/Vercel-Production_Live-000000?style=for-the-badge&logo=vercel&logoColor=white" alt="Vercel Production" /></a>
    <img src="https://img.shields.io/badge/TypeScript-scoring.ts-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Database-Cloud_Firestore-FFCA28?style=for-the-badge&logo=firebase&logoColor=000000" alt="Cloud Firestore" />
    <img src="https://img.shields.io/badge/Auth-Firebase_Bearer-FFA000?style=for-the-badge&logo=firebase&logoColor=white" alt="Firebase Auth" />
    <img src="https://img.shields.io/badge/Verified-2_Jan_2027-16A34A?style=for-the-badge" alt="Verified 2 Jan 2027" />
  </p>

  <p>
    <a href="#deployment">Deployment</a> ·
    <a href="#endpoints">Endpoint</a> ·
    <a href="#skoring">Skoring & Aturan</a> ·
    <a href="#env">Environment</a> ·
    <a href="#integrasi">Integrasi Frontend</a> ·
    <a href="#smoke-test">Smoke Test</a> ·
    <a href="#verifikasi">Status Verifikasi</a>
  </p>
</div>

> [!NOTE]
> **Sumber kontrak API utama:** lihat [`API_CONTRACT.md`](./API_CONTRACT.md) untuk detail schema *request*, *response*, dan catatan aturan hasil AI.

---

## Arsitektur Singkat

```text
  Frontend (PawPaww17/jejakmodal)
            │
            ├── Publik ──────────────────────────► GET /health · GET /public/landing (DEMO_UID)
            │
            └── Privat (Authorization: Bearer) ──► JejakModal Backend (Vercel)
                                                      ├── Cloud Firestore
                                                      │    (profile, transactions,
                                                      │     monthly_summaries, readiness_scores)
                                                      ├── scoring.ts (Skor 0–100)
                                                      └── Simulasi Cicilan KUR
```

---

<a id="deployment"></a>

## URL Deployment

| Item | Nilai |
| --- | --- |
| **Production (Vercel)** | `https://jejakmodal-backend-wq7h-alpha.vercel.app` *(tanpa `/` di akhir)* |
| **Autentikasi Privat** | Header `Authorization: Bearer <Firebase ID Token>` |

---

<a id="endpoints"></a>

## Daftar Endpoint

| Method | Path | Akses | Deskripsi |
| --- | --- | --- | --- |
| `GET` | `/health` *(alias: `/`, `/api/health`)* | 🟢 Publik | Cek status server |
| `GET` | `/public/landing` *(alias: `/api/public/landing`)* | 🟢 Publik | Data 9 bagian landing page + snapshot skor akun demo (`Cache-Control: public, max-age=60, s-maxage=300`) |
| `POST` | `/saveUserProfile` | 🔒 Privat | Simpan atau perbarui profil usaha; `targetPlafond` & `targetTenorMonths` opsional berpasangan |
| `POST` | `/addTransactions` | 🔒 Privat | Simpan transaksi usaha (validasi `confidence` otomatis di server) |
| `GET` | `/getDashboardSummary` | 🔒 Privat | Ambil `profile`, `summaries` (maks 12 bulan, lama ke baru), `latestScore`, `scoreHistory` (`readiness_scores/{YYYY-MM}`, maks 12 bulan), dan `pendingReviewCount` |
| `POST` | `/simulateKur` | 🔒 Privat | Simulasi cicilan KUR berbasis rata-rata laba bersih 6 bulan |
| `POST` | `/deleteAccountData` | 🔒 Privat | Hapus seluruh data user di Firestore (`profile`, `transactions`, `monthly_summaries`, `readiness_scores`); kirim `{ "deleteAuthUser": true }` untuk ikut menghapus akun Firebase Auth |

> [!IMPORTANT]
> **Catatan kelengkapan:** `[Lengkapi 3 endpoint lain dari API_CONTRACT.md baris 49–160 (termasuk method, path, dan ringkasan fungsinya)]`

---

<a id="skoring"></a>

## Aturan Penting & Skoring

### 1. Komponen Skor Kesiapan (`scoring.ts`, total maks `100`)

| # | Key | Komponen | Bobot | Maks |
| --- | --- | --- | --- | :---: |
| 1 | `stability` | Stabilitas Omzet | `████████████████████` | **20** |
| 2 | `trend` | Tren Usaha | `███████████████░░░░░` | **15** |
| 3 | `digitalTrail` | Jejak Digital | `███████████████░░░░░` | **15** |
| 4 | `separation` | Pemisahan Keuangan | `███████████████░░░░░` | **1
