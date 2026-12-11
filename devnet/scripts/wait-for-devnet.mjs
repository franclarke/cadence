import { setTimeout as delay } from "node:timers/promises";

const [indexerUrl, adminUrl] = process.argv.slice(2);
const blockUrl = `${indexerUrl.replace(/\/+$/, "")}/blocks/latest`;
const adminBase = `${adminUrl.replace(/\/+$/, "")}/local-cluster/api`;
const deadline = Date.now() + 150_000;
// This devnet address has an all-zero key hash, so the probe does not fund a test wallet.
const probeAddress = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

let firstHeight;
let chainReady = false;
let lastFaucet = "no response";
console.log("Waiting for the devnet node, indexer and faucet (up to 150s) ...");

while (Date.now() < deadline) {
  try {
    if (!chainReady) {
      const [blockResponse, tipResponse] = await Promise.all([
        fetch(blockUrl, { signal: AbortSignal.timeout(5000) }),
        fetch(`${adminBase}/admin/devnet/tip`, { signal: AbortSignal.timeout(5000) }),
      ]);
      if (blockResponse.ok && tipResponse.ok) {
        const [block, { tips }] = await Promise.all([blockResponse.json(), tipResponse.json()]);
        const tip = tips?.find((value) => value.nodeName === "node-1");
        if (Number.isInteger(tip?.blockNumber) && tip.blockNumber >= 0 && Number.isInteger(block.height)) {
          firstHeight ??= tip.blockNumber;
          chainReady = tip.blockNumber > firstHeight && block.height >= firstHeight;
        }
      }
    }

    if (chainReady) {
      const response = await fetch(`${adminBase}/addresses/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: probeAddress, adaAmount: 2 }),
        signal: AbortSignal.timeout(20_000),
      });
      if (response.ok) process.exit(0);
      lastFaucet = `HTTP ${response.status}`;
    }
  } catch (error) {
    if (chainReady) lastFaucet = String(error);
  }
  await delay(3000);
}

console.error(chainReady
  ? `Timed out waiting for the devnet faucet (${lastFaucet}).`
  : "Timed out waiting for the devnet node and indexer.");
process.exitCode = 1;
