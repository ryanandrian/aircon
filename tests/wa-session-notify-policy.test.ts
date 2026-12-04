import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { findFirst, findMany, updateMany } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findMany: vi.fn(),
  updateMany: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    platformNotification: { findFirst, updateMany },
    tenant: { findMany },
  },
}));

import {
  hasRecentDisconnectAlert,
  channelsForWaTransition,
  suppressObsoleteWaSessionQueue,
} from "../src/lib/services/wa-session-notify-policy";

describe("wa-session-notify-policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("wa_connected tidak memakai kanal WA", () => {
    expect(channelsForWaTransition("wa_connected")).toEqual([]);
    expect(channelsForWaTransition("wa_disconnected")).toEqual(["WA", "EMAIL"]);
  });

  it("cooldown: true bila ada baris pengingat putus aktif", async () => {
    findFirst.mockResolvedValue({ id: "x" });
    await expect(hasRecentDisconnectAlert("t1")).resolves.toBe(true);
  });

  it("suppressObsolete: tenant tersambung → QUEUED jadi SUPPRESSED", async () => {
    findMany.mockResolvedValue([{ id: "t1", waSessionEpoch: 28 }]);
    updateMany.mockResolvedValue({ count: 5 });
    const n = await suppressObsoleteWaSessionQueue();
    expect(n).toBe(5);
    expect(updateMany).toHaveBeenCalled();
  });
});

