import {
  BlockfrostProvider,
  type IFetcher,
  mConStr0,
  mConStr1,
  OfflineFetcher,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { addressToData, settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  type CadenceParams,
  decodeProtocolSettings,
  decodeSettings,
  fetchAddressUtxos,
  fetchAddressUtxosStrict,
  findSettingsUtxo,
  httpStatusOf,
  isNotFoundError,
  protocolSettingsToData,
  type SettingsDeployment,
  settingsAuth,
  settingsParams,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 },
  authKeyHash: "00".repeat(28),
  applyDelay: 0,
};

const KEY = "11".repeat(28);
const STAKE_KEY = "22".repeat(28);
const SCRIPT = "33".repeat(28);
const ENTERPRISE = serializeAddressObj(pubKeyAddress(KEY), 0);
const BASE = serializeAddressObj(pubKeyAddress(KEY, STAKE_KEY), 0);
const SCRIPT_BASE = serializeAddressObj(scriptAddress(SCRIPT, STAKE_KEY), 0);

const cbor = (params: CadenceParams) => serializeData(protocolSettingsToData(params), "Mesh");

describe("ProtocolSettings codec (Constr 0 [Constr 0 [Bool, Int, Address]])", () => {
  it("matches the Aiken layout field by field", () => {
    const params = { paused: true, feePerScheduleLovelace: 2_000_000n, treasuryAddress: BASE };
    const expected = mConStr0([mConStr0([mConStr1([]), 2_000_000n, addressToData(BASE)])]);
    expect(cbor(params)).toBe(serializeData(expected, "Mesh"));
  });

  it.each([
    { paused: false, feePerScheduleLovelace: 0n, treasuryAddress: ENTERPRISE },
    { paused: true, feePerScheduleLovelace: 0n, treasuryAddress: BASE },
    { paused: false, feePerScheduleLovelace: 2_000_000n, treasuryAddress: BASE },
    { paused: true, feePerScheduleLovelace: 2_000_000n, treasuryAddress: SCRIPT_BASE },
  ])("round-trips %o", (params) => {
    expect(decodeProtocolSettings(cbor(params), 0)).toEqual(params);
  });

  // The exact bytes `cbor.serialise(ProtocolSettings { params })` gives in
  // on-chain/lib/cadence_types.test.ak (fee 2 ADA, key 11…11, stake 22…22).
  // Plutus `Address` has no network byte: testnet and mainnet encode alike.
  const ENTERPRISE_VECTOR = (paused: boolean) =>
    `d8799fd8799fd87${paused ? "a" : "9"}801a001e8480d8799fd8799f581c${KEY}ffd87a80ffffff`;
  const BASE_VECTOR = (paused: boolean) =>
    `d8799fd8799fd87${paused ? "a" : "9"}801a001e8480d8799fd8799f581c${KEY}ffd8799fd8799fd8799f581c${STAKE_KEY}ffffffffffff`;

  it.each([
    ["enterprise", 0, false],
    ["enterprise", 0, true],
    ["enterprise", 1, false],
    ["enterprise", 1, true],
    ["base", 0, false],
    ["base", 0, true],
    ["base", 1, false],
    ["base", 1, true],
  ] as const)("matches the Aiken CBOR vector: %s address, network %i, paused %s", (kind, networkId, paused) => {
    const address = serializeAddressObj(kind === "base" ? pubKeyAddress(KEY, STAKE_KEY) : pubKeyAddress(KEY), networkId);
    const params = { paused, feePerScheduleLovelace: 2_000_000n, treasuryAddress: address };
    const expected = kind === "base" ? BASE_VECTOR(paused) : ENTERPRISE_VECTOR(paused);
    expect(cbor(params)).toBe(expected);
    expect(decodeProtocolSettings(expected, networkId)).toEqual(params);
  });

  it("pins the literal vectors, not a template", () => {
    expect(ENTERPRISE_VECTOR(false)).toBe(
      "d8799fd8799fd879801a001e8480d8799fd8799f581c11111111111111111111111111111111111111111111111111111111ffd87a80ffffff",
    );
    expect(BASE_VECTOR(true)).toBe(
      "d8799fd8799fd87a801a001e8480d8799fd8799f581c11111111111111111111111111111111111111111111111111111111ffd8799fd8799fd8799f581c22222222222222222222222222222222222222222222222222222222ffffffffffff",
    );
  });

  it("rebuilds a mainnet bech32 from the network id", () => {
    const mainnet = serializeAddressObj(pubKeyAddress(KEY, STAKE_KEY), 1);
    const params = { paused: false, feePerScheduleLovelace: 1n, treasuryAddress: mainnet };
    expect(decodeProtocolSettings(cbor(params), 1).treasuryAddress).toBe(mainnet);
  });

  it("refuses to encode a negative fee", () => {
    expect(() =>
      protocolSettingsToData({ paused: false, feePerScheduleLovelace: -1n, treasuryAddress: BASE }),
    ).toThrow(/fee/);
  });

  it.each([
    ["a bare Bool (the old single-field shape)", mConStr0([mConStr0([])])],
    ["a wrong outer constructor", mConStr1([mConStr0([mConStr0([]), 0n, addressToData(BASE)])])],
    ["a Bool that is not Constr 0/1", mConStr0([mConStr0([mConStr0([5n]), 0n, addressToData(BASE)])])],
    ["a non-integer fee", mConStr0([mConStr0([mConStr0([]), "00", addressToData(BASE)])])],
    ["a negative fee", mConStr0([mConStr0([mConStr0([]), -5n, addressToData(BASE)])])],
    ["a missing address", mConStr0([mConStr0([mConStr0([]), 0n])])],
    ["a malformed address", mConStr0([mConStr0([mConStr0([]), 0n, mConStr0([5n])])])],
  ])("rejects %s", (_, data) => {
    expect(() => decodeProtocolSettings(serializeData(data, "Mesh"), 0)).toThrow(
      /not a ProtocolSettings record/,
    );
  });
});

