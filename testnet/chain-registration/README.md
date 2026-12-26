# Chain registration (`ethereum-lists/chains`)

Prepared entries for the registry behind chainid.network / chainlist. **Nothing here has been
submitted; no pull request was opened.** A human submits it (H12 of the migration plan) from a
company GitHub account, once the public RPC answers.

| file | target path in `ethereum-lists/chains` | chain |
| --- | --- | --- |
| `eip155-7410.json` | `_data/chains/eip155-7410.json` | EDMA Testnet, chain id 7410, parent `eip155-11155111` (Sepolia) |
| `eip155-7411.json` | `_data/chains/eip155-7411.json` | EDMA, chain id 7411, parent `eip155-1` (Ethereum) |

The file name is the CAIP-2 id plus `.json`. Field set and order follow the repository's README
example and the current entries of two OP Stack testnets (`eip155-84532.json` Base Sepolia,
`eip155-11155420.json` OP Sepolia), all read from the `master` branch on 2026-12-01.

## Checked on 2026-12-01

- `_data/chains/eip155-7410.json` and `eip155-7411.json` do not exist on `master` (HTTP 404).
- GitHub search for open pull requests in the repository mentioning 7410 or 7411: 0 results each
  (unauthenticated search API; look again on the day of submission, the first merged PR gets the id).
- No entry of `https://chainid.network/chains_mini.json` (2,913 chains) has a `name` containing
  "edma" or a `shortName` starting with "edma". `name` and `shortName` must be unique.

## Before submitting

1. Replace every `REPLACE-WITH-…​.invalid` host: RPC (HTTPS and WSS), explorer, bridge, project site.
   `check.sh` fails while one is left. The registry's CI requests the RPC; submit only when it answers
   `eth_chainId` = `0x1cf2` (7410) / `0x1cf3` (7411).
2. `name` / `shortName` are proposals (`EDMA Testnet` / `edma-testnet`, `EDMA` / `edma`): a brand decision.
3. Testnet currency is named "Sepolia Ether" (as Base Sepolia and OP Sepolia do); `slip44: 1` marks a
   testnet. The mainnet entry has no `slip44` (as `eip155-8453.json`, Base).
4. No `icon` is set. An icon needs a JSON in `_data/icons/<name>.json` pointing at an IPFS CID that
   resolves with `ipfs get` (not only through a gateway), below 250 kB; add `"icon": "<name>"` to
   the chain and, if wanted, to the explorer.
5. `faucets` is empty; add the faucet URL if one is run.
6. In a checkout of `ethereum-lists/chains`: copy the file to `_data/chains/`, run `./gradlew run`
   (must end `BUILD SUCCESSFUL`) and `npx prettier --write _data/*/*.json` (their `.prettierrc.json`:
   2 spaces, no semicolons, double quotes). One pull request per chain.
7. Register 7410 first, as soon as the testnet RPC is public. Do not submit 7411 before mainnet has
   a public RPC: an entry whose RPC does not answer fails CI.

## Local check

```bash
bash testnet/chain-registration/check.sh            # structure, ids, parents; lists the placeholders left
bash testnet/chain-registration/check.sh --final    # also fails while a placeholder is left
```
