/**
 * Kebijakan notifikasi platform untuk transisi sesi WA (D59).
 *
 * Praktik umum: beri tahu saat gagal/putus, jangan spam saat sudah pulih.
 * Owner yang baru scan QR tidak perlu chat "sudah tersambung" di WA.
 */
import "server-only";
import { prisma } from "@/lib/prisma";
import type { PlatformTemplateKey } from "@/lib/domain/platform-templates";

/** Min jarak antar pengingat putus ke owner (WA atau email) per tenant. */
export const WA_DISCONNECT_NOTIFY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const SESSION_TEMPLATES = new Set<PlatformTemplateKey>(["wa_connected", "wa_disconnected"]);

export function isWaSessionTemplate(key: string): boolean {
  return SESSION_TEMPLATES.has(key as PlatformTemplateKey);
}

const ACTIVE_ALERT_STATUSES = [
  "QUEUED",
  "SENDING",
  "SENT",
  "DELIVERED",
  "READ",
  "READ_CONFIRMED",
] as const;

/**
 * Sudah ada pengingat putus (terkirim atau masih antre) dalam jendela cooldown?
 */
export async function hasRecentDisconnectAlert(
  tenantId: string,
  withinMs = WA_DISCONNECT_NOTIFY_COOLDOWN_MS,
): Promise<boolean> {
  const since = new Date(Date.now() - withinMs);
  const row = await prisma.platformNotification.findFirst({
    where: {
      tenantId,
      templateKey: "wa_disconnected",
      status: { in: [...ACTIVE_ALERT_STATUSES] },
      OR: [
        { sentAt: { gte: since } },
        { sentAt: null, createdAt: { gte: since } },
      ],
    },
    select: { id: true },
  });
  return row != null;
}

/** Kanal untuk template transisi — `wa_connected` tidak ke WA (hanya ganggu). */
export function channelsForWaTransition(templateKey: "wa_connected" | "wa_disconnected"): ("WA" | "EMAIL")[] {
  if (templateKey === "wa_connected") return [];
  return ["WA", "EMAIL"];
}

/**
 * Antre usang saat sesi sudah tersambung: jangan kirim backlog putus/sambung.
 */
export async function suppressObsoleteWaSessionQueue(): Promise<number> {
  const tenants = await prisma.tenant.findMany({
    where: {
      platformNotifications: {
        some: {
          status: "QUEUED",
          templateKey: { in: ["wa_connected", "wa_disconnected"] },
        },
      },
    },
    select: { id: true, waSessionEpoch: true },
  });
  let total = 0;
  for (const t of tenants) {
    const connected = t.waSessionEpoch >= 2 && t.waSessionEpoch % 2 === 0;
    if (!connected) continue;
    const r = await prisma.platformNotification.updateMany({
      where: {
        tenantId: t.id,
        status: "QUEUED",
        templateKey: { in: ["wa_connected", "wa_disconnected"] },
      },
      data: {
        status: "SUPPRESSED",
        suppressedReason:
          "D59: sesi sudah tersambung; antrean putus/sambung tidak dikirim",
        sendingAt: null,
        leaseExpiresAt: null,
      },
    });
    total += r.count;
  }
  return total;
}

