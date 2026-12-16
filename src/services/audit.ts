import type { Prisma } from "../generated/prisma/client.js";

export type AuditTarget = "USER" | "UNIT" | "ENTRY";
/** Records who changed what in the activity log managers review on the admin page. */
export const audit = (tx: Prisma.TransactionClient, actorId: number, action: string, targetType: AuditTarget, targetId: string | number, details: Prisma.InputJsonObject = {}) =>
  tx.auditLog.create({ data: { actorId, action, targetType, targetId: String(targetId), details } });
