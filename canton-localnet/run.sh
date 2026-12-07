#!/usr/bin/env bash
# Starts the Canton LocalNet, seeds the DepositToken contracts and prints the
# environment variables that switch the demo server's Canton path to live mode.
#
# Prerequisites: dpm (Daml SDK 3.5.x), a Canton 3.x release unpacked at
# $CANTON_HOME, Java 17+, jq.
set -euo pipefail
cd "$(dirname "$0")"
: "${CANTON_HOME:?set CANTON_HOME to an unpacked Canton 3.x release}"

echo "==> Building DARs"
(cd ../daml/deposit-token && dpm build)
(cd ../daml/deposit-token-tests && dpm build)

echo "==> Starting Canton (log: log/canton.log)"
mkdir -p log
rm -f parties.json setup-input.json setup-output.json branch-*.json
"$CANTON_HOME/bin/canton" daemon -c canton.conf --bootstrap bootstrap.canton --log-file-name log/canton.log &
CANTON_PID=$!
trap 'echo "Canton still running as PID $CANTON_PID (kill $CANTON_PID to stop)"' EXIT

for _ in $(seq 1 120); do
  [ -f setup-input.json ] && break
  sleep 2
done
[ -f setup-input.json ] || { echo "Canton bootstrap did not finish; see log/canton.log"; exit 1; }

TESTS_DAR=../daml/deposit-token-tests/.daml/dist/deposit-token-tests-0.1.0.dar

echo "==> Seeding IssuerConfig, SupplyState, HQ + first branch accounts and KYC"
dpm script --dar "$TESTS_DAR" --script-name DepositToken.Setup:setup \
  --ledger-host localhost --ledger-port 5011 \
  --input-file setup-input.json --output-file setup-output.json

for f in branch-*.json; do
  echo "==> Onboarding $f"
  dpm script --dar "$TESTS_DAR" --script-name DepositToken.Setup:onboardBranch \
    --ledger-host localhost --ledger-port 5011 --input-file "$f"
done

cat <<OUT

LocalNet is up. JSON Ledger API: http://localhost:7575 (no auth on LocalNet)

Start the demo with the Canton path live:
  CANTON_MODE=live \\
  CANTON_LEDGER_URL=http://localhost:7575 \\
  CANTON_USER_ID=demo-bank-relayer \\
  CANTON_PARTIES_FILE=$(pwd)/parties.json \\
  npm start
OUT
