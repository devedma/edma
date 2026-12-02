// Generates the THROWAWAY mnemonic of the local rehearsal and derives one key per role.
// Runs in a container (scripts/00-keys.sh). Writes into /secrets (git-ignored on the host):
//   mnemonic.txt   the phrase, marked THROWAWAY
//   keys.env       ROLE=0x<private key>            (never committed, never printed)
//   roles.env      ROLE_ADDRESS=0x<address>        (addresses only; the shape of .env.example)
//   sequencer.env, batcher.env, proposer.env, challenger.env
//                  one file per service, holding only that service's key (compose env_file)
//   jwt.hex        engine API secret shared by op-reth and op-node
// On a real launch none of this is used: the operator writes roles.env by hand with the Safe
// addresses and the addresses of the KMS-held keys, and no key ever reaches this repository.
const fs = require("fs");
const { ethers } = require("ethers");

// Derivation index of every role. Roles are separate accounts, as on a real launch.
const ROLES = [
  "L1_DEPLOYER",            // 0  op-deployer: bootstrap + apply. No power after the deployment.
  "L1_PROXY_ADMIN_OWNER",   // 1  real launch: Safe on Sepolia (upgrade authority; superchain ProxyAdmin owner)
  "SYSTEM_CONFIG_OWNER",    // 2  real launch: Safe on Sepolia
  "L1_GUARDIAN",            // 3  real launch: Guardian Safe on Sepolia (pause)
  "BATCHER",                // 4  hot key (KMS)
  "PROPOSER",               // 5  hot key (KMS)
  "CHALLENGER",             // 6  hot key (KMS)
  "SEQUENCER",              // 7  hot key (KMS): unsafe block signer = op-node p2p sequencer key
  "FEE_RECIPIENT",          // 8  recipient of the four fee vaults on L2
  "EDMA_DEPLOYER",          // 9  deploys the EDMA contracts on L2 and PoVMirror on L1
  "SAFE_OWNER_1",           // 10 owners of the 2-of-3 admin Safe on L2
  "SAFE_OWNER_2",           // 11
  "SAFE_OWNER_3",           // 12
  "EDMA_GUARDIAN",          // 13 pause-only key of the EDMA contracts
  "EDMA_TREASURY",          // 14
  "EDMA_OPERATOR",          // 15
  "RELAYER",                // 16 proves and finalizes exports on L1
  "TEST_USER",              // 17 smoke test: depositor
  "TEST_SUPPLIER",          // 18 smoke test: supplier of the trade order
  "ATTESTOR_TITLE",         // 19 smoke test: attestor admitted through the admin path
  "EDMA_REDEEMER",          // 20 USDvf redeemer (REDEEMER_ADDRESS): must not be the deployer or the operator's stand-in
  "KEEPER",                 // 21 revocation keeper: gas money on both chains, no role
  "ENERGY_PRODUCER",        // 22 smoke test: producer of the meter device (receives ETT and the CLE)
];
// Further throw-away accounts of the smoke test (the attestors of the energy flow and of the
// 16-attestor export) are derived from the same mnemonic at indexes 100 and up by smoke/lib.js.

const dir = "/secrets";
const force = process.argv.includes("--force");
if (fs.existsSync(`${dir}/mnemonic.txt`) && !force) {
  console.error("keys already exist in .secrets/ (use --force to replace them; a running rehearsal chain then becomes unusable)");
  process.exit(1);
}
const mnemonic = ethers.Mnemonic.fromEntropy(ethers.randomBytes(16));
const banner =
  "# THROWAWAY — generated locally for the EDMA testnet REHEARSAL on a local L1.\n" +
  "# Never fund any of these accounts on a public network. Never commit this file.\n";
let keys = banner, roles = banner.replace("Never commit this file.", "Addresses only (no key material).");
const seen = new Set();
const serviceEnv = { SEQUENCER: "OP_NODE_P2P_SEQUENCER_KEY", BATCHER: "OP_BATCHER_PRIVATE_KEY", PROPOSER: "OP_PROPOSER_PRIVATE_KEY", CHALLENGER: "OP_CHALLENGER_PRIVATE_KEY" };
ROLES.forEach((name, i) => {
  const w = ethers.HDNodeWallet.fromMnemonic(mnemonic, `m/44'/60'/0'/0/${i}`);
  if (seen.has(w.address)) throw new Error("duplicate address");
  seen.add(w.address);
  keys += `${name}=${w.privateKey}\n`;
  roles += `${name}_ADDRESS=${w.address}\n`;
  if (serviceEnv[name]) {
    fs.writeFileSync(`${dir}/${name.toLowerCase()}.env`, banner + `${serviceEnv[name]}=${w.privateKey.slice(2)}\n`, { mode: 0o600 });
  }
});
fs.writeFileSync(`${dir}/mnemonic.txt`, banner + mnemonic.phrase + "\n", { mode: 0o600 });
fs.writeFileSync(`${dir}/keys.env`, keys, { mode: 0o600 });
fs.writeFileSync(`${dir}/roles.env`, roles);
// 32 random bytes: engine API JWT shared by op-reth and op-node.
fs.writeFileSync(`${dir}/jwt.hex`, ethers.hexlify(ethers.randomBytes(32)).slice(2) + "\n", { mode: 0o600 });
console.log(`generated ${ROLES.length} role keys (throwaway); addresses:`);
console.log(roles.split("\n").filter((l) => l.includes("=")).map((l) => "  " + l).join("\n"));
