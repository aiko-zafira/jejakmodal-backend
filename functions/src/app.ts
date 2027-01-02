import cors from "cors";
import express, { NextFunction, Request, Response, Router } from "express";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { CollectionReference, getFirestore } from "firebase-admin/firestore";
import {
  MonthlySummary,
  ReadinessScore,
  Transaction,
  UserProfile,
} from "./types";
import {
  calculateMonthlySummaries,
  detectDuplicateTransaction,
  getAverageNetProfit,
} from "./services/finance";
import { simulateKur as runKurSimulation } from "./services/kur";
import { calculateReadinessScore } from "./services/scoring";
import {
  addTransactionsSchema,
  confirmTransactionsSchema,
  deleteAccountDataSchema,
  deleteTransactionSchema,
  simulateKurSchema,
  updateTransactionSchema,
  userProfileSchema,
} from "./validators";

function initFirebase(): void {
  if (getApps().length > 0) return;

  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (rawServiceAccount) {
    const parsed = JSON.parse(rawServiceAccount);
    if (typeof parsed.private_key === "string") {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    initializeApp({
      credential: cert(parsed),
    });
    return;
  }

  initializeApp();
}

initFirebase();
const db = getFirestore();

class ApiError extends Error {
  httpStatus: number;
  code: string;

  constructor(httpStatus: number, code: string, message: string) {
    super(message);
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof ApiError) {
    res.status(err.httpStatus).json({
      error: { status: err.code, message: err.message },
    });
    return;
  }

  console.error("Server error:", err);
  res.status(500).json({
    error: {
      status: "INTERNAL",
      message: "Terjadi kesalahan pada server.",
    },
  });
}

function validateInput<T>(
  schema: {
    safeParse: (input: unknown) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ message: string }> } };
  },
  data: unknown
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const messages = result.error.issues
      .map((issue) => issue.message)
      .join("; ");
    throw new ApiError(400, "INVALID_ARGUMENT", `Data tidak valid: ${messages}`);
  }
  return result.data;
}

