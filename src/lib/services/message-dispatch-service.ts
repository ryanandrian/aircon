/**
 * Message Dispatch — FLUSHER antrean WA: ambil MessageLog OUTBOUND status QUEUED,
 * kirim via shared gateway (gatewaySend), tandai SENT/FAILED + simpan gatewayMessageId.
 *
 * KENAPA pola ini: MessageLog = antrean durable (tahan crash, audit, retry). Baik reminder
 * (money loop) maupun dunning menulis MessageLog QUEUED; flusher tunggal ini mengirim
 * SEMUANYA lewat gateway. Idempoten: hanya proses QUEUED, langsung tandai hasil.
 * Aman-gagal per item: satu kegagalan tak menghentikan yang lain.
 */
import { prisma } from "@/lib/prisma";
import { gatewaySend, isGatewayConfigured } from "@/lib/wa/gateway-relay";
import { leaseExpiry, leaseMinutesFromEnv } from "@/lib/domain/queue-lease";

export async function flushQueuedMessages(limit = 100): Promise<{ configured: boolean; sent: number; failed: number; skipped: number; deferred: number; stale: number }> {
  if (!(await isGatewayConfigured())) {
    // Gateway belum dikonfigurasi → jangan sentuh antrean (biarkan QUEUED untuk dikirim nanti).
    return { configured: false, sent: 0, failed: 0, skipped: 0, deferred: 0, stale: 0 };
  }

  const queued = await prisma.messageLog.findMany({
    where: { direction: "OUTBOUND", status: "QUEUED", channel: "WA" },
    orderBy: { at: "asc" },
    take: limit,
  });

  // ── RECOVERY STALE SENDING (F3/G10) ──────────────────────────────────────────
  // Baris SENDING yang lease-nya kedaluwarsa = hasil kirim TIDAK pasti (proses
  // mati saat memanggil provider). Gateway tak menyediakan endpoint lookup job,
  // jadi hasil tak bisa dipastikan. Prudensi: tandai UNKNOWN, JANGAN kirim ulang
  // (duplikat ke pelanggan lebih buruk daripada pesan yang perlu ditinjau).
  const staleRows = await prisma.messageLog.findMany({
    where: {
      direction: "OUTBOUND",
      status: "SENDING",
      // Lease habis ATAU NULL (baris legacy dari sebelum kolom lease ada —
      // klaim oleh proses lama yang sudah tidak berjalan = hasil juga tak pasti).
      OR: [{ leaseExpiresAt: { lte: new Date() } }, { leaseExpiresAt: null }],
    },
    select: { id: true, tenantId: true },
    take: limit,
  });
  for (const s of staleRows) {
    await prisma.messageLog.update({
      where: { id: s.id },
      data: { status: "UNKNOWN", sendingAt: null, leaseExpiresAt: null },
    }).catch(() => {});
    console.error(`[dispatch] stale SENDING -> UNKNOWN message=${s.id} tenant=${s.tenantId} (hasil kirim tak pasti; perlu review operator, tidak dikirim ulang)`);
  }

  const stale = staleRows.length;
  let sent = 0, failed = 0, skipped = 0, deferred = 0;
  for (const m of queued) {
    if (!m.toPhone || !m.body) {
      await prisma.messageLog.update({ where: { id: m.id }, data: { status: "FAILED", sendingAt: null, leaseExpiresAt: null } }).catch(() => {});
      failed += 1;
      continue;
    }
    // Tandai SENDING dulu (cegah dobel kirim bila flusher tumpang tindih).
    const claim = await prisma.messageLog.updateMany({
      where: { id: m.id, status: "QUEUED" },
      data: {
        status: "SENDING",
        sendingAt: new Date(),
        leaseExpiresAt: leaseExpiry(new Date(), leaseMinutesFromEnv(process.env.MESSAGE_LEASE_MINUTES)),
      },
    });
    if (claim.count === 0) { skipped += 1; continue; } // sudah diklaim proses lain

    // IDENTITAS PER-PESAN, BUKAN ISI PESAN (fix 2026-10-25).
    //
    // Tanpa `idempotencyKey`, gateway menurunkan kunci dari ISI pesan
    // (`legacy:<externalId>:<toPhone>:<message>`) dan menyimpannya PERMANEN di
    // durable queue. Akibatnya pengingat dengan teks yang sama (mis. unit AC
    // sama, siklus perawatan berikutnya) ditolak 409 selamanya — pengingat
    // TIDAK PERNAH terkirim dua kali. Bukti live: job SENT 2 Okt 2026
    // (`1790968107708-174`) masih memblokir pesan identik pada 25 Okt.
    //
    // `m.id` = id baris MessageLog = identitas EVENT, unik per pengiriman.
    // Dengan begitu: (a) retry pesan yang sama tetap idempoten, (b) pengingat
    // untuk siklus berikutnya (baris MessageLog baru) tetap terkirim.
    const res = await gatewaySend(m.tenantId, m.toPhone, m.body, { idempotencyKey: `aircon:${m.id}` });
    if (res.ok) {
      await prisma.messageLog.update({
        where: { id: m.id },
        data: { status: "SENT", gatewayMessageId: res.messageId ?? null, sendingAt: null, leaseExpiresAt: null },
      }).catch(() => {});
      // Tandai reminder SENT BARU setelah pesan benar-benar terkirim (bug fix
      // 2026-10-28: menandai SENT saat antre membuat pengingat hilang permanen
      // bila gateway gagal). Relasi dijamin kode: reminder dibuat bersamaan
      // dengan MessageLog untuk customer+template yang sama.
      if (m.templateKey === "reminder" || m.templateKey === "reminder_multi") {
        // Relasi dijamin kode: reminder dibuat (SENT) bersamaan dengan MessageLog
        // untuk asset milik customer tsb. `RepeatReminder` tak punya
        // customerId; lewat `asset.customerId`.
        if (m.customerId) {
          const assets = await prisma.asset.findMany({
            where: { tenantId: m.tenantId, customerId: m.customerId },
            select: { id: true },
          });
          const assetIds = assets.map((a) => a.id);
          if (assetIds.length > 0) {
            await prisma.repeatReminder.updateMany({
              where: {
                tenantId: m.tenantId,
                assetId: { in: assetIds },
                status: "QUEUED",
              },
              data: { status: "SENT", sentAt: new Date() },
            }).catch(() => {});
          }
        }
      }
      sent += 1;
    } else if (res.deferred) {
      // TRANSIENT (kapasitas sesi penuh / tekanan memori / karantina sementara):
      // kembalikan ke antrean. Menandainya FAILED = pesan hilang permanen dan
      // pengingat tenant hilang tanpa jejak — bug 2026-10-25.
      await prisma.messageLog.update({ where: { id: m.id }, data: { status: "QUEUED", sendingAt: null, leaseExpiresAt: null } }).catch(() => {});
      deferred += 1;
      console.warn(`[dispatch] tahan message=${m.id} tenant=${m.tenantId} (${res.error}); menunggu slot`);
    } else if (res.planLocked) {
      // PAKET TIDAK BERHAK (Basic/TRIAL) — DITAHAN, bukan gagal.
      //
      // BUKAN kegagalan teknis dan BUKAN transient: mengulang tak akan pernah
      // berhasil selama paketnya tidak berubah. Juga JANGAN dikembalikan ke
      // QUEUED (akan berputar tiap tick, menyandera antrean). Status SUPPRESSED
      // + alasan = satu-satunya representasi jujur: tak ada percobaan kirim,
      // tak hilang diam-diam, terlihat operator (pola G28).
      //
      // Catatan penting: guard yang sama sudah mencegah pesan ini DIBUAT untuk
      // tenant TRIAL (gatewaySend menolak sebelum antre). Cabang ini adalah
      // jaring pengaman untuk baris yang terlanjur ADA saat paket diturunkan.
      await prisma.messageLog.update({
        where: { id: m.id },
        data: { status: "SUPPRESSED", suppressedReason: `paket tanpa otomasi WA: ${res.error ?? "tidak berhak"}`, sendingAt: null, leaseExpiresAt: null },
      }).catch(() => {});
      skipped += 1;
      console.warn(`[dispatch] tahan message=${m.id} tenant=${m.tenantId} (paket tanpa otomasi WA) — tidak dikirim ulang`);
    } else {
      await prisma.messageLog.update({ where: { id: m.id }, data: { status: "FAILED", sendingAt: null, leaseExpiresAt: null } }).catch(() => {});
      failed += 1;
      console.error(`[dispatch] gagal kirim message=${m.id} tenant=${m.tenantId}: ${res.error}`);
      // FALLBACK PUSH (G14): WA ke pelanggan gagal permanen → push ke owner
      // tenant supaya ia tahu pelanggan tak bisa dihubungi otomatis.
      try {
        const { pushFallbackForCustomerMessage } = await import("@/lib/services/push-fallback-service");
        const fb = await pushFallbackForCustomerMessage({
          tenantId: m.tenantId,
          customerLabel: m.toPhone || "pelanggan",
          templateKey: m.templateKey || "PESAN",
        });
        if (fb.sent > 0) console.info(`[dispatch] fallback push ke owner terkirim message=${m.id} sent=${fb.sent}`);
      } catch (fbErr) {
        console.error("[dispatch] fallback push gagal:", fbErr instanceof Error ? fbErr.message : fbErr);
      }
    }
  }
  return { configured: true, sent, failed, skipped, deferred, stale };
}
