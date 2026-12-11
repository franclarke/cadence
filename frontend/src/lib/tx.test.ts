import type { BuiltTx } from "@meshsdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expiredAndUnconfirmed, signOnPreprod } from "./tx";

const { get, chainNow } = vi.hoisted(() => ({ get: vi.fn(), chainNow: vi.fn() }));
vi.mock("./chain", () => ({ provider: { get }, chainNow }));

beforeEach(() => {
  vi.resetAllMocks();
});

describe("Preprod transaction review", () => {
  it("does not prompt the wallet when review becomes stale during the input check", async () => {
    const sign = vi.fn();
    const built = { inputs: [{ txHash: "ab".repeat(32), outputIndex: 0 }], sign } as unknown as BuiltTx;
    get.mockResolvedValue({ outputs: [{ output_index: 0, consumed_by_tx: null }] });
    const checkReview = () => {
      expect(get).toHaveBeenCalledOnce();
      throw new Error("review changed");
    };

    await expect(signOnPreprod(built, checkReview)).rejects.toThrow("review changed");
    expect(sign).not.toHaveBeenCalled();
  });

  it("checks the chain tip and then requires a transaction lookup returning 404", async () => {
    chainNow.mockResolvedValue(1000);
    get.mockRejectedValue(new Error("Request failed with status code 404"));
    await expect(expiredAndUnconfirmed("ab".repeat(32), 1001)).resolves.toBe(false);
    expect(get).not.toHaveBeenCalled();
    await expect(expiredAndUnconfirmed("ab".repeat(32), 1000)).resolves.toBe(true);

    get.mockRejectedValue(new Error("Request failed with status code 503"));
    await expect(expiredAndUnconfirmed("ab".repeat(32), 1000)).resolves.toBe(false);
    get.mockResolvedValue({ block_height: 42 });
    await expect(expiredAndUnconfirmed("ab".repeat(32), 1000)).resolves.toBe(false);
  });
});
