Files read by `../alertmanager.yml` (`url_file`). Never committed (see `.gitignore` here): one
line each, the URL only, mode 0400, owned by the user the container runs as.

- `critical_webhook_url` — pager / incident webhook for severity=critical
- `warning_webhook_url` — team chat webhook for everything

For a local run without receivers point `ALERTMANAGER_SECRETS_DIR` at a scratch directory whose two
files hold `http://127.0.0.1:9/discard` (nothing listens there; notifications fail and are logged).