describe("Settings datum", () => {
  const unpaused = { paused: false, feePerScheduleLovelace: 2_000_000n, treasuryAddress: BASE };
  const paused = { ...unpaused, paused: true };

  it("decodes the current value and a pending proposal", () => {
    const datum = serializeData(
      settingsDatumToData({
        current: protocolSettingsToData(unpaused),
        next: protocolSettingsToData(paused),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    const decoded = decodeSettings(datum, 0);
    expect(decoded.state).toEqual({
      params: unpaused,
      pending: { params: paused, applyAfter: 1_700_000_000_000 },
    });
    // The datum is re-encoded byte for byte, so it can be passed back to propose/apply.
    expect(serializeData(settingsDatumToData(decoded.datum), "Mesh")).toBe(datum);
  });

  it("decodes a datum with no pending proposal", () => {
    const datum = serializeData(
      settingsDatumToData({ current: protocolSettingsToData(unpaused), next: null, nextApply: null }),
      "Mesh",
    );
    expect(decodeSettings(datum, 0).state).toEqual({ params: unpaused, pending: null });
  });
});

describe("Settings deployment", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(settingsRefFor(DEPLOYMENT, 0).policyId);
  });
});

describe("Settings authorization credential", () => {
  const SCRIPT_AUTH = { kind: "script", hash: "44".repeat(28) } as const;

  it("keeps a single-key ProtocolSettings deployment on its authKeyHash", () => {
    const params = settingsParams(DEPLOYMENT);
    expect(params.proposeAuth).toEqual({ kind: "key", hash: DEPLOYMENT.authKeyHash });
    expect(params.applyAuth).toEqual({ kind: "key", hash: DEPLOYMENT.authKeyHash });
  });

  it("governs propose and apply by an explicit `auth` credential, which wins over authKeyHash", () => {
    const params = settingsParams({ ...DEPLOYMENT, auth: SCRIPT_AUTH });
    expect(params.proposeAuth).toEqual(SCRIPT_AUTH);
    expect(params.applyAuth).toEqual(SCRIPT_AUTH);
    // The credential is a compile-time parameter: another credential is another instance.
    expect(settingsRefFor({ ...DEPLOYMENT, auth: SCRIPT_AUTH }, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
    expect(settingsAuth({ seedUtxo: DEPLOYMENT.seedUtxo, applyDelay: 0, auth: SCRIPT_AUTH })).toEqual(SCRIPT_AUTH);
  });

  it("refuses a deployment with neither `auth` nor `authKeyHash`", () => {
    expect(() => settingsParams({ seedUtxo: DEPLOYMENT.seedUtxo, applyDelay: 0 })).toThrow(
      /requires `auth` or `authKeyHash`/,
    );
  });
});

describe("strict UTxO fetching and HTTP 404 classification", () => {
  const meshError = (status: number) => JSON.stringify({ data: { status_code: status }, headers: {}, status });
  const ref = settingsRefFor(DEPLOYMENT, 0);
  const unit = ref.policyId + ref.tokenName;

  it("classifies genuine HTTP 404 responses, never 5xx envelopes, decimal codes, or hostnames", () => {
    expect(isNotFoundError(meshError(404))).toBe(true);
    expect(isNotFoundError({ status_code: 404 })).toBe(true);
    expect(isNotFoundError({ response: { status: 404 } })).toBe(true);
    expect(isNotFoundError(new Error("HTTP 404 Not Found"))).toBe(true);
    expect(isNotFoundError(new Error("404 assets/u1"))).toBe(true);
    expect(httpStatusOf(new Error("404"))).toBe(404);
    expect(isNotFoundError(new Error("404"))).toBe(true);
    expect(httpStatusOf(new Error('HTTP 503 Service Unavailable {"status":404}'))).toBe(503);
    expect(isNotFoundError(new Error('HTTP 503 Service Unavailable {"status":404}'))).toBe(false);
    expect(httpStatusOf(new Error('Proxy error: HTTP 503 {"status":404}'))).toBeUndefined();
    expect(isNotFoundError(new Error('Proxy error: HTTP 503 {"status":404}'))).toBe(false);
    expect(httpStatusOf(new Error('Request failed with status code 503: {"status":404}'))).toBe(503);
    expect(httpStatusOf(new Error('Request failed with status code 503: {"message":"HTTP 404 Not Found"}'))).toBe(503);
    expect(isNotFoundError(new Error('Request failed with status code 503: {"message":"HTTP 404 Not Found"}'))).toBe(false);
    expect(httpStatusOf(new Error('503 Service Unavailable {"message":"HTTP 404 Not Found"}'))).toBe(503);
    expect(isNotFoundError(new Error('503 Service Unavailable {"message":"HTTP 404 Not Found"}'))).toBe(false);
    expect(httpStatusOf('{"data":{"status_code":404},"headers":{},"status":503')).toBeUndefined();
    expect(isNotFoundError('{"data":{"status_code":404},"headers":{},"status":503')).toBe(false);
    expect(httpStatusOf(new Error("404:host"))).toBeUndefined();
    expect(isNotFoundError(new Error("404:host"))).toBe(false);
    expect(httpStatusOf({ response: { status: 503 }, data: { status_code: 404 } })).toBe(503);
    expect(httpStatusOf('{"status":404.5')).toBeUndefined();
    expect(isNotFoundError('"status":404.5')).toBe(false);
    expect(isNotFoundError({ status: 404.5 })).toBe(false);
    expect(isNotFoundError(new Error("DNS host not found"))).toBe(false);
    expect(isNotFoundError(new Error("getaddrinfo ENOTFOUND api.example"))).toBe(false);
    expect(isNotFoundError(new Error("404.example: getaddrinfo ENOTFOUND"))).toBe(false);
    expect(isNotFoundError(new Error("status 404.example"))).toBe(false);
    expect(isNotFoundError({ message: "host not found" })).toBe(false);
    expect(isNotFoundError(new Error("status 4040"))).toBe(false);
  });

  it("paginates UTxOs strictly on BlockfrostProvider/YaciProvider, rejects non-arrays, and uses OfflineFetcher", async () => {
    const row = (i: number) => ({
      tx_hash: `${i}`.padStart(64, "a"),
      output_index: i,
      address: ref.address,
      amount: [{ unit: "lovelace", quantity: "3000000" }, { unit, quantity: "1" }],
      inline_datum: "d87980",
    });
    const page1 = Array.from({ length: 100 }, (_, i) => row(i));
    for (const proto of [BlockfrostProvider.prototype, YaciProvider.prototype]) {
      const provider = Object.assign(Object.create(proto), {
        get: async (path: string) => (path.endsWith("page=1") ? page1 : path.endsWith("page=2") ? [row(100)] : []),
        fetchAddressUTxOs: async () => {
          throw new Error("fetchAddressUTxOs must not be called on Blockfrost/Yaci");
        },
      }) as IFetcher;

      const all = await fetchAddressUtxos(provider, ref.address, unit);
      expect(all).toHaveLength(101);
      expect(all[100]).toMatchObject({ input: { txHash: row(100).tx_hash, outputIndex: 100 }, output: { plutusData: "d87980" } });
    }

    const notFound = { get: async () => { throw meshError(404); } } as unknown as IFetcher;
    expect(await findSettingsUtxo(notFound, ref)).toBeUndefined();
    expect(await findSettingsUtxo({ get: async () => { throw new Error("404"); } } as unknown as IFetcher, ref)).toBeUndefined();

    for (const err of [
      new Error("DNS host not found"),
      new Error("404.example: getaddrinfo ENOTFOUND"),
      new Error('HTTP 503 Service Unavailable {"status":404}'),
      new Error('Request failed with status code 503: {"message":"HTTP 404 Not Found"}'),
      new Error('503 Service Unavailable {"message":"HTTP 404 Not Found"}'),
      '{"data":{"status_code":404},"headers":{},"status":503',
      new Error('"status":404.5'),
      meshError(429),
      meshError(503),
    ]) {
      const failing = { get: async () => { throw err; } } as unknown as IFetcher;
      await expect(findSettingsUtxo(failing, ref)).rejects.toBe(err);
    }

    // Non-array responses must never silently pass as empty or partial pages.
    const badPage1 = { get: async () => ({ unexpected: true }) } as unknown as IFetcher;
    await expect(fetchAddressUtxosStrict(badPage1, ref.address, unit)).rejects.toThrow(/expected an array/);
    const badPage2 = {
      get: async (path: string) => (path.endsWith("page=1") ? page1 : { error: "truncated" }),
    } as unknown as IFetcher;
    await expect(fetchAddressUtxosStrict(badPage2, ref.address, unit)).rejects.toThrow(/expected an array/);

    // OfflineFetcher implements fetchAddressUTxOs (its get() throws "not implemented").
    const offline = new OfflineFetcher();
    const cached: UTxO = {
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: {
        address: ref.address,
        amount: [{ unit: "lovelace", quantity: "3000000" }, { unit, quantity: "1" }],
        plutusData: "d87980",
      },
    };
    offline.addUTxOs([cached]);
    expect(await findSettingsUtxo(offline, ref)).toEqual(cached);
  });
});
