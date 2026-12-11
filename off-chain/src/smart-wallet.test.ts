import {
  BlockfrostProvider,
  type IFetcher,
  mConStr0,
  OfflineFetcher,
  pubKeyAddress,
  resolveNativeScriptHash,
  serializeAddressObj,
  serializeData,
  serializeRewardAddress,
  withdrawal,
} from "@meshsdk/core";
import { settingsDatumToData, walletConfigToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeWalletConfig,
  DEFAULT_MAX_FEE,
  findWalletUtxo,
  governanceAuthorizerParts,
  isStakeScriptRegistered,
  launchSmartWallet,
  quorumGovernanceCredential,
  quorumGovernanceScript,
  registerGovernanceScript,
  quorumAuthHash,
  quorumAuthorizerParts,
  quorumAuthScript,
  registerQuorumAuthParts,
  type SmartWalletDeployment,
  smartWalletScripts,
  WALLET_TOKEN_NAME,
  walletConfigRef,
} from "./smart-wallet.js";

const DEPLOYMENT: SmartWalletDeployment = {
  config: { seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 }, authKeyHash: "aa".repeat(28), applyDelay: 0 },
  seedUtxo: { txHash: "11".repeat(32), outputIndex: 1 },
  walletTokenName: WALLET_TOKEN_NAME,
  admin: { kind: "key", hash: "aa".repeat(28) },
  maxFee: DEFAULT_MAX_FEE,
};

const SETTINGS_NAME = "73657474696e6773"; // "settings"

describe("quorum_auth", () => {
  it("matches the hash `aiken blueprint apply` gives for (ee…ee, \"settings\")", () => {
    // aiken blueprint apply -m quorum_auth -v quorum_auth 581cee…ee, then 4873657474696e6773
    expect(quorumAuthHash({ policyId: "ee".repeat(28), tokenName: SETTINGS_NAME })).toBe(
      "9cf891f26b19fd6548979b85babfbfc8bf201e8baea0c4616283effb",
    );
  });

  it("is bound to one WalletConfig", () => {
    const a = quorumAuthHash({ policyId: "ee".repeat(28), tokenName: SETTINGS_NAME });
    const b = quorumAuthHash({ policyId: "ef".repeat(28), tokenName: SETTINGS_NAME });
    expect(a).not.toBe(b);
  });

  it("registers through a Conway certificate witnessed by its publish handler", () => {
    const part = registerQuorumAuthParts(quorumAuthScript({ policyId: "ee".repeat(28), tokenName: SETTINGS_NAME }));
    expect(part).toMatchObject({ kind: "certificate" });
  });

  it("authorizes with a withdraw-0, the WalletConfig reference input and one signer per member", async () => {
    const { configRef } = smartWalletScripts(DEPLOYMENT, 0);
    const configRow = {
      tx_hash: "22".repeat(32),
      output_index: 0,
      address: configRef.address,
      amount: [{ unit: "lovelace", quantity: "3000000" }, { unit: configRef.policyId + configRef.tokenName, quantity: "1" }],
      inline_datum: "d87980",
    };
    const fetcher = Object.assign(Object.create(BlockfrostProvider.prototype), {
      get: async () => [configRow],
      fetchAddressUTxOs: async () => {
        throw new Error("fetchAddressUTxOs must not be used");
      },
    }) as never;
    const quorumScript = quorumAuthScript(configRef);
    const { authorizer, extraParts } = await quorumAuthorizerParts({
      fetcher,
      configRef,
      quorumScript,
      signers: ["aa".repeat(28), "bb".repeat(28)],
    });
    expect(authorizer).toEqual({ scriptCbor: quorumScript.code, redeemer: mConStr0([]) });
    expect(extraParts.map((p) => (p as { kind: string }).kind)).toEqual(["referenceInput", "guard", "guard"]);

    const empty = { get: async () => [] } as never;
    await expect(quorumAuthorizerParts({ fetcher: empty, configRef, quorumScript, signers: [] })).rejects.toThrow(
      /WalletConfig settings not found/,
    );
  });
});

