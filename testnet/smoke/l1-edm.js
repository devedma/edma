// Step 5b, FORK MODE ONLY — the stand-in EDM on the rehearsal's L1 (the real EDM on Ethereum is
// not in this repository). In local mode (L1 chain 7409) script/bridge/deploy-edm.js deploys the
// stand-in itself with ALLOW_STANDIN_L1_EDM=1. In fork mode the L1 reports Sepolia's chain id
// (11155111) and script/bridge refuses a stand-in there whatever is set — as it must on the real
// Sepolia — so the rehearsal deploys the same contract (src/bridge/test/StandInL1EDM.sol, 500M to
// the deployer, NO burn function) itself, from the artifact that scripts/docker-hardhat.sh
// --artifacts copied to /run/hh, and passes it as L1_EDM_ADDRESS. Real launch: no stand-in at
// all; L1_EDM_ADDRESS is the real EDM on Sepolia.
// Idempotent: a stand-in recorded in /run/edma/l1-edm.json that still has code is kept.
const fs = require("fs");
const { ethers, context, send, writeJson } = require("./lib");

const ARTIFACT = "/run/hh/artifacts/src/bridge/test/StandInL1EDM.sol/StandInL1EDM.json";
const OUT = "/run/edma/l1-edm.json";

async function main() {
  const c = await context();
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if ((await c.l1.getCode(prev.address)) !== "0x") {
      console.log(`     · stand-in L1 EDM already at ${prev.address}`);
      return;
    }
  }
  if (!fs.existsSync(ARTIFACT)) throw new Error(`no artifact ${ARTIFACT}: run scripts/docker-hardhat.sh --only src --out .run/hh --artifacts -- compile`);
  const a = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));
  const deployer = c.wallet("EDMA_DEPLOYER", c.l1);
  const supply = ethers.parseUnits("500000000", 18);
  const factory = new ethers.ContractFactory(a.abi, a.bytecode, deployer);
  const contract = await factory.deploy(supply);
  const receipt = await send("deploy StandInL1EDM (500,000,000 EDM to the EDMA deployer) on L1", Promise.resolve(contract.deploymentTransaction()));
  const address = await contract.getAddress();
  const token = new ethers.Contract(address, ["function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"], c.l1);
  if (Number(await token.decimals()) !== 18 || (await token.totalSupply()) !== supply) throw new Error("the stand-in does not read back as 18 decimals / 500M");
  writeJson(OUT, { address, l1ChainId: c.l1ChainId, deployTx: receipt.hash, gasUsed: receipt.gasUsed.toString(), holder: c.address("EDMA_DEPLOYER") });
  console.log(`     ✓ stand-in L1 EDM ${address}`);
}

main().catch((e) => { console.error(`\n✗ l1-edm failed: ${e.message}`); process.exit(1); });
