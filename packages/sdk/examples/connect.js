"use strict";
// Example (integration guide, "Reading data: SDK, events, indexing"): build the SDK clients from
// a deployment's address file, deployments/<network>/addresses.json.
//
// Run against the local devnet, from the repository root, once @edma/sdk is resolvable (see the
// guide: the SDK is not published to a package registry; install it from packages/sdk):
//   EDMA_RPC_URL=http://localhost:9545 node packages/sdk/examples/connect.js devnet
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const {
  EdmaClient,
  GateClient,
  RegistryClient,
  EnergyClient,
  ExporterClient,
  closedLoopFromDeployment,
} = require("@edma/sdk");

// #region load-deployment
/** The parsed address file of a deployment. */
function loadDeployment(repoRoot, network) {
  const file = path.join(repoRoot, "deployments", network, "addresses.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Clients for one deployment. Built on a provider they are read-only; pass a signer to send
 * transactions. Refuses an RPC endpoint of another chain than the address file's.
 */
async function connect(deployment, providerOrUrl, signer) {
  const provider = typeof providerOrUrl === "string" ? new ethers.JsonRpcProvider(providerOrUrl) : providerOrUrl;
  const { chainId } = await provider.getNetwork();
  if (chainId !== BigInt(deployment.chainId)) {
    throw new Error(`the RPC endpoint is chain ${chainId}; the address file is for chain ${deployment.chainId}`);
  }
  const runner = signer ?? provider;
  const has = (name) => Boolean(deployment.contracts && deployment.contracts[name]);
  return {
    provider,
    trade: EdmaClient.fromDeployment(deployment, runner), // TradeSettlement, EDSD (USDvf), FeeRouter
    gate: GateClient.fromDeployment(deployment, runner), // PoVGate: records, revocation, pause
    registry: RegistryClient.fromDeployment(deployment, runner), // PoVRegistry
    energy: has("EnergyApplication") ? EnergyClient.fromDeployment(deployment, runner) : null,
    exporter: has("PoVExporter") ? ExporterClient.fromDeployment(deployment, runner) : null,
    closedLoop: closedLoopFromDeployment(deployment), // as deployed; the chain is the authority
  };
}
// #endregion load-deployment

async function main() {
  const network = process.argv[2] || "devnet";
  const rpc = process.env.EDMA_RPC_URL || "http://localhost:9545";
  const deployment = loadDeployment(path.resolve(__dirname, "..", "..", ".."), network);
  const c = await connect(deployment, rpc);
  console.log({
    chainId: deployment.chainId,
    tradeApp: await c.trade.appId(),
    gatePaused: await c.gate.paused(),
    usdvfTransfersOpen: await c.trade.transfersOpen(),
  });
}

module.exports = { loadDeployment, connect };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