describe("Smart Wallet scripts", () => {
  it("exposes quorum_auth, never fee_cap, as the Cadence credential", () => {
    const s = smartWalletScripts(DEPLOYMENT, 0);
    expect(s.credential).toEqual({ kind: "script", hash: s.quorumAuthHash });
    expect(s.credential.hash).not.toBe(s.feeCapHash);
    expect(s.quorumAuthHash).toBe(quorumAuthHash(s.configRef));
    expect(s.feeCapHash).toMatch(/^[0-9a-f]{56}$/);
    expect(s.walletHash).not.toBe(s.feeCapHash);
    expect(s.walletAddress.startsWith("addr_test1w")).toBe(true);
    expect(s.configRef.tokenName).toBe(SETTINGS_NAME);
  });

  it("pins fee_cap to one wallet and one cap, and quorum_auth to the config only", () => {
    const base = smartWalletScripts(DEPLOYMENT, 0);
    const otherSeed = smartWalletScripts({ ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 2 } }, 0);
    const otherCap = smartWalletScripts({ ...DEPLOYMENT, maxFee: DEFAULT_MAX_FEE + 1 }, 0);
    const otherConfig = smartWalletScripts(
      { ...DEPLOYMENT, config: { ...DEPLOYMENT.config, seedUtxo: { ...DEPLOYMENT.config.seedUtxo, outputIndex: 3 } } },
      0,
    );
    expect(otherSeed.walletHash).not.toBe(base.walletHash);
    expect(otherSeed.feeCapHash).not.toBe(base.feeCapHash);
    expect(otherCap.walletHash).toBe(base.walletHash);
    expect(otherCap.feeCapHash).not.toBe(base.feeCapHash);
    expect(otherSeed.quorumAuthHash).toBe(base.quorumAuthHash);
    expect(otherConfig.quorumAuthHash).not.toBe(base.quorumAuthHash);
  });
});

// ------------------------------------------------- M-of-N governance (High #1)

const M1 = "11".repeat(28);
const M2 = "22".repeat(28);
const M3 = "33".repeat(28);
const CONFIG = { members: [M3, M1, M2], threshold: 2 };

const meshError = (status: number) => JSON.stringify({ data: { status_code: status }, headers: {}, status });

describe("quorum governance native script", () => {
  it("is atLeast(threshold) over the sorted, de-duplicated member keys", () => {
    expect(quorumGovernanceScript({ members: [M3, M1, M2, M1], threshold: 2 })).toEqual({
      type: "atLeast",
      required: 2,
      scripts: [M1, M2, M3].map((keyHash) => ({ type: "sig", keyHash })),
    });
  });

  it("is deterministic: member order does not change the credential", () => {
    const a = quorumGovernanceCredential({ members: [M1, M2, M3], threshold: 2 });
    const b = quorumGovernanceCredential({ members: [M3, M2, M1, M2], threshold: 2 });
    expect(a).toEqual(b);
    expect(a).toEqual({ kind: "script", hash: resolveNativeScriptHash(quorumGovernanceScript(CONFIG)) });
    expect(quorumGovernanceCredential({ ...CONFIG, threshold: 3 }).hash).not.toBe(a.hash);
  });

  it.each([
    ["an upper-case member", { members: ["Ab".repeat(28), M2], threshold: 1 }, /56 lowercase hex/],
    ["a short member", { members: ["11".repeat(27), M2], threshold: 1 }, /56 lowercase hex/],
    ["threshold 0", { members: [M1, M2], threshold: 0 }, /threshold/],
    ["a threshold above the distinct members", { members: [M1, M1, M2], threshold: 3 }, /threshold/],
    ["a fractional threshold", { members: [M1, M2], threshold: 1.5 }, /threshold/],
  ])("rejects %s", (_, config, error) => {
    expect(() => quorumGovernanceScript(config)).toThrow(error);
  });
});

describe("governanceAuthorizerParts", () => {
  it("wires the native withdraw-0 manually plus one required signer per distinct signer", () => {
    const { authorizer, extraParts } = governanceAuthorizerParts(CONFIG, [M1, M2, M1]);
    expect(authorizer).toEqual({ manual: true });
    const kinds = extraParts.map((p) => (p as { kind: string }).kind);
    expect(kinds).toEqual(["withdrawal", "guard", "guard"]);
  });

  it.each([
    ["fewer than threshold members", [M1]],
    ["a non-member counted towards the threshold", [M1, "44".repeat(28)]],
    ["a duplicated member counted twice", [M1, M1]],
    ["a malformed signer", [M1, "zz".repeat(28)]],
  ])("refuses %s", (_, signers) => {
    expect(() => governanceAuthorizerParts(CONFIG, signers)).toThrow(/signer|threshold|member/i);
  });

  it("builds the parts anyway with force (to prove the ledger rejects it)", () => {
    const { extraParts } = governanceAuthorizerParts(CONFIG, [M1], { force: true });
    expect(extraParts.map((p) => (p as { kind: string }).kind)).toEqual(["withdrawal", "guard"]);
  });
});

