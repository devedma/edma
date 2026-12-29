// The address of DEPLOYER_PRIVATE_KEY (scripts/lib.sh: key_address, in a container without
// network). With an expected address: exit 1 when the key is another one's. The key is never printed.
const { ethers } = require("ethers");
let address;
try { address = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY || "").address; } catch (_) { /* its message could quote the key */ }
if (!address) { console.error("not a private key (64 hex characters)"); process.exit(1); }
const expected = process.argv[2];
if (expected && expected.toLowerCase() !== address.toLowerCase()) { console.error(`the key belongs to ${address}, expected ${expected}`); process.exit(1); }
console.log(address);
