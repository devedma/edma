require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config({ path: "../../.env" });

// OP Stack devnet pre-funded accounts (Hardhat mnemonic "test test...junk")
const DEVNET_ACCOUNTS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
];

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      evmVersion: "cancun",
    },
  },
  paths: {
    sources: "./src",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
  networks: {
    hardhat: {
      chainId: 741,
      allowUnlimitedContractSize: false,
      gas: "auto",
      gasPrice: "auto",
    },
    edma_devnet: {
      url: "http://127.0.0.1:9545",
      chainId: 741,
      accounts: DEVNET_ACCOUNTS,
    },
    edma_l1: {
      url: "http://127.0.0.1:8545",
      chainId: 900,
      accounts: DEVNET_ACCOUNTS,
    },
    // Public EDMA networks. RPC URL and deployer key come from the environment only; without the
    // key the network has no account and any transaction fails ("no signer configured").
    // script/Deploy.s.js applies its safety rails on these (see its header).
    edma_testnet: {
      url: process.env.EDMA_TESTNET_RPC_URL || "",
      accounts: process.env.EDMA_TESTNET_DEPLOYER_KEY ? [process.env.EDMA_TESTNET_DEPLOYER_KEY] : [],
      chainId: 7410,
    },
    edma_mainnet: {
      url: process.env.EDMA_MAINNET_RPC_URL || "",
      accounts: process.env.EDMA_MAINNET_DEPLOYER_KEY ? [process.env.EDMA_MAINNET_DEPLOYER_KEY] : [],
      chainId: 7411,
    },
    sepolia: {
      url: process.env.SEPOLIA_RPC_URL || "",
      accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
      chainId: 11155111,
    },
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
    currency: "USD",
    gasPrice: 21,
  },
};