describe("isStakeScriptRegistered", () => {
  const HASH = "55".repeat(28);
  const path = `accounts/${serializeRewardAddress(HASH, true, 0)}`;
  const historyPath = `${path}/registrations?count=1&order=desc`;
  const fetcher = (answer: (p: string) => unknown) => {
    const seen: string[] = [];
    return {
      seen,
      fetcher: {
        get: async (p: string) => {
          seen.push(p);
          return answer(p);
        },
      } as unknown as IFetcher,
    };
  };

  it("uses the latest registration event even when Demeter reports an inactive account", async () => {
    const on = fetcher((p) => (p === path ? { active: false } : [{ action: "registered" }]));
    expect(await isStakeScriptRegistered(on.fetcher, HASH, 0)).toBe(true);
    expect(on.seen).toEqual([path, historyPath]);
    const off = fetcher((p) => (p === path ? { active: true } : [{ action: "deregistered" }]));
    expect(await isStakeScriptRegistered(off.fetcher, HASH, 0)).toBe(false);
  });

  it("uses the account flag when the indexer lacks the registration endpoint", async () => {
    const legacy = fetcher((p) => {
      if (p === path) return { active: true };
      throw meshError(404);
    });
    expect(await isStakeScriptRegistered(legacy.fetcher, HASH, 0)).toBe(true);
  });

  it("reports indexer failures and malformed registration responses", async () => {
    const bad = fetcher((p) => (p === path ? { active: false } : [{ action: "unknown" }]));
    await expect(isStakeScriptRegistered(bad.fetcher, HASH, 0)).rejects.toThrow(/registration history/);
    const rateLimited = fetcher((p) => {
      if (p === path) return { active: false };
      throw meshError(429);
    });
    await expect(isStakeScriptRegistered(rateLimited.fetcher, HASH, 0)).rejects.toBe(meshError(429));
  });

  it("is undefined when the API omits `active` (Yaci Store)", async () => {
    const yaci = { stake_address: "stake_test1…", controlled_amount: 0, withdrawable_amount: 0, pool_id: null };
    expect(await isStakeScriptRegistered(fetcher(() => yaci).fetcher, HASH, 0)).toBeUndefined();
  });

  it("is false on a 404 (an account never seen)", async () => {
    expect(
      await isStakeScriptRegistered(fetcher(() => {
        throw meshError(404);
      }).fetcher, HASH, 0),
    ).toBe(false);
  });

  it.each([429, 500, 503])("rethrows a %i instead of guessing", async (status) => {
    await expect(
      isStakeScriptRegistered(fetcher(() => {
        throw meshError(status);
      }).fetcher, HASH, 0),
    ).rejects.toBe(meshError(status));
  });

  it("rethrows transport errors whose message contains `not found`", async () => {
    for (const err of [new Error("DNS host not found"), new Error("getaddrinfo ENOTFOUND api.example")]) {
      await expect(
        isStakeScriptRegistered(fetcher(() => { throw err; }).fetcher, HASH, 0),
      ).rejects.toBe(err);
    }
  });
});

describe("registerGovernanceScript", () => {
  it("builds nothing when the governance script is already registered", async () => {
    const provider = { get: async (p: string) => (p.includes("/registrations?") ? [] : { active: true }) } as never;
    const result = await registerGovernanceScript({
      provider,
      wallet: {} as never,
      network: "preprod",
      config: CONFIG,
      signers: [M1, M2],
    });
    expect(result).toEqual({
      built: null,
      script: quorumGovernanceScript(CONFIG),
      credential: quorumGovernanceCredential(CONFIG),
      alreadyRegistered: true,
    });
  });
});

