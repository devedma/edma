#!/bin/bash
# Step 0 — generate the THROWAWAY mnemonic and role keys of the rehearsal into .secrets/ (git-ignored).
# Real launch: skip this step; write .secrets/roles.env by hand from .env.example (addresses only).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
mkdir -p "$SECRETS_DIR"; chmod 700 "$SECRETS_DIR"
docker run --rm -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
  -v "$TESTNET_DIR/scripts":/s:ro -v "$SECRETS_DIR":/secrets "$NODE_IMAGE" node /s/keys.js "$@"
