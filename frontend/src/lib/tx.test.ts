import type { BuiltTx } from "@meshsdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { signOnPreprod, unconfirmedFailure } from "./tx";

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
    const built = { txHash: "ab".repeat(32), inputs: [], collateral: undefined };
    chainNow.mockResolvedValue(1000);
    get.mockRejectedValue(new Error("Request failed with status code 404"));
    await expect(unconfirmedFailure(built, 1001)).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
    await expect(unconfirmedFailure(built, 1000)).resolves.toBe("expired");

    get.mockRejectedValue(new Error("Request failed with status code 503"));
    await expect(unconfirmedFailure(built, 1000)).resolves.toBeNull();
    get.mockResolvedValue({ block_height: 42 });
    await expect(unconfirmedFailure(built, 1000)).resolves.toBeNull();
  });

  it("releases an unconfirmed review only when a different transaction spent an exact required input", async () => {
    const built = { txHash: "ab".repeat(32), inputs: [{ txHash: "bc".repeat(32), outputIndex: 1 }], collateral: undefined };
    get.mockResolvedValueOnce({ outputs: [{ output_index: 0, consumed_by_tx: "cd".repeat(32) }, { output_index: 1, consumed_by_tx: built.txHash }] });
    await expect(unconfirmedFailure(built)).resolves.toBeNull();
    expect(get).toHaveBeenCalledOnce();

    get.mockResolvedValueOnce({ outputs: [{ output_index: 1, consumed_by_tx: "cd".repeat(32) }] });
    get.mockRejectedValueOnce(new Error("Request failed with status code 404"));
    await expect(unconfirmedFailure(built)).resolves.toBe("input-spent");
  });
});