describe("launchSmartWallet under a governance credential", () => {
  const govCred = quorumGovernanceCredential(CONFIG);
  const governedConfig = { ...DEPLOYMENT.config, authKeyHash: undefined, auth: govCred };

  it("refuses to fall back to the payer's key when the WalletConfig is governed by a script", async () => {
    await expect(
      launchSmartWallet({ provider: {} as never, wallet: {} as never, network: "preprod", config: governedConfig }),
    ).rejects.toThrow(/governance/);
    await expect(
      launchSmartWallet({ provider: {} as never, wallet: {} as never, network: "preprod", config: governedConfig, extraParts: [] }),
    ).rejects.toThrow(/governance/);
  });

  it("refuses an explicit admin whose kind or hash differs from the governed WalletConfig credential", async () => {
    for (const badAdmin of [
      { kind: "key" as const, hash: M1 },
      { kind: "key" as const, hash: govCred.hash },
      { kind: "script" as const, hash: M2 },
    ]) {
      await expect(
        launchSmartWallet({
          provider: {} as never,
          wallet: {} as never,
          network: "preprod",
          config: governedConfig,
          admin: badAdmin,
          adminAuthorizer: { manual: true },
        }),
      ).rejects.toThrow(/must match/);
    }
  });

  it("accepts extraParts-only for a governed WalletConfig without governance or adminAuthorizer", async () => {
    const addr = serializeAddressObj(pubKeyAddress(M1), 0);
    const seedUtxo = {
      input: { txHash: "11".repeat(32), outputIndex: 0 },
      output: { address: addr, amount: [{ unit: "lovelace", quantity: "10000000" }] },
    };
    // Verify we get past walletMintParts(admin, authorizer) and isStakeScriptRegistered
    // cleanly right into TxBuilder's fetchProtocolParameters.
    let checkedStake = false;
    const mockProvider = {
      get: async (p: string) => {
        checkedStake = true;
        return p.includes("/registrations?") ? [] : { active: true };
      },
      fetchProtocolParameters: async () => { throw new Error("REACHED_BUILDER_BUILD"); },
    } as never;
    const mockWallet = {
      getUtxos: async () => [seedUtxo],
      getChangeAddress: async () => addr,
      getCollateral: async () => [seedUtxo],
    } as never;
    await expect(
      launchSmartWallet({
        provider: mockProvider,
        wallet: mockWallet,
        network: "preprod",
        config: governedConfig,
        extraParts: [withdrawal.native({ script: quorumGovernanceScript(CONFIG), amount: 0n })],
      }),
    ).rejects.toThrow(/REACHED_BUILDER_BUILD/);
    expect(checkedStake).toBe(true);
  });

  it("rethrows an explicit governance credential mismatch against explicit admin", async () => {
    const addr = serializeAddressObj(pubKeyAddress(M1), 0);
    const seedUtxo = {
      input: { txHash: "11".repeat(32), outputIndex: 0 },
      output: { address: addr, amount: [{ unit: "lovelace", quantity: "10000000" }] },
    };
    const mockWallet = {
      getUtxos: async () => [seedUtxo],
      getChangeAddress: async () => addr,
      getCollateral: async () => [seedUtxo],
    } as never;
    for (const badAdmin of [
      { kind: "key" as const, hash: govCred.hash },
      { kind: "script" as const, hash: M2 },
    ]) {
      await expect(
        launchSmartWallet({
          provider: {} as never,
          wallet: mockWallet,
          network: "preprod",
          config: DEPLOYMENT.config,
          admin: badAdmin,
          governance: { config: CONFIG, signers: [M1, M2] },
        }),
      ).rejects.toThrow(/governance.*does not match/);
    }
  });

  it("derives scripts for a WalletConfig governed by the M-of-N credential", () => {
    const governed = smartWalletScripts(
      {
        ...DEPLOYMENT,
        config: { seedUtxo: DEPLOYMENT.config.seedUtxo, applyDelay: 0, auth: govCred },
        admin: govCred,
      },
      0,
    );
    expect(governed.configRef.policyId).not.toBe(smartWalletScripts(DEPLOYMENT, 0).configRef.policyId);
  });

  it("findWalletUtxo ignores 404, propagates DNS/5xx on BlockfrostProvider, and works with OfflineFetcher", async () => {
    const scripts = smartWalletScripts(DEPLOYMENT, 0);
    const notFound = { get: async () => { throw meshError(404); } } as unknown as IFetcher;
    expect(await findWalletUtxo(notFound, scripts)).toBeUndefined();
    for (const err of [
      new Error("DNS host not found"),
      new Error("404.example: getaddrinfo ENOTFOUND"),
      meshError(500),
    ]) {
      const failing = Object.assign(Object.create(BlockfrostProvider.prototype), {
        get: async () => { throw err; },
        fetchAddressUTxOs: async () => { throw new Error("fetchAddressUTxOs must not be used"); },
      }) as unknown as IFetcher;
      await expect(findWalletUtxo(failing, scripts)).rejects.toBe(err);
    }

    const offline = new OfflineFetcher();
    const cached = {
      input: { txHash: "bb".repeat(32), outputIndex: 0 },
      output: {
        address: scripts.walletAddress,
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: scripts.walletHash + scripts.walletTokenName, quantity: "1" },
        ],
      },
    };
    offline.addUTxOs([cached]);
    expect(await findWalletUtxo(offline, scripts)).toEqual(cached);
  });
});

describe("decodeWalletConfig", () => {
  const config = { members: ["aa".repeat(28), "bb".repeat(28), "cc".repeat(28)], threshold: 2 };
  const datum = (current: Parameters<typeof settingsDatumToData>[0]["current"]) =>
    serializeData(settingsDatumToData({ current, next: null, nextApply: null }), "Mesh");

  it("reads members and threshold back from the settings datum launchWalletConfig writes", () => {
    expect(decodeWalletConfig(datum(walletConfigToData(config)))).toEqual(config);
  });

  it("rejects a datum that is not a WalletConfig", () => {
    expect(() => decodeWalletConfig(datum(mConStr0([1n])))).toThrow(/WalletConfig/);
    expect(() => decodeWalletConfig(serializeData(mConStr0([]), "Mesh"))).toThrow(/WalletConfig/);
  });

  it("locates the WalletConfig instance exactly as smartWalletScripts does", () => {
    expect(walletConfigRef(DEPLOYMENT.config, 0)).toEqual(smartWalletScripts(DEPLOYMENT, 0).configRef);
  });
});
