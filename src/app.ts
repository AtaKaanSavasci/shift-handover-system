import { createOperationsRouter } from "./routes/operations.js";
import { createAiRouter } from "./routes/ai.js";
import type { Analyzer } from "./services/ai-analysis.js";
import { shiftSchedule } from "./services/schedule.js";
import multer from "multer";
import { fileURLToPath } from "node:url";
import { createHash, timingSafeEqual } from "node:crypto";
import { createShiftWorkbook, MAX_EXPORT_ROWS } from "./services/export.service.js";
import { shiftFilter, RequestError } from "./services/shift-query.js";
import express, { type ErrorRequestHandler } from "express";
import jwt from "jsonwebtoken";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { Role, type PrismaClient } from "./generated/prisma/client.js";
import { authenticateToken, requireManager } from "./middleware/auth.js";
import { createShiftService } from "./services/shift.service.js";
import { hashPassword, verifyPassword } from "./password.js";
import { frontendAssets } from "./frontend-assets.js";
import { requestPerformance, type PerformanceLogger } from "./performance.js";
import { databasePoolStats } from "./database.js";
import { createWorkLimit, WorkloadBusyError } from "./workload.js";
import { demoAccounts, isDemoRole } from "./demo/seed.js";
import { createAdminRouter } from "./routes/admin.js";

function credentials(body: unknown, registration = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { email, password, name } = body as Record<string, unknown>;
  if (typeof email !== "string" || email.length > 254 || email.includes("\0") ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof password !== "string" || password.length === 0 || Buffer.byteLength(password) > 256) return null;
  if (registration && (password.length < 12 || typeof name !== "string" ||
      name.trim().length === 0 || name.length > 100 || name.includes("\0"))) return null;
  // Addresses are stored lowercase (a CHECK constraint enforces it), so sign-in ignores letter case.
  return { email: email.toLowerCase(), password, name: typeof name === "string" ? name.trim() : "" };
}

export function createApp(prisma: PrismaClient, secret: string, options: { analyzer?: Analyzer | null; registrationCode?: string | null; performanceLogger?: PerformanceLogger; demo?: boolean; trustProxy?: number } = {}) {
  const app = express();
  if (options.trustProxy) app.set("trust proxy", options.trustProxy);
  if (options.performanceLogger) app.use(requestPerformance(options.performanceLogger, () => databasePoolStats(prisma)));
  const registrationHash = options.registrationCode ? createHash("sha256").update(options.registrationCode).digest() : null;
  const authenticate = authenticateToken(prisma, secret);
  const shifts = createShiftService(prisma);
  const exports = createWorkLimit();
  const session = (user: { id: number; email: string; name: string; role: Role; tokenVersion: number; mustChangePassword: boolean }) => ({
    token: jwt.sign({ id: user.id, v: user.tokenVersion }, secret, { algorithm: "HS256", expiresIn: "8h" }),
    user: { id: user.id, email: user.email, name: user.name, role: user.role, mustChangePassword: user.mustChangePassword }
  });
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: { directives: {
    imgSrc: ["'self'", "data:", "blob:"],
    // LAN HTTP development must not upgrade assets to an unavailable HTTPS server.
    upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null
  } } }));
  app.use(express.json({ limit: "16kb" }));
  app.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  const limiter = (limit: number) => rateLimit({ windowMs: 15 * 60 * 1000, limit,
    standardHeaders: "draft-8", legacyHeaders: false,
    message: { error: "Çok fazla deneme. Lütfen daha sonra tekrar deneyin." } });


  app.get("/", (_req, res) => { res.redirect("/app/"); });
  app.use("/app", frontendAssets(fileURLToPath(new URL("../public", import.meta.url))));
  app.post("/register", limiter(10), async (req, res) => {
    if (!registrationHash) return res.status(403).json({ error: "Kayıt kapalı." });
    const code: unknown = req.body?.registrationCode;
    if (typeof code !== "string" || code.length > 128 ||
        !timingSafeEqual(createHash("sha256").update(code).digest(), registrationHash)) {
      return res.status(403).json({ error: "Kayıt yapılamadı. Bilgileri kontrol edin veya ekip sorumlusuyla iletişime geçin." });
    }
    const input = credentials(req.body, true);
    if (!input) return res.status(400).json({ error: "Geçerli e-posta, isim (1–100 karakter) ve şifre (en az 12 karakter, en çok 256 bayt) gerekli." });
    try {
      const password = await hashPassword(input.password);
      const user = await prisma.user.create({ data: {
        email: input.email, name: input.name, password, role: Role.WORKER
      } });
      return res.status(201).json({ id: user.id, email: user.email, name: user.name });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
        return res.status(409).json({ error: "Bu email adresi zaten kullanımda." });
      }
      throw error;
    }
  });
  app.post("/login", limiter(20), async (req, res) => {
    const input = credentials(req.body);
    if (!input) return res.status(400).json({ error: "Geçerli e-posta ve şifre gerekli." });
    const user = await prisma.user.findUnique({ where: { email: input.email } });
    const matches = await verifyPassword(input.password, user?.password);
    if (!user || !matches) return res.status(401).json({ error: "Email veya şifre hatalı" });
    // Only revealed after a correct password, so it does not disclose which emails exist.
    if (user.active === false) return res.status(403).json({ error: "ACCOUNT_DISABLED" });
    res.json(session(user));
  });
  // Any signed-in user may change their password; it is the only call allowed while a temporary password is set.
  app.post("/account/password", limiter(10), authenticateToken(prisma, secret, { allowPasswordChange: true }), async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};
    if (typeof currentPassword !== "string" || Buffer.byteLength(currentPassword) > 256 || typeof newPassword !== "string" ||
        newPassword.length < 12 || Buffer.byteLength(newPassword) > 256 || newPassword === currentPassword) {
      return res.status(400).json({ error: "PASSWORD_INVALID" });
    }
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
    if (!await verifyPassword(currentPassword, user.password)) return res.status(400).json({ error: "PASSWORD_CURRENT_WRONG" });
    // Revoke other sessions and return a fresh one for this device.
    const updated = await prisma.user.update({ where: { id: user.id }, data: { password: await hashPassword(newPassword), mustChangePassword: false, tokenVersion: { increment: 1 } } });
    res.json(session(updated));
  });
  app.use("/admin", authenticate, requireManager, createAdminRouter(prisma, { demo: Boolean(options.demo) }));
  app.get("/healthz", async (_req, res) => {
    try { await prisma.$queryRaw`SELECT 1`; res.json({ status: "ok" }); }
    catch { res.status(503).json({ status: "unavailable" }); }
  });
  app.get("/demo", (_req, res) => { res.json({ enabled: Boolean(options.demo) }); });
  app.post("/demo/login", limiter(30), async (req, res) => {
    if (!options.demo) return res.status(404).json({ error: "Demo kapalı." });
    const role: unknown = req.body?.role;
    if (!isDemoRole(role)) return res.status(400).json({ error: "Geçerli bir demo rolü seçin." });
    const user = await prisma.user.findUnique({ where: { email: demoAccounts[role].email } });
    if (!user) return res.status(503).json({ error: "Demo verileri hazırlanıyor. Birkaç saniye sonra tekrar deneyin." });
    res.json(session(user));
  });
  app.post("/shifts/start", authenticate, async (req, res) => {
    res.status(201).json(await shifts.startShift(req.user!.id, shiftSchedule(req.body)));
  });
  app.post("/shifts/end", authenticate, async (req, res) => {
    // Other body fields are ignored: the shift is always the caller's own active shift.
    const note: unknown = req.body?.handoverNote ?? "";
    if (typeof note !== "string" || note.length > 2000 || note.includes("\0")) throw new RequestError("HANDOVER_NOTE_INVALID", 400);
    res.json({ message: "Vardiya başarıyla sonlandırıldı.", shift: await shifts.endShift(req.user!.id, note.trim() || null) });
  });
  app.get("/shifts/current", authenticate, async (req, res) => {
    res.json({ currentShift: await shifts.getCurrentShift(req.user!.id) ?? null });
  });
  app.get("/shifts", authenticate, async (req, res) => {
    const where = shiftFilter(req.query, req.user!);
    const pageInput = req.query.page ?? "1";
    if (typeof pageInput !== "string" || !/^[1-9]\d{0,3}$/.test(pageInput)) {
      throw new RequestError("Geçersiz sayfa numarası.", 400);
    }
    const page = Number(pageInput);
    const pageSize = 20;
    const [items, total] = await Promise.all([
      prisma.shift.findMany({ where, orderBy: [{ startTime: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize, take: pageSize,
        select: { id: true, startTime: true, endTime: true, status: true, shiftDate: true, scheduledStart: true, scheduledEnd: true, handoverNote: true,
          user: { select: { id: true, name: true, email: true } } }
      }),
      prisma.shift.count({ where })
    ]);
    res.json({ items, total, page, pageSize });
  });
  app.get("/shifts/export", authenticate, limiter(5), async (req, res) => {
    const where = shiftFilter(req.query, req.user!);
    const buffer = await exports.run(() => createShiftWorkbook(prisma, where, req.get("Accept-Language")?.toLowerCase().startsWith("en") ? "en" : "tr"));
    if (!buffer) {
      return res.status(413).json({ error: `En fazla ${MAX_EXPORT_ROWS} vardiya aktarılabilir. Tarih aralığını daraltın.` });
    }
    const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date());
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="vardiyalar-${date}.xlsx"`);
    res.send(Buffer.from(buffer));
  });
  app.use("/ai", authenticate, createAiRouter(options.analyzer, prisma));
  app.use("/operations", authenticate, createOperationsRouter(prisma));
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof WorkloadBusyError) res.setHeader("Retry-After", String(error.retryAfterSeconds));
    if (error instanceof multer.MulterError) return res.status(400).json({ error: "En fazla 3 fotoğraf, fotoğraf başına en fazla 5 MB yükleyin." });
    const status = error?.statusCode ?? error?.status;
    if (status === 413) return res.status(413).json({ error: "İstek boyutu çok büyük." });
    if (error?.type === "entity.parse.failed") return res.status(400).json({ error: "Geçersiz JSON." });
    if (error instanceof RequestError) return res.status(error.statusCode).json({ error: error.message });
    if (status === 404 || status === 409) return res.status(status).json({ error: error.message });
    res.status(500).json({ error: "Sunucu hatası oluştu." });
  };
  app.use(errorHandler);
  return app;
}
