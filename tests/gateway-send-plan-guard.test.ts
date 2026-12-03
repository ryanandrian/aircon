import { describe, it, expect, vi, beforeEach } from "vitest";

// REGRESSION (2026-12-03) — kebocoran sesi WA untuk paket Basic (enum DB TRIAL).
//
// BUKTI LIVE: tiga tenant TRIAL (AC Depok Jaya, pt.jirly berkah teknik, PT
// KELUARGA UTAMA TEKNIK) memiliki sesi gateway yang tidak seharusnya ada —
// 7 job undangan staf tertahan di antrean gateway dan 3 entri sesi "qr"
// muncul di /health. Penyebab: `ownerSendInviteWa` memanggil `gatewaySend`
// TANPA melewati `waAutomationEligibility` (guard hanya ada di halaman
// Pengaturan WA dan invoice/kwitansi).
//
// YANG DIKUNCI TEST INI:
// 1. `gatewaySend` (jalur tenant) MENOLAK tenant Basic/TRIAL dengan
//    `planLocked:true` dan TIDAK memanggil gateway sama sekali.
// 2. Tenant berbayar (PROFESSIONAL) tetap lolos dan benar-benar mengirim.
// 3. `gatewaySendAs` TETAP transport murni: tidak mengevaluasi paket, sehingga
//    jalur platform (`lumite-platform`) tidak ikut terblokir. Inilah yang
//    membedakan batas "transport" vs "kebijakan tenant".
// 4. Kegagalan membaca entitas paket = fail-closed (jangan kirim lewat nomor
//    tenant bila hak paket tak dapat dibuktikan).

vi.mock("server-only", () => ({}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

vi.mock("@/lib/services/infra-config-service", () => ({
  getInfraConfig: vi.fn(async () => ({ waGatewayUrl: "https://gw.example.test" })),
  getInfraSecrets: vi.fn(async () => ({ gatewayKey: "test-key" })),
  isWaSendEnabled: vi.fn(async () => true),
}));

vi.mock("@/lib/wa/gateway", () => ({
  blockedSendReason: vi.fn(() => null),
}));

// State yang dikendalikan tiap test.
const state = {
  tenant: { plan: "PROFESSIONAL" } as { plan: string } | null,
  planConfig: null as { autoReminder: boolean } | null,
  throwOn: null as null | "tenant" | "planConfig",
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    tenant: {
      findUnique: vi.fn(async () => {
        if (state.throwOn === "tenant") throw new Error("db down");
        return state.tenant;
      }),
    },
    planConfig: {
      findUnique: vi.fn(async () => {
        if (state.throwOn === "planConfig") throw new Error("db down");
        return state.planConfig;
      }),
    },
  },
}));

import { gatewaySend, gatewaySendAs, PLATFORM_WA_SESSION } from "../src/lib/wa/gateway-relay";

function okReply(messageId = "job-1") {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ messageId }),
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  state.tenant = { plan: "PROFESSIONAL" };
  state.planConfig = { autoReminder: true };
  state.throwOn = null;
});

describe("guard entitlement paket pada gatewaySend", () => {
  it("TRIAL (autoReminder=false) ditolak planLocked dan gateway TIDAK dipanggil", async () => {
    state.tenant = { plan: "TRIAL" };
    state.planConfig = { autoReminder: false };

    const r = await gatewaySend("tenant-trial", "6281234567890", "undangan staf");

    expect(r.ok).toBe(false);
    expect(r.planLocked).toBe(true);
    expect(r.deferred).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("PROFESSIONAL lolos dan benar-benar mengirim", async () => {
    okReply("job-prof");

    const r = await gatewaySend("tenant-pro", "6281234567890", "halo");

    expect(r.ok).toBe(true);
    expect(r.messageId).toBe("job-prof");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("plan TANPA baris PlanConfig tetap lolos (pola additive, sama dgn cron reminder)", async () => {
    state.tenant = { plan: "LEGACY" };
    state.planConfig = null;
    okReply("job-legacy");

    const r = await gatewaySend("tenant-legacy", "6281234567890", "halo");

    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gagal baca entitas paket = fail-closed, tak ada request", async () => {
    state.throwOn = "tenant";

    const r = await gatewaySend("tenant-x", "6281234567890", "halo");

    expect(r.ok).toBe(false);
    expect(r.planLocked).toBeUndefined();
    expect(r.error).toContain("Tidak dapat memverifikasi");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gatewaySendAs tetap TRANSPORT MURNI: sesi platform tidak dievaluasi paket", async () => {
    // Meski state DB menunjuk tenant TRIAL, transport tidak boleh peduli.
    state.tenant = { plan: "TRIAL" };
    state.planConfig = { autoReminder: false };
    okReply("job-platform");

    const r = await gatewaySendAs(PLATFORM_WA_SESSION, "628111222333", "notifikasi platform");

    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
