// Step 5b — the EDM on L1 when script/bridge/deploy-edm.js must be given one (L1_EDM_ADDRESS).
// LAUNCH: the TEST EDM of the public testnet (src/bridge/test/SepoliaTestEDM.sol, the behaviour of
// the live EDM); its constructor gives the whole supply and the ownership to the owner's L1 Safe
// (L1_PROXY_ADMIN_OWNER_ADDRESS), so the deployer holds nothing. A recorded token must have exactly
// the compiled code.
// FORK MODE of the rehearsal: the stand-in. In local mode (L1 chain 7409) script/bridge/deploy-edm.js deploys the
// stand-in itself with ALLOW_STANDIN_L1_EDM=1. In fork mode the L1 reports Sepolia's chain id
// (11155111) and script/bridge refuses a stand-in there whatever is set — as it must on the real
// Sepolia — so the rehearsal deploys the same contract (src/bridge/test/StandInL1EDM.sol, 500M to
// the deployer, NO burn function) itself. Both come from the artifact that scripts/docker-hardhat.sh
// --artifacts copied to /run/hh.
// Idempotent: the token is recorded in /run/edma/l1-edm.json before its transaction is waited for.
const fs = require("fs");
const { ethers, LAUNCH, context, send, waitFor, readJson, writeJson } = require("./lib");

const NAME = LAUNCH ? "SepoliaTestEDM" : "StandInL1EDM";
const ARTIFACT = `/run/hh/artifacts/src/bridge/test/${NAME}.sol/${NAME}.json`;
const OUT = "/run/edma/l1-edm.json";

async function main() {
  const c = await context();
  if (!fs.existsSync(ARTIFACT)) throw new Error(`no artifact ${ARTIFACT}: run scripts/docker-hardhat.sh --only src/bridge/test/${NAME}.sol --out .run/hh --artifacts -- compile`);
  const a = readJson(ARTIFACT);
  const holder = c.address(LAUNCH ? "L1_PROXY_ADMIN_OWNER" : "EDMA_DEPLOYER");
  const supply = ethers.parseUnits("500000000", 18);

  let record = fs.existsSync(OUT) ? readJson(OUT) : null;
  if (record && (await c.l1.getCode(record.address)) === "0x") {
    // Not mined yet, or never: wait for a transaction the L1 still knows, forget one it does not.
    if (await c.l1.getTransaction(record.deployTx)) await waitFor(`${NAME} (tx ${record.deployTx})`, async () => (await c.l1.getCode(record.address)) !== "0x", { timeout: 900, every: 5 });
    else record = null;
  }
  if (record) console.log(`     · ${NAME} already at ${record.address}`);
  else {
    const factory = new ethers.ContractFactory(a.abi, a.bytecode, c.wallet("EDMA_DEPLOYER", c.l1));
    const contract = await factory.deploy(LAUNCH ? holder : supply);
    record = { contract: NAME, address: await contract.getAddress(), l1ChainId: c.l1ChainId, deployTx: contract.deploymentTransaction().hash, holder };
    writeJson(OUT, record);
    const receipt = await send(`deploy ${NAME} (500,000,000 to ${holder}) on L1`, Promise.resolve(contract.deploymentTransaction()));
    writeJson(OUT, { ...record, gasUsed: receipt.gasUsed.toString() });
  }

  const token = new ethers.Contract(record.address, a.abi, c.l1);
  if (Number(await token.decimals()) !== 18) throw new Error(`${NAME} does not read back as 18 decimals`);
  if (LAUNCH) {
    if ((await c.l1.getCode(record.address)) !== a.deployedBytecode) throw new Error(`the contract at ${record.address} is not the compiled ${NAME}`);
    if ((await token.owner()) !== holder) console.log(`     ! owner is ${await token.owner()}, not ${holder} (moved since the deployment?)`);
  } else if ((await token.totalSupply()) !== supply) throw new Error("the stand-in does not read back as 500M");
  console.log(`     ✓ L1 EDM ${record.address}: "${await token.name()}" / ${await token.symbol()}, supply ${ethers.formatUnits(await token.totalSupply(), 18)}, given to ${holder}`);
}

main().catch((e) => { console.error(`\n✗ l1-edm failed: ${e.message}`); process.exit(1); });
