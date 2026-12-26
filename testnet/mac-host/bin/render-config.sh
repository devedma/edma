#!/bin/bash
# Render the generated, NON-secret configuration of the Mac host into EDMA_HOME/state:
#   prometheus.yml   targets of this project, public URLs of config/host.env, Alertmanager only
#                    when the profile `alerts` is on
#   public/          the directory the status host serves (status.json is written by health.sh)
# Run by bin/compose.sh before the first `up`, and by bin/edma after a profile change.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
mkdir -p "$EDMA_STATE_DIR/public"; chmod 700 "$EDMA_STATE_DIR"

for v in PUBLIC_RPC_URL PUBLIC_EXPLORER_HOST; do
  printf '%s' "${!v}" | grep -Eq '^[A-Za-z0-9:/._-]+$' || die "$v has characters that do not belong in a URL or host name"
done
if profile_on alerts; then
  alerting='alerting:\n  alertmanagers:\n    - static_configs:\n        - targets: ["alertmanager:9093"]'
else
  alerting='# alerting: off (profile "alerts" not enabled; bin/health.sh --notify warns on this Mac)'
fi
case "$EDMA_TUNNEL" in stub) tunnel="tunnel-stub:2000" ;; *) tunnel="cloudflared:2000" ;; esac
# Without a real tunnel the public names lead nowhere (and probing them would send DNS queries
# for them to the internet): the "public" probes then go to the edges inside the project.
if [ "$EDMA_TUNNEL" != real ]; then PUBLIC_RPC_URL="http://rpc-edge:8080"; PUBLIC_EXPLORER_HOST="proxy"; fi

tmp="$EDMA_STATE_DIR/prometheus.yml.tmp"
sed -e "s|@PUBLIC_RPC_URL@|$PUBLIC_RPC_URL|g" -e "s|https://@PUBLIC_EXPLORER_HOST@|$( [ "$EDMA_TUNNEL" = real ] && echo https || echo http )://$PUBLIC_EXPLORER_HOST|g" \
    -e "s|@TUNNEL_TARGET@|$tunnel|g" \
    "$MAC_DIR/monitoring/prometheus.yml.template" | awk -v a="$alerting" '{ if ($0 == "@ALERTING@") { gsub(/\\n/, "\n", a); print a } else print }' > "$tmp"
if grep -q '@[A-Z_]*@' "$tmp"; then die "prometheus.yml: placeholder left unrendered"; fi
mv "$tmp" "$EDMA_STATE_DIR/prometheus.yml"
echo "rendered $EDMA_STATE_DIR/prometheus.yml (tunnel target $tunnel)"