function getCurrentMonthKeyWib(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const year = parts.find((p) => p.type === "year")?.value ?? "2026";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${year}-${month}`;
}

async function deleteCollectionDocs(
  collectionRef: CollectionReference
): Promise<number> {
  let deletedTotal = 0;
  const batchSize = 400;

  while (true) {
    const snap = await collectionRef.limit(batchSize).get();
    if (snap.empty) break;

    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
    deletedTotal += snap.size;

    if (snap.size < batchSize) break;
  }

  return deletedTotal;
}

async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new ApiError(
        401,
        "UNAUTHENTICATED",
        "Silakan login terlebih dahulu sebelum mengakses fitur ini."
      );
    }

    const idToken = authHeader.slice("Bearer ".length).trim();
    if (!idToken) {
      throw new ApiError(401, "UNAUTHENTICATED", "Token login tidak ditemukan.");
    }

    const decoded = await getAuth().verifyIdToken(idToken);
    res.locals.uid = decoded.uid;
    next();
  } catch (err) {
    if (err instanceof ApiError) {
      handleError(res, err);
      return;
    }

    res.status(401).json({
      error: {
        status: "UNAUTHENTICATED",
        message: "Token login tidak valid atau sudah kedaluwarsa.",
      },
    });
  }
}

async function recalculateUserFinancials(uid: string): Promise<{
  summaries: MonthlySummary[];
  latestScore: ReadinessScore | null;
}> {
  const userRef = db.collection("users").doc(uid);

  const [txSnap, existingSummariesSnap, profileSnap] = await Promise.all([
    userRef.collection("transactions").get(),
    userRef.collection("monthly_summaries").get(),
    userRef.get(),
  ]);

  const allTxs: Transaction[] = txSnap.docs.map((doc) => ({
    ...(doc.data() as Transaction),
    id: doc.id,
  }));

  const summaries = calculateMonthlySummaries(allTxs);
  const validMonthKeys = new Set(summaries.map((s) => s.monthKey));
  const batch = db.batch();
  let hasWrites = false;

  for (const doc of existingSummariesSnap.docs) {
    if (!validMonthKeys.has(doc.id)) {
      batch.delete(doc.ref);
      hasWrites = true;
    }
  }

  for (const summary of summaries) {
    const summaryRef = userRef
      .collection("monthly_summaries")
      .doc(summary.monthKey);
    batch.set(summaryRef, summary);
    hasWrites = true;
  }

  let latestScore: ReadinessScore | null = null;
  if (profileSnap.exists) {
    const profile = profileSnap.data() as UserProfile;
    const currentMonthKey = getCurrentMonthKeyWib();
    latestScore = calculateReadinessScore(profile, summaries);

    const scoreRef = userRef.collection("readiness_scores").doc("latest");
    const historyRef = userRef
      .collection("readiness_scores")
      .doc(currentMonthKey);

    batch.set(scoreRef, latestScore);
    batch.set(historyRef, { ...latestScore, monthKey: currentMonthKey });
    hasWrites = true;
  }

  if (hasWrites) {
    await batch.commit();
  }

  return { summaries, latestScore };
}

export const app = express();
app.use(cors({ origin: true }));
app.use(express.json({ limit: "2mb" }));
app.use(
  (
    err: Error & { type?: string },
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (err.type === "entity.parse.failed") {
      res.status(400).json({
        error: {
          status: "INVALID_ARGUMENT",
          message: "Format JSON pada body request tidak valid.",
        },
      });
      return;
    }
    next(err);
  }
);

const router = Router();

router.get("/", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    service: "JejakModal Backend API",
    timestamp: new Date().toISOString(),
  });
});

router.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    service: "JejakModal Backend API",
    timestamp: new Date().toISOString(),
  });
});

interface LandingScoreFactor {
  key: keyof ReadinessScore["breakdown"];
  label: string;
  score: number;
  maxScore: number;
}

interface LandingScorePreview {
  totalScore: number;
  categoryLabel: ReadinessScore["categoryLabel"];
  isLiveDemoSnapshot: boolean;
  targetPlafond: number | null;
  targetTenorMonths: number | null;
  factors: LandingScoreFactor[];
}

const SCORE_FACTOR_META: Array<{
  key: keyof ReadinessScore["breakdown"];
  label: string;
  maxScore: number;
  fallbackScore: number;
}> = [
  { key: "stability", label: "Stabilitas Omzet", maxScore: 20, fallbackScore: 14 },
  { key: "trend", label: "Tren Usaha", maxScore: 15, fallbackScore: 10 },
  { key: "digitalTrail", label: "Jejak Digital", maxScore: 15, fallbackScore: 4 },
  { key: "separation", label: "Pemisahan Keuangan", maxScore: 15, fallbackScore: 0 },
  { key: "legality", label: "Kelengkapan Legal", maxScore: 15, fallbackScore: 10 },
  { key: "repayment", label: "Kemampuan Bayar", maxScore: 20, fallbackScore: 20 },
];

const LANDING_STATIC_CONTENT = {
  brandName: "JejakModal",
  tagline: "Rapikan catatan usaha. Pahami kesiapan modal.",
  hero: {
    subtitle:
      "Bantu pelaku UMKM mengumpulkan bukti transaksi dan menyusunnya menjadi catatan keuangan yang lebih terstruktur.",
    primaryCtaLabel: "Login",
    secondaryCtaLabel: "Mulai Sekarang",
    stallSignText: "JejakModal",
    floatingBadges: [
      "Pencatatan modal lebih tertata",
      "Pengumpulan bukti transaksi",
    ],
  },
  problems: [
    {
      title: "Catatan usaha belum konsisten",
      description:
        "Aktivitas usaha terus berjalan, namun pencatatan keuangan belum dilakukan secara rutin dan tertata.",
    },
    {
      title: "Bukti transaksi tersebar di berbagai tempat",
      description:
        "Nota, struk belanja, dan bukti transaksi lainnya tersimpan terpisah sehingga sulit ditelusuri kembali.",
    },
    {
      title: "Sulit membaca kondisi usaha secara menyeluruh",
      description:
        "Tanpa catatan yang rapi, pemilik usaha kesulitan melihat gambaran kondisi keuangan usahanya.",
    },
  ],
  pillars: [
    {
      step: 1,
      title: "Kumpulkan",
      description: "Mengumpulkan bukti transaksi dari berbagai sumber.",
    },
    {
      step: 2,
      title: "Rapikan",
      description:
        "Mengubah bukti menjadi informasi transaksi dan menyusunnya dalam catatan usaha.",
    },
    {
      step: 3,
      title: "Pahami",
      description:
        "Menampilkan informasi untuk membantu memahami kondisi usaha.",
    },
  ],
  steps: [
    {
      step: 1,
      title: "Kumpulkan bukti",
      description:
        "Unggah foto nota, file ekspor chat pesanan, atau mutasi pembayaran yang didukung.",
    },
    {
      step: 2,
      title: "Tinjau transaksi",
      description:
        "Periksa hasil pembacaan data. Edit atau konfirmasi informasi yang belum tepat.",
    },
    {
      step: 3,
      title: "Lihat laporan",
      description:
        "Pantau ringkasan keuangan dan perkembangan omzet berdasarkan transaksi terkonfirmasi.",
    },
    {
      step: 4,
      title: "Pahami kesiapan",
      description:
        "Pelajari indikator kesiapan modal dan rekomendasi perbaikan yang relevan.",
    },
  ],
  featuredHighlight: {
    title: "Pengumpulan Bukti Transaksi",
    description:
      "Kumpulkan berbagai bukti transaksi usaha dalam satu tempat agar lebih mudah dikelola dan ditelusuri.",
  },
  highlights: [
    {
      title: "Tinjau sebelum digunakan",
      description: "Memastikan informasi yang dimasukkan telah diperiksa.",
    },
    {
      title: "Jejak sumber lebih jelas",
      description:
        "Catatan transaksi memiliki sumber bukti yang dapat ditelusuri.",
    },
    {
      title: "Persetujuan sebelum digunakan",
      description:
        "Data atau dokumen ditinjau terlebih dahulu sebelum diproses.",
    },
    {
      title: "Transparansi keterbatasan",
      description:
        "Menjelaskan data yang belum cukup untuk mendukung penilaian.",
    },
  ],
  faqs: [
    {
      question: "Apakah JejakModal merupakan aplikasi pinjaman?",
      answer:
        "Bukan. JejakModal adalah platform pencatatan dan evaluasi kesiapan modal untuk membantu pelaku UMKM merapikan catatan usaha.",
    },
    {
      question: "Apakah semua transaksi langsung tercatat otomatis?",
      answer:
        "Tidak langsung tanpa pemeriksaan. Hasil pembacaan bukti transaksi tetap perlu kamu tinjau, edit bila belum tepat, atau konfirmasi sebelum digunakan.",
    },
    {
      question: "Apakah Skor Kesiapan Modal menjamin pengajuan KUR disetujui?",
      answer:
        "Tidak. Skor Kesiapan Modal memberikan gambaran kondisi usaha dan aspek yang perlu disiapkan, bukan skor kredit resmi atau jaminan persetujuan bank.",
    },
    {
      question: "Apakah saya bisa mengoreksi data transaksi?",
      answer:
        "Ya. Kamu dapat memeriksa hasil pembacaan data serta mengedit atau mengonfirmasi informasi transaksi yang belum tepat.",
    },
    {
      question: "Data apa saja yang bisa digunakan?",
      answer:
        "Kamu dapat menggunakan foto nota, file ekspor chat pesanan, atau mutasi pembayaran yang didukung oleh JejakModal.",
    },
  ],
  disclaimer:
    "Skor Kesiapan Modal adalah alat bantu persiapan berdasarkan informasi usaha yang tersedia, bukan skor kredit resmi dan tidak menjamin pengajuan KUR disetujui.",
};

router.get("/public/landing", async (_req: Request, res: Response) => {
  const scorePreview: LandingScorePreview = {
    totalScore: 58,
    categoryLabel: "Perlu Perbaikan",
    isLiveDemoSnapshot: false,
    targetPlafond: 15_000_000,
    targetTenorMonths: 24,
    factors: SCORE_FACTOR_META.map((meta) => ({
      key: meta.key,
      label: meta.label,
      score: meta.fallbackScore,
      maxScore: meta.maxScore,
    })),
  };

  const demoUid = process.env.DEMO_UID?.trim();
  if (demoUid) {
    try {
      const scoreSnap = await db
        .collection("users")
        .doc(demoUid)
        .collection("readiness_scores")
        .doc("latest")
        .get();

      if (scoreSnap.exists) {
        const liveScore = scoreSnap.data() as ReadinessScore;
        scorePreview.totalScore = liveScore.totalScore;
        scorePreview.categoryLabel = liveScore.categoryLabel;
        scorePreview.isLiveDemoSnapshot = true;
        scorePreview.targetPlafond = liveScore.loanTarget?.targetPlafond ?? null;
        scorePreview.targetTenorMonths =
          liveScore.loanTarget?.targetTenorMonths ?? null;
        scorePreview.factors = SCORE_FACTOR_META.map((meta) => ({
          key: meta.key,
          label: meta.label,
          score: liveScore.breakdown[meta.key] ?? 0,
          maxScore: meta.maxScore,
        }));
      }
    } catch (err) {
      console.warn("Gagal membaca DEMO_UID untuk landing preview:", err);
    }
  }

  res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");
  res.json({
    ...LANDING_STATIC_CONTENT,
    scorePreview,
    endpoints: {
      health: "/health",
      dashboard: "/getDashboardSummary",
      simulateKur: "/simulateKur",
      deleteAccountData: "/deleteAccountData",
    },
    updatedAt: new Date().toISOString(),
  });
});

router.post("/saveUserProfile", requireAuth, async (req: Request, res: Response) => {
  try {
    const uid = String(res.locals.uid);
    const input = validateInput(userProfileSchema, req.body ?? {});

    const userRef = db.collection("users").doc(uid);
    const existingSnap = await userRef.get();
    const existingData = existingSnap.exists
      ? (existingSnap.data() as Partial<UserProfile>)
      : undefined;

    const nowIso = new Date().toISOString();
    const targetPlafond = input.targetPlafond ?? existingData?.targetPlafond;
    const targetTenorMonths =
      input.targetTenorMonths ?? existingData?.targetTenorMonths;

    const profile: UserProfile = {
      uid,
      ownerName: input.ownerName,
      businessName: input.businessName,
      businessCategory: input.businessCategory,
      startedAt: input.startedAt,
      hasSeparateAccount: input.hasSeparateAccount,
      hasBusinessQris: input.hasBusinessQris,
      legalDocs: input.legalDocs,
      ...(targetPlafond !== undefined ? { targetPlafond } : {}),
      ...(targetTenorMonths !== undefined ? { targetTenorMonths } : {}),
      createdAt: existingData?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    await userRef.set(profile);
    const { latestScore } = await recalculateUserFinancials(uid);

    res.json({
      message: "Profil usaha berhasil disimpan.",
      profile,
      latestScore,
    });
  } catch (err) {
    handleError(res, err);
  }
});

router.post("/addTransactions", requireAuth, async (req: Request, res: Response) => {
  try {
    const uid = String(res.locals.uid);
    const { transactions } = validateInput(addTransactionsSchema, req.body ?? {});

    const userRef = db.collection("users").doc(uid);
    const txCollection = userRef.collection("transactions");

    const existingSnap = await txCollection.get();
    const existingTxs: Transaction[] = existingSnap.docs.map((doc) => ({
      ...(doc.data() as Transaction),
      id: doc.id,
    }));

    const nowIso = new Date().toISOString();
    const batch = db.batch();
    const savedTxs: Transaction[] = [];
    let duplicateCount = 0;
    let lowConfidenceCount = 0;
    let shouldRecalculate = false;

    for (const tx of transactions) {
      const confidence = tx.confidence ?? 1;
      const candidate: Transaction = {
        date: tx.date,
        monthKey: tx.date.slice(0, 7),
        type: tx.type,
        amount: Math.round(tx.amount),
        category: tx.category,
        description: tx.description,
        channel: tx.channel,
        sourceType: tx.sourceType,
        ...(tx.sourceId ? { sourceId: tx.sourceId } : {}),
        confidence,
        needsReview: false,
        isDuplicate: false,
        status: tx.status,
        createdAt: nowIso,
      };

      const dupCheck = detectDuplicateTransaction(candidate, existingTxs);
      const isDuplicate = dupCheck.isDuplicate;
      const isLowConfidence = confidence < 0.85;

      if (isDuplicate) duplicateCount++;
      if (isLowConfidence) lowConfidenceCount++;

      const needsReview = isDuplicate || isLowConfidence;
      const finalStatus = needsReview ? "draft" : tx.status;
      if (finalStatus === "confirmed") shouldRecalculate = true;

      const newDocRef = txCollection.doc();
      const txToSave: Transaction = {
        ...candidate,
        isDuplicate,
        needsReview,
        status: finalStatus,
      };

      batch.set(newDocRef, txToSave);

      const savedWithId: Transaction = { ...txToSave, id: newDocRef.id };
      savedTxs.push(savedWithId);
      existingTxs.push(savedWithId);
    }

    await batch.commit();

    let latestScore: ReadinessScore | null = null;
    if (shouldRecalculate) {
      const recalc = await recalculateUserFinancials(uid);
      latestScore = recalc.latestScore;
    }

    res.json({
      message: `${savedTxs.length} transaksi tersimpan (${duplicateCount} terindikasi ganda, ${lowConfidenceCount} perlu dicek ulang).`,
      addedCount: savedTxs.length,
      duplicateCount,
      lowConfidenceCount,
      transactions: savedTxs,
      latestScore,
    });
  } catch (err) {
    handleError(res, err);
  }
});

router.post(
  "/confirmTransactions",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const uid = String(res.locals.uid);
      const { transactionIds } = validateInput(
        confirmTransactionsSchema,
        req.body ?? {}
      );

      const txCollection = db
        .collection("users")
        .doc(uid)
        .collection("transactions");
      const batch = db.batch();
      let confirmedCount = 0;

      for (const txId of transactionIds) {
        const docRef = txCollection.doc(txId);
        const snap = await docRef.get();
        if (!snap.exists) continue;

        batch.update(docRef, {
          status: "confirmed",
          needsReview: false,
          isDuplicate: false,
        });
        confirmedCount++;
      }

      if (confirmedCount > 0) {
        await batch.commit();
      }

      const { summaries, latestScore } = await recalculateUserFinancials(uid);

      res.json({
        message: `${confirmedCount} transaksi dikonfirmasi.`,
        confirmedCount,
        summariesCount: summaries.length,
        latestScore,
      });
    } catch (err) {
      handleError(res, err);
    }
  }
);

async function handleGetDashboard(req: Request, res: Response): Promise<void> {
  void req;
  try {
    const uid = String(res.locals.uid);
    const userRef = db.collection("users").doc(uid);

    const [profileSnap, summariesSnap, scoresSnap, draftSnap] =
      await Promise.all([
        userRef.get(),
        userRef
          .collection("monthly_summaries")
          .orderBy("monthKey", "desc")
          .limit(12)
          .get(),
        userRef.collection("readiness_scores").get(),
        userRef.collection("transactions").where("status", "==", "draft").get(),
      ]);

    const profile = profileSnap.exists
      ? (profileSnap.data() as UserProfile)
      : null;
    const summaries: MonthlySummary[] = summariesSnap.docs
      .map((doc) => doc.data() as MonthlySummary)
      .reverse();

    const latestDoc = scoresSnap.docs.find((doc) => doc.id === "latest");
    const latestScore = latestDoc
      ? (latestDoc.data() as ReadinessScore)
      : null;

    const scoreHistory: ReadinessScore[] = scoresSnap.docs
      .filter((doc) => doc.id !== "latest")
      .map((doc) => ({
        ...(doc.data() as ReadinessScore),
        monthKey: doc.id,
      }))
      .sort((a, b) => (a.monthKey ?? "").localeCompare(b.monthKey ?? ""))
      .slice(-12);

    res.json({
      profile,
      summaries,
      latestScore,
      scoreHistory,
      pendingReviewCount: draftSnap.size,
    });
  } catch (err) {
    handleError(res, err);
  }
}

router.get("/getDashboardSummary", requireAuth, handleGetDashboard);
router.post("/getDashboardSummary", requireAuth, handleGetDashboard);
router.post("/simulateKur", requireAuth, async (req: Request, res: Response) => {
  try {
    const uid = String(res.locals.uid);
    const { targetPlafond, tenorMonths, bankName, saveAsTarget } = validateInput(
      simulateKurSchema,
      req.body ?? {}
    );

    const userRef = db.collection("users").doc(uid);
    const summariesSnap = await userRef
      .collection("monthly_summaries")
      .orderBy("monthKey", "desc")
      .limit(6)
      .get();

    const summaries: MonthlySummary[] = summariesSnap.docs
      .map((doc) => doc.data() as MonthlySummary)
      .reverse();

    const avgNetProfit = getAverageNetProfit(summaries, 6);
    const result = runKurSimulation(
      targetPlafond,
      tenorMonths,
      avgNetProfit,
      bankName
    );

    if (saveAsTarget) {
      const profileSnap = await userRef.get();
      if (!profileSnap.exists) {
        throw new ApiError(
          400,
          "INVALID_ARGUMENT",
          "Lengkapi profil usaha terlebih dahulu sebelum menyimpan target pinjaman."
        );
      }

      await userRef.update({
        targetPlafond,
        targetTenorMonths: tenorMonths,
        updatedAt: new Date().toISOString(),
      });

      const { latestScore } = await recalculateUserFinancials(uid);
      res.json({
        ...result,
        savedAsTarget: true,
        latestScore,
      });
      return;
    }

    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

router.post("/updateTransaction", requireAuth, async (req: Request, res: Response) => {
  try {
    const uid = String(res.locals.uid);
    const { transactionId, ...changes } = validateInput(
      updateTransactionSchema,
      req.body ?? {}
    );

    const txRef = db
      .collection("users")
      .doc(uid)
      .collection("transactions")
      .doc(transactionId);
    const snap = await txRef.get();

    if (!snap.exists) {
      throw new ApiError(404, "NOT_FOUND", "Transaksi tidak ditemukan.");
    }

    const updates: Record<string, string | number | boolean> = {};
    if (changes.date !== undefined) {
      updates.date = changes.date;
      updates.monthKey = changes.date.slice(0, 7);
    }
    if (changes.type !== undefined) updates.type = changes.type;
    if (changes.amount !== undefined) updates.amount = Math.round(changes.amount);
    if (changes.category !== undefined) updates.category = changes.category;
    if (changes.description !== undefined) updates.description = changes.description;
    if (changes.channel !== undefined) updates.channel = changes.channel;
    if (changes.status !== undefined) {
      updates.status = changes.status;
      if (changes.status === "confirmed") {
        updates.needsReview = false;
        updates.isDuplicate = false;
      }
    }

    await txRef.update(updates);
    const { summaries, latestScore } = await recalculateUserFinancials(uid);

    const updatedSnap = await txRef.get();
    const transaction: Transaction = {
      ...(updatedSnap.data() as Transaction),
      id: updatedSnap.id,
    };

    res.json({
      message: "Transaksi berhasil diperbarui.",
      transaction,
      summariesCount: summaries.length,
      latestScore,
    });
  } catch (err) {
    handleError(res, err);
  }
});

router.post("/deleteTransaction", requireAuth, async (req: Request, res: Response) => {
  try {
    const uid = String(res.locals.uid);
    const { transactionId } = validateInput(
      deleteTransactionSchema,
      req.body ?? {}
    );

    const txRef = db
      .collection("users")
      .doc(uid)
      .collection("transactions")
      .doc(transactionId);
    const snap = await txRef.get();

    if (!snap.exists) {
      throw new ApiError(404, "NOT_FOUND", "Transaksi tidak ditemukan.");
    }

    await txRef.delete();
    const { summaries, latestScore } = await recalculateUserFinancials(uid);

    res.json({
      message: "Transaksi berhasil dihapus.",
      deletedId: transactionId,
      summariesCount: summaries.length,
      latestScore,
    });
  } catch (err) {
    handleError(res, err);
  }
});

router.post(
  "/deleteAccountData",
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const uid = String(res.locals.uid);
      const { deleteAuthUser } = validateInput(
        deleteAccountDataSchema,
        req.body ?? {}
      );

      const userRef = db.collection("users").doc(uid);
      const [deletedTransactions, deletedSummaries, deletedScores] =
        await Promise.all([
          deleteCollectionDocs(userRef.collection("transactions")),
          deleteCollectionDocs(userRef.collection("monthly_summaries")),
          deleteCollectionDocs(userRef.collection("readiness_scores")),
        ]);

      const profileSnap = await userRef.get();
      const deletedProfile = profileSnap.exists;
      if (deletedProfile) {
        await userRef.delete();
      }

      let authDeleted = false;
      if (deleteAuthUser) {
        await getAuth().deleteUser(uid);
        authDeleted = true;
      }

      res.json({
        message: authDeleted
          ? "Seluruh data dan akun pengguna berhasil dihapus."
          : "Seluruh data pengguna di database berhasil dihapus.",
        deleted: {
          profile: deletedProfile,
          transactions: deletedTransactions,
          monthlySummaries: deletedSummaries,
          readinessScores: deletedScores,
          authUser: authDeleted,
        },
      });
    } catch (err) {
      handleError(res, err);
    }
  }
);

app.use("/", router);
app.use("/api", router);
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    error: { status: "NOT_FOUND", message: "Endpoint tidak ditemukan." },
  });
});

export default app;