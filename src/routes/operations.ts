import { readWork, writeWork, workSelect, workFields } from "../services/work-details.js";
import { appendUpdate, listUpdates, updatePreviews, emptyUpdates } from "../services/operation-updates.js";
import { handoverSummary, summaryTag } from "../services/handover-summary.js";
import { analytics, analyticsPeriod } from "../services/analytics.js";
import { requireActiveUnit, requireKnownUnit, unitOrder } from "../services/units.js";
import { operationQuery } from "../services/operation-query.js";
import { Prisma } from "../generated/prisma/client.js";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import sharp from "sharp";
import { rateLimit } from "express-rate-limit";
import { EntryKind, EntryPriority, EquipmentStatus, type PrismaClient } from "../generated/prisma/client.js";
import { RequestError } from "../services/shift-query.js";
import { createWorkLimit } from "../workload.js";
import { audit } from "../services/audit.js";
import { randomUUID } from "node:crypto";
const user = { select: { id: true, name: true } } as const;
const entrySelect = { ...workSelect, id: true, kind: true, priority: true, title: true, description: true, createdAt: true,
  shiftId: true, equipmentCode: true, author: user, closedAt: true, closedBy: user, closeNote: true,
  editVersion: true, editedAt: true, editedBy: user,
  photos: { select: { id: true } } } as const;
