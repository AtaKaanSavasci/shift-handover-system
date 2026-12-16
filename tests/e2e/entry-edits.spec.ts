import { navigate } from "./navigation.js";
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { createPrismaClient } from "../../src/database.js";
import { hashPassword } from "../../src/password.js";
const db = createPrismaClient(process.env.TEST_DATABASE_URL);
const suffix = randomUUID();
const password = "entry-edit-test-password";
const emails = [`edit-author-${suffix}@example.com`, `edit-other-${suffix}@example.com`];
const users: number[] = [];
const title = `Fan-3 check ${suffix.slice(0, 6)}`;
test.beforeAll(async () => {
  const hash = await hashPassword(password);
  for (const [index, email] of emails.entries()) users.push((await db.user.create({ data: { name: index ? "Ece Kaya" : "Deniz Yılmaz", email, password: hash } })).id);
  await db.operationEntry.create({ data: { authorId: users[0]!, kind: "TASK", title, description: "Gearbox serviced; check oil and rotation.", equipmentCode: "ST" } });
});
test.afterAll(async () => {
  await db.auditLog.deleteMany({ where: { actorId: { in: users } } });
  await db.operationEntry.deleteMany({ where: { authorId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.$disconnect();
});
async function login(page: Page, email: string) {
  await page.goto("/app/");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.locator("#login-button").click();
  await navigate(page, "handover");
}

test("authors edit, add photos, close and reopen their work; other operators cannot edit it", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await login(page, emails[0]!);
  const card = page.locator("#board-entries .entry-card").filter({ hasText: title });
  await expect(card).toHaveCount(1);

  await card.locator("[data-edit-for]").click();
  await expect(page.locator("#edit-dialog")).toBeVisible();
  await page.locator("#edit-entry-title").fill(`${title} (urgent)`);
  await page.locator("#edit-entry-priority").selectOption("HIGH");
  await page.locator("#edit-save").click();
  await expect(page.locator("#edit-dialog")).toBeHidden();
  const edited = page.locator("#board-entries .entry-card").filter({ hasText: `${title} (urgent)` });
  await expect(edited.locator(".entry-edited")).toContainText("Deniz Yılmaz düzenledi");
  await expect(edited.locator(".priority-high")).toBeVisible();

  const image = await sharp({ create: { width: 40, height: 30, channels: 3, background: "orange" } }).png().toBuffer();
  await edited.locator("input[type=file]").setInputFiles({ name: "fan.png", mimeType: "image/png", buffer: image });
  await expect(edited.getByRole("button", { name: "Fotoğraf 1", exact: true })).toBeVisible();

  await edited.getByRole("button", { name: "Kaydı kapat", exact: true }).click();
  await page.locator("#close-note").fill("Fan running");
  await page.locator("#close-save").click();
  await expect(edited).toHaveCount(0);

  await navigate(page, "history");
  const closed = page.locator("#operation-entries .entry-card").filter({ hasText: `${title} (urgent)` });
  await expect(closed.locator("[data-edit-for]")).toHaveCount(0);
  await closed.locator("[data-reopen-for]").click();
  await page.locator("#reopen-save").click();
  await expect(page.locator("#reopen-dialog")).toBeVisible(); // the reason is required
  await page.locator("#reopen-reason").fill("Fan tripped again");
  await page.locator("#reopen-save").click();
  await expect(page.locator("#reopen-dialog")).toBeHidden();

  await navigate(page, "handover");
  await expect(edited.locator(".latest-update")).toContainText("↺ Fan tripped again");

  await page.locator("#logout").click();
  await login(page, emails[1]!);
  await expect(edited).toHaveCount(1);
  await expect(edited.locator("[data-edit-for]")).toHaveCount(0);
  await expect(edited.locator("[data-add-photos-for]")).toHaveCount(1);
  expect(errors).toEqual([]);
});
