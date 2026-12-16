import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import sharp from "sharp";
import ExcelJS from "exceljs";
import { createPrismaClient } from "../../src/database.js";
import { createApp } from "../../src/app.js";
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL must point to a disposable database.");
const secret = "entry-edits-integration-secret-".repeat(2);

async function fixture() {
  const db = createPrismaClient(url), tag = randomUUID().slice(0, 8);
  const roles = ["WORKER", "WORKER", "SUPERVISOR"] as const, users: number[] = [];
  for (const [index, role] of roles.entries()) users.push((await db.user.create({ data: { name: `Editor ${index}`, email: `editor-${index}-${tag}@example.com`, role, password: "unused" } })).id);
  const app = createApp(db, secret), auth = users.map(id => `Bearer ${jwt.sign({ id }, secret, { expiresIn: "1h" })}`);
  const as = (who: number) => ({
    get: (path: string) => request(app).get(path).set("Authorization", auth[who]!),
    post: (path: string, body: object = {}) => request(app).post(path).set("Authorization", auth[who]!).send(body),
    patch: (path: string, body: object) => request(app).patch(path).set("Authorization", auth[who]!).send(body),
    upload: (path: string, count: number) => {
      let call = request(app).post(path).set("Authorization", auth[who]!);
      for (let i = 0; i < count; i++) call = call.attach("photos", image, { filename: `p${i}.png`, contentType: "image/png" });
      return call;
    }
  });
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: "green" } }).png().toBuffer();
  const cleanup = async () => {
    await db.auditLog.deleteMany({ where: { actorId: { in: users } } });
    await db.handoverRead.deleteMany({ where: { userId: { in: users } } });
    await db.operationEntry.deleteMany({ where: { authorId: { in: users } } });
    await db.shift.deleteMany({ where: { userId: { in: users } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  };
  return { db, users, author: as(0), other: as(1), supervisor: as(2), cleanup };
}

test("ending a shift stores an optional handover note that the next summary, history and export show", async () => {
  const f = await fixture();
  try {
    await f.author.post("/shifts/start").expect(201);
    for (const handoverNote of [42, "x".repeat(2001), "bad\0note"]) await f.author.post("/shifts/end", { handoverNote }).expect(400, { error: "HANDOVER_NOTE_INVALID" });
    const before = (await f.other.get("/operations/summary").expect(200)).body;
    const note = `GT2 vibration rose after 03:00; keep an eye on bearing 4. ${randomUUID()}`;
    const ended = await f.author.post("/shifts/end", { handoverNote: `  ${note}  ` }).expect(200);
    assert.equal(ended.body.shift.handoverNote, note);

    const after = (await f.other.get("/operations/summary").expect(200)).body;
    assert.ok(after.revision > before.revision, "a new note invalidates older acknowledgements");
    const shown = after.handoverNotes.find((item: any) => item.id === ended.body.shift.id);
    assert.equal(shown.handoverNote, note); assert.equal(shown.user.name, "Editor 0");

    // Ending without a note stores nothing and does not change the summary revision.
    await f.other.post("/shifts/start").expect(201);
    await f.other.post("/shifts/end", {}).expect(200);
    assert.equal((await f.other.get("/operations/summary")).body.revision, after.revision);

    const own = await f.author.get("/shifts?page=1").expect(200);
    assert.equal(own.body.items[0].handoverNote, note);
    const file = await f.author.get("/shifts/export").buffer(true).parse((res, done) => { const parts: Buffer[] = []; res.on("data", (c: Buffer) => parts.push(c)); res.on("end", () => done(null, Buffer.concat(parts))); }).expect(200);
    const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(file.body);
    const sheet = workbook.worksheets[0]!;
    assert.equal(sheet.getRow(1).getCell(10).value, "Devir notu");
    assert.equal(sheet.getRow(sheet.rowCount).getCell(10).value, note);
  } finally { await f.cleanup(); }
});

test("records can be corrected by their author or a supervisor, with version checks and an audit trail", async () => {
  const f = await fixture();
  try {
    const created = await f.author.post("/operations/entries", { kind: "TASK", title: "GT1 oil leak", description: "Small leak at the pump", equipmentCode: "GT1" }).expect(201);
    const path = `/operations/entries/${created.body.id}`;
    assert.equal(created.body.editVersion, 0); assert.equal(created.body.editedAt, null);
    const edit = (body: object) => ({ title: "GT1 oil leak", description: "Small leak at the pump", priority: "NORMAL", equipmentCode: "GT1", version: 0, ...body });

    for (const body of [edit({ version: -1 }), edit({ priority: "URGENT" }), edit({ title: "" }), edit({ kind: "NOTE" }), edit({ authorId: 1 })]) await f.author.patch(path, body).expect(400);
    await f.author.patch(path, edit({ equipmentCode: "NOPE" })).expect(400);
    await f.other.patch(path, edit({ title: "Hijacked" })).expect(403, { error: "ENTRY_EDIT_FORBIDDEN" });
    await f.author.patch("/operations/entries/999999999", edit({})).expect(404);

    const revision = (await f.author.get("/operations/summary")).body.revision;
    const same = await f.author.patch(path, edit({})).expect(200);
    assert.equal(same.body.editVersion, 0, "an unchanged form is not an edit");
    assert.equal((await f.author.get("/operations/summary")).body.revision, revision);

    const fixed = await f.author.patch(path, edit({ title: "GT2 oil leak", equipmentCode: "GT2", priority: "HIGH" })).expect(200);
    assert.equal(fixed.body.title, "GT2 oil leak"); assert.equal(fixed.body.equipmentCode, "GT2"); assert.equal(fixed.body.priority, "HIGH");
    assert.equal(fixed.body.editVersion, 1); assert.equal(fixed.body.editedBy.id, f.users[0]); assert.ok(fixed.body.editedAt);
    assert.ok((await f.author.get("/operations/summary")).body.revision > revision);

    // A stale form (version 0) cannot overwrite the newer edit; a supervisor may edit someone else's record.
    await f.supervisor.patch(path, edit({ description: "Stale" })).expect(409, { error: "ENTRY_CHANGED" });
    const supervised = await f.supervisor.patch(path, edit({ title: "GT2 oil leak", equipmentCode: "GT2", priority: "HIGH", description: "Leak at pump seal", version: 1 })).expect(200);
    assert.equal(supervised.body.editedBy.id, f.users[2]);

    const log = await f.db.auditLog.findMany({ where: { targetType: "ENTRY", targetId: String(created.body.id) }, orderBy: { id: "asc" } });
    assert.deepEqual(log.map(item => item.action), ["ENTRY_EDITED", "ENTRY_EDITED"]);
    assert.deepEqual((log[0]!.details as any).fields.sort(), ["equipmentCode", "priority", "title"]);
    assert.equal((log[0]!.details as any).before.title, "GT1 oil leak");

    await f.author.post(`${path}/close`, { closeNote: "Done" }).expect(200);
    await f.author.patch(path, edit({ version: 2 })).expect(409, { error: "ENTRY_CLOSED" });
  } finally { await f.cleanup(); }
});

test("closed work can be reopened with a reason by its closer or a supervisor", async () => {
  const f = await fixture();
  try {
    const created = await f.author.post("/operations/entries", { kind: "VALVE", title: "V-12 closed for maintenance", description: "Isolation for pump swap", equipmentCode: "ST" }).expect(201);
    const path = `/operations/entries/${created.body.id}`;
    await f.author.post(`${path}/reopen`, { reason: "Not closed yet" }).expect(409, { error: "ENTRY_NOT_CLOSED" });
    await f.author.post(`${path}/close`, { closeNote: "Pump swapped" }).expect(200);

    await f.other.post(`${path}/reopen`, { reason: "I disagree" }).expect(403, { error: "ENTRY_REOPEN_FORBIDDEN" });
    for (const body of [{}, { reason: " " }, { reason: "x".repeat(1001) }, { reason: "ok", closedAt: null }]) await f.author.post(`${path}/reopen`, body).expect(400);
    const reopened = await f.author.post(`${path}/reopen`, { reason: "Seal still weeping" }).expect(200);
    assert.equal(reopened.body.closedAt, null); assert.equal(reopened.body.closeNote, null);

    const notes = await f.other.get(`${path}/updates`).expect(200);
    assert.equal(notes.body.items[0].body, "↺ Seal still weeping"); assert.equal(notes.body.canWrite, true);
    const log = await f.db.auditLog.findFirstOrThrow({ where: { action: "ENTRY_REOPENED", targetId: String(created.body.id) } });
    assert.equal((log.details as any).closeNote, "Pump swapped");

    // Closed again by someone else: the original author is no longer its closer, a supervisor still may reopen.
    await f.other.post(`${path}/close`, { closeNote: "Really done" }).expect(200);
    await f.author.post(`${path}/reopen`, { reason: "Again" }).expect(403);
    await f.supervisor.post(`${path}/reopen`, { reason: "Inspection found a crack" }).expect(200);

    const note = await f.author.post("/operations/entries", { kind: "NOTE", title: "Weather", description: "Storm expected" }).expect(201);
    await f.supervisor.post(`/operations/entries/${note.body.id}/reopen`, { reason: "x" }).expect(409);
  } finally { await f.cleanup(); }
});

test("photos can be added to open work later, up to six per record", async () => {
  const f = await fixture();
  try {
    const created = await f.author.post("/operations/entries", { kind: "ATTENTION", title: "Cable tray", description: "Loose cover" }).expect(201);
    const path = `/operations/entries/${created.body.id}/photos`;
    await f.other.post(path, { photos: [] }).expect(400, { error: "PHOTO_REQUIRED" });
    const first = await f.other.upload(path, 3).expect(201);
    assert.equal(first.body.photos.length, 3);
    await f.other.upload(path, 3).expect(201);
    await f.other.upload(path, 1).expect(400, { error: "PHOTO_LIMIT" });
    await f.author.post(`/operations/entries/${created.body.id}/close`, {}).expect(200);
    const closed = await f.author.post("/operations/entries", { kind: "TASK", title: "Closed", description: "Closed" }).expect(201);
    await f.author.post(`/operations/entries/${closed.body.id}/close`, {}).expect(200);
    await f.author.upload(`/operations/entries/${closed.body.id}/photos`, 1).expect(409, { error: "ENTRY_CLOSED" });
  } finally { await f.cleanup(); }
});