const boardKinds: EntryKind[] = [EntryKind.VALVE, EntryKind.ATTENTION, EntryKind.TASK];
function text(value: unknown, min: number, max: number) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max || value.includes("\0")) throw new RequestError("Metin alanlarını kontrol edin.", 400);
  return value.trim();
}
const MAX_PHOTOS = 6;
/** Re-encodes uploads as plain JPEG: drops metadata, rejects animations and non-images. */
async function processPhotos(files: Express.Multer.File[]) {
  const photos: { data: Uint8Array<ArrayBuffer> }[] = [];
  for (const file of files) {
    try {
      const image = sharp(file.buffer, { limitInputPixels: 20_000_000, animated: false });
      const meta = await image.metadata();
      if (!meta.format || !["jpeg", "png", "webp"].includes(meta.format) || (meta.pages ?? 1) > 1) throw new Error("Invalid image");
      const data = await image.rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
      photos.push({ data: new Uint8Array(data) });
    } catch { throw new RequestError("Fotoğraf okunamadı. Geçerli JPEG, PNG veya WebP seçin.", 400); }
  }
  return photos;
}
// Operations writes serialize on the revision row, so checks and writes inside a transaction cannot interleave.
const lockOperations = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM "OperationRevision" WHERE id = 1 FOR UPDATE`;
const bumpRevision = (tx: Prisma.TransactionClient) => tx.operationRevision.update({ where: { id: 1 }, data: { version: { increment: 1 } } });
function id(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{0,8}$/.test(value)) throw new RequestError("Geçersiz kayıt numarası.", 400);
  return Number(value);
}
export function createOperationsRouter(prisma: PrismaClient) {
  const router = Router();
  const uploadWork = createWorkLimit();
  const uploads = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 3, fields: 8, fieldSize: 16000 },
    fileFilter: (_req, file, done) => {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return done(new RequestError("Yalnızca JPEG, PNG veya WebP fotoğraf yükleyin.", 400));
      done(null, true);
    }
  });
  const writeLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false,
    message: { error: "Çok fazla deneme. Lütfen daha sonra tekrar deneyin." } });
  // Full catalog (archived last) for filters and labels; status panels use /equipment.
  router.get("/units", async (_req, res) => {
    res.json({ items: await prisma.equipment.findMany({ orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, ...unitOrder], select: { code: true, name: true, description: true, archivedAt: true } }) });
  });
  router.get("/equipment", async (_req, res) => {
    res.json({ items: await prisma.equipment.findMany({ where: { archivedAt: null }, orderBy: unitOrder, include: { updatedBy: user } }) });
  });
  router.put("/equipment/:code", writeLimit, async (req, res) => {
    const { status, version } = req.body ?? {};
    const code = req.params.code;
    if (typeof code !== "string" || !Object.values(EquipmentStatus).includes(status) || !Number.isSafeInteger(version) || version < 0 || version >= 2147483647) {
      throw new RequestError("Ekipman durumunu kontrol edin.", 400);
    }
    const note = text(req.body.note ?? "", 0, 1000);
    const result = await prisma.$transaction(async tx => {
      await tx.operationRevision.update({ where: { id: 1 }, data: { version: { increment: 1 } } });
      await requireActiveUnit(tx, code);
      const existing = await tx.equipment.findUniqueOrThrow({ where: { code } });
      const update = await tx.equipment.updateMany({ where: { code, version }, data: { status, note, version: { increment: 1 }, updatedById: req.user!.id, updatedAt: new Date() } });
      if (!update.count) throw new RequestError("Kayıt başka bir kullanıcı tarafından güncellendi. Yenileyip tekrar deneyin.", 409);
      await tx.equipmentChange.create({ data: { equipmentCode: code, fromStatus: existing.status, toStatus: status, note, userId: req.user!.id } });
      return tx.equipment.findUniqueOrThrow({ where: { code }, include: { updatedBy: user } });
    });
    res.json(result);
  });
  router.get("/entries", async (req, res) => {
    const { where, page, view } = operationQuery(req.query);
    // Archived units stay searchable; codes that never existed are rejected like other invalid filters.
    const equipment = req.query.equipment;
    if (typeof equipment === "string" && equipment !== "GENERAL" && !await requireKnownUnit(prisma, equipment)) throw new RequestError("Geçersiz filtre parametresi.", 400);
    const [items, total] = await Promise.all([
      prisma.operationEntry.findMany({ where, select: entrySelect, take: 20, skip: (Number(page) - 1) * 20, orderBy: view === "open" ? [{ priority: "desc" }, { createdAt: "desc" }, { id: "desc" }] : [{ createdAt: "desc" }, { id: "desc" }] }),
      prisma.operationEntry.count({ where })
    ]);
    const previews = await updatePreviews(prisma, items.map(item => item.id));
    res.json({ items: items.map(item => ({ ...item, ...(previews.get(item.id) ?? emptyUpdates) })), total, page: Number(page), pageSize: 20 });
  });
  const parsePhotos = uploads.array("photos", 3);
  const createEntry: RequestHandler = async (req, res) => {
    await new Promise<void>((resolve, reject) => parsePhotos(req, res, error => error ? reject(error) : resolve()));
    const { kind, priority = "NORMAL" } = req.body ?? {};
    if (!Object.values(EntryKind).includes(kind) || !Object.values(EntryPriority).includes(priority)) throw new RequestError("Geçerli bir kayıt türü seçin.", 400);
    const equipmentCode = [undefined, null, ""].includes(req.body.equipmentCode) ? null : req.body.equipmentCode;
    if (equipmentCode !== null) await requireActiveUnit(prisma, equipmentCode);
    const title = text(req.body.title, 1, 160);
    const description = text(req.body.description, 1, 4000);
    const isBoard = boardKinds.includes(kind);
    const hasWork = ["workStatus", "responsibleTeam", "nextStep"].some(key => req.body[key] !== undefined);
    if (!isBoard && hasWork) throw new RequestError("WORK_INVALID", 400);
    const work = workFields(isBoard ? req.body : {});
    const photos = await processPhotos((req.files ?? []) as Express.Multer.File[]);
    const entry = await prisma.$transaction(async tx => {
      await tx.operationRevision.update({ where: { id: 1 }, data: { version: { increment: 1 } } });
      const shift = await tx.shift.findFirst({ where: { userId: req.user!.id, status: "ACTIVE" }, select: { id: true } });
      return tx.operationEntry.create({ data: { ...work, kind, priority, title, description, equipmentCode, authorId: req.user!.id,
        ...(isBoard && hasWork ? { workChanges: { create: { ...work, version: 0, authorId: req.user!.id } } } : {}),
        ...(shift ? { shiftId: shift.id } : {}), photos: { create: photos } }, select: entrySelect });
    });
    res.status(201).json(entry);
  };
  router.post("/entries", writeLimit, async (req, res, next) => {
    const create = async () => { await createEntry(req, res, next); };
    // JSON-only notes remain available while another operator uploads photos.
    if (req.is("multipart")) await uploadWork.run(create);
    else await create();
  });
  // Correct a record: its author, a supervisor or a manager may fix title, description, priority and unit while it is open.
  router.patch("/entries/:id", writeLimit, async (req, res) => {
    const entryId = id(req.params.id), body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["title", "description", "priority", "equipmentCode", "version"].includes(key)) ||
      !Number.isSafeInteger(body.version) || body.version < 0 || body.version >= 2147483647 || !Object.values(EntryPriority).includes(body.priority)) throw new RequestError("ENTRY_EDIT_INVALID", 400);
    const next = { title: text(body.title, 1, 160), description: text(body.description, 1, 4000), priority: body.priority as EntryPriority,
      equipmentCode: [undefined, null, ""].includes(body.equipmentCode) ? null : body.equipmentCode as string };
    const entry = await prisma.$transaction(async tx => {
      await lockOperations(tx);
      const current = await tx.operationEntry.findUnique({ where: { id: entryId }, select: { title: true, description: true, priority: true, equipmentCode: true, authorId: true, closedAt: true, editVersion: true } });
      if (!current) throw new RequestError("ENTRY_NOT_FOUND", 404);
      if (current.authorId !== req.user!.id && req.user!.role === "WORKER") throw new RequestError("ENTRY_EDIT_FORBIDDEN", 403);
      if (current.closedAt) throw new RequestError("ENTRY_CLOSED", 409);
      if (current.editVersion !== body.version) throw new RequestError("ENTRY_CHANGED", 409);
      // A record may keep an archived unit it already had, but cannot be moved to one.
      if (next.equipmentCode !== null && next.equipmentCode !== current.equipmentCode) await requireActiveUnit(tx, next.equipmentCode);
      const fields = (Object.keys(next) as Array<keyof typeof next>).filter(key => next[key] !== current[key]);
      if (fields.length) {
        await tx.operationEntry.update({ where: { id: entryId }, data: { ...next, editVersion: { increment: 1 }, editedAt: new Date(), editedById: req.user!.id } });
        await audit(tx, req.user!.id, "ENTRY_EDITED", "ENTRY", entryId, { title: next.title, fields,
          before: Object.fromEntries(fields.map(key => [key, current[key]])), after: Object.fromEntries(fields.map(key => [key, next[key]])) });
        await bumpRevision(tx);
      }
      return tx.operationEntry.findUniqueOrThrow({ where: { id: entryId }, select: entrySelect });
    });
    res.json(entry);
  });
  // Reopen closed work: a supervisor, a manager or whoever closed it. The reason becomes a progress note everyone sees.
  router.post("/entries/:id/reopen", writeLimit, async (req, res) => {
    const entryId = id(req.params.id);
    if (!req.body || typeof req.body !== "object" || Object.keys(req.body).some(key => key !== "reason")) throw new RequestError("ENTRY_EDIT_INVALID", 400);
    const reason = text(req.body.reason, 1, 1000);
    const entry = await prisma.$transaction(async tx => {
      await lockOperations(tx);
      const current = await tx.operationEntry.findUnique({ where: { id: entryId }, select: { title: true, kind: true, closedAt: true, closedById: true, closeNote: true } });
      if (!current) throw new RequestError("ENTRY_NOT_FOUND", 404);
      if (!current.closedAt || !boardKinds.includes(current.kind)) throw new RequestError("ENTRY_NOT_CLOSED", 409);
      if (req.user!.role === "WORKER" && current.closedById !== req.user!.id) throw new RequestError("ENTRY_REOPEN_FORBIDDEN", 403);
      await tx.operationEntry.update({ where: { id: entryId }, data: { closedAt: null, closedById: null, closeNote: null } });
      await tx.operationUpdate.create({ data: { entryId, authorId: req.user!.id, body: "↺ " + reason, requestId: randomUUID() } });
      await audit(tx, req.user!.id, "ENTRY_REOPENED", "ENTRY", entryId, { title: current.title, reason, closedAt: current.closedAt.toISOString(), closeNote: current.closeNote ?? "" });
      await bumpRevision(tx);
      return tx.operationEntry.findUniqueOrThrow({ where: { id: entryId }, select: entrySelect });
    });
    res.json(entry);
  });
  // Add photos to open work after it was recorded, up to MAX_PHOTOS per record.
  router.post("/entries/:id/photos", writeLimit, async (req, res) => {
    const entryId = id(req.params.id);
    if (!req.is("multipart")) throw new RequestError("PHOTO_REQUIRED", 400);
    await uploadWork.run(async () => {
      await new Promise<void>((resolve, reject) => parsePhotos(req, res, error => error ? reject(error) : resolve()));
      const files = (req.files ?? []) as Express.Multer.File[];
      if (!files.length) throw new RequestError("PHOTO_REQUIRED", 400);
      const photos = await processPhotos(files);
      const entry = await prisma.$transaction(async tx => {
        await lockOperations(tx);
        const current = await tx.operationEntry.findUnique({ where: { id: entryId }, select: { kind: true, closedAt: true, _count: { select: { photos: true } } } });
        if (!current) throw new RequestError("ENTRY_NOT_FOUND", 404);
        if (current.closedAt || !boardKinds.includes(current.kind)) throw new RequestError("ENTRY_CLOSED", 409);
        if (current._count.photos + photos.length > MAX_PHOTOS) throw new RequestError("PHOTO_LIMIT", 400);
        await tx.operationPhoto.createMany({ data: photos.map(photo => ({ ...photo, entryId })) });
        await bumpRevision(tx);
        return tx.operationEntry.findUniqueOrThrow({ where: { id: entryId }, select: entrySelect });
      });
      res.status(201).json(entry);
    });
  });
  router.get("/entries/:id/work", async (req, res) => {
    const entryId = id(req.params.id), page = req.query.page ?? "1";
    if (Object.keys(req.query).some(key => key !== "page") || typeof page !== "string" || !/^[1-9]\d{0,3}$/.test(page)) throw new RequestError("WORK_INVALID", 400);
    res.json(await prisma.$transaction(tx => readWork(tx, entryId, Number(page)), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
  });
  router.patch("/entries/:id/work", writeLimit, async (req, res) => {
    res.json(await writeWork(prisma, id(req.params.id), req.user!.id, req.body));
  });
  router.get("/entries/:id/updates", async (req, res) => {
    const entryId = id(req.params.id), page = req.query.page ?? "1";
    if (Object.keys(req.query).some(key => key !== "page") || typeof page !== "string" || !/^[1-9]\d{0,3}$/.test(page)) throw new RequestError("UPDATE_INVALID_INPUT", 400);
    res.json(await prisma.$transaction(tx => listUpdates(tx, entryId, Number(page)), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
  });
  router.post("/entries/:id/updates", writeLimit, async (req, res) => {
    const entryId = id(req.params.id), input = req.body;
    if (!input || Array.isArray(input) || typeof input !== "object" || Object.keys(input).some(key => !["body", "requestId"].includes(key)) ||
      typeof input.body !== "string" || !input.body.trim() || input.body.includes("\0") || input.body.length > 2000 || typeof input.requestId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.requestId)) throw new RequestError("UPDATE_INVALID_INPUT", 400);
    const result = await appendUpdate(prisma, entryId, req.user!.id, input.body.trim(), input.requestId.toLowerCase());
    res.status(result.replay ? 200 : 201).json(result.item);
  });
  router.post("/entries/:id/close", writeLimit, async (req, res) => {
    const entryId = id(req.params.id);
    const closeNote = text(req.body?.closeNote ?? "", 0, 1000);
    const entry = await prisma.$transaction(async tx => {
      await tx.operationRevision.update({ where: { id: 1 }, data: { version: { increment: 1 } } });
      const updated = await tx.operationEntry.updateMany({ where: { id: entryId, closedAt: null, kind: { in: boardKinds } },
        data: { closedAt: new Date(), closedById: req.user!.id, closeNote } });
      if (!updated.count) throw new RequestError("Kayıt bulunamadı veya zaten kapatıldı.", 409);
      return tx.operationEntry.findUniqueOrThrow({ where: { id: entryId }, select: entrySelect });
    });
    res.json(entry);
  });
  router.get("/analytics", async (req, res) => {
    res.json(await analytics(prisma, analyticsPeriod(req.query)));
  });
  router.get("/summary", async (req, res) => {
    // Polling clients send their last tag; an unchanged summary costs one query instead of a dozen.
    if (req.get("If-None-Match") === await summaryTag(prisma, req.user!.id)) return res.status(304).end();
    const { tag, summary } = await prisma.$transaction(async tx => ({ tag: await summaryTag(tx, req.user!.id), summary: await handoverSummary(tx, req.user!.id) }),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    res.setHeader("ETag", tag);
    res.json(summary);
  });
  router.post("/summary/read", writeLimit, async (req, res) => {
    const revision = req.body?.revision;
    if (!Number.isInteger(revision) || revision < 0 || revision > 2147483647) throw new RequestError("Geçersiz özet sürümü.", 400);
    const receipt = await prisma.$transaction(async tx => {
      // Lock the same row as every operations write, so an unseen update cannot be acknowledged.
      const locked = await tx.operationRevision.updateMany({ where: { id: 1, version: revision }, data: { version: revision } });
      if (!locked.count) throw new RequestError("Devir özeti değişti. Güncel özeti inceleyip tekrar onaylayın.", 409);
      const summary = await handoverSummary(tx, req.user!.id);
      if (!summary.activeShiftId) throw new RequestError("Devri onaylamadan önce vardiyanızı başlatın.", 409);
      const active = await tx.shift.updateMany({ where: { id: summary.activeShiftId, userId: req.user!.id, status: "ACTIVE" }, data: { status: "ACTIVE" } });
      if (!active.count) throw new RequestError("Devri onaylamadan önce vardiyanızı başlatın.", 409);
      const { receipt: _previous, ...snapshot } = summary;
      return tx.handoverRead.upsert({ where: { userId_shiftId_revision: { userId: req.user!.id, shiftId: summary.activeShiftId, revision } },
        create: { userId: req.user!.id, shiftId: summary.activeShiftId, revision, snapshot: JSON.parse(JSON.stringify(snapshot)) }, update: {},
        select: { id: true, revision: true, readAt: true } });
    });
    res.json(receipt);
  });

  router.get("/photos/:id", async (req, res) => {
    if (typeof req.params.id !== "string" || !/^[a-f0-9-]{36}$/i.test(req.params.id)) throw new RequestError("Fotoğraf bulunamadı.", 404);
    const photo = await prisma.operationPhoto.findUnique({ where: { id: req.params.id }, select: { data: true } });
    if (!photo) throw new RequestError("Fotoğraf bulunamadı.", 404);
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Content-Disposition", 'inline; filename="photo.jpg"');
    res.send(Buffer.from(photo.data));
  });
  return router;
}
