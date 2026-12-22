#!/usr/bin/env bash

set -euo pipefail

: "${TEST_TYPE:?TEST_TYPE is required}"
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${TARGET_ACCOUNT_GROUP:?TARGET_ACCOUNT_GROUP is required}"

case "$TEST_TYPE" in
  component|sandbox|e2e|component-then-e2e) ;;
  *) echo "Invalid test type: $TEST_TYPE" >&2; exit 1 ;;
esac

pr_number=
case "$TARGET_ENVIRONMENT" in
  main) ;;
  pr*) pr_number="${TARGET_ENVIRONMENT#pr}" ;;
  *) pr_number="$TARGET_ENVIRONMENT" ;;
esac

run_e2e=true
if [[ "$TEST_TYPE" != component && -n "$pr_number" ]]; then
  labels=$(gh pr view "$pr_number" --repo NHSDigital/nhs-notify-supplier-api --json labels --jq '.labels[].name')
  if ! grep -Fxq 'deploy-proxy' <<< "$labels"; then
    if [[ "$TEST_TYPE" != component-then-e2e ]]; then
      echo "Skipping $TEST_TYPE tests: PR #$pr_number does not have the deploy-proxy label"
      exit 0
    fi
    echo "Skipping e2e tests: PR #$pr_number does not have the deploy-proxy label"
    run_e2e=false
  fi
fi

if [[ "$TEST_TYPE" == sandbox ]]; then
  if [[ "$TARGET_ENVIRONMENT" == pr* ]]; then
    export SUPPLIER_API_URL_SANDBOX="https://internal-dev-sandbox.api.service.nhs.uk/nhs-notify-supplier-PR-${TARGET_ENVIRONMENT#pr}"
  else
    export SUPPLIER_API_URL_SANDBOX="https://internal-dev-sandbox.api.service.nhs.uk/nhs-notify-supplier"
  fi
fi

# component-then-e2e runs both suites in this job, one after the other, because they share
# supplier1 state in the same environment. e2e still runs if component fails, so both results
# are reported, and the script fails if either suite failed.
component_status=0
if [[ "$TEST_TYPE" == component-then-e2e ]]; then
  make test-component || component_status=$?
  [[ "$run_e2e" == true ]] || exit "$component_status"
elif [[ "$TEST_TYPE" != e2e ]]; then
  make "test-$TEST_TYPE"
  exit
fi

: "${DEV_E2E_KEYS_PRIVATE:?DEV_E2E_KEYS_PRIVATE is required}"
: "${DEV_E2E_KEYS_APIM_STATUS:?DEV_E2E_KEYS_APIM_STATUS is required}"
export MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES=none
mise --locked install python uv
mise exec uv -- mise --locked install poetry
python_bin=$(mise --locked which python)
poetry_bin=$(mise --locked which poetry)
export PATH="${python_bin%/*}:${poetry_bin%/*}:$PATH"
(cd tests/e2e-tests && poetry install)

private_key=$(mktemp)
trap 'rm -f "$private_key"' EXIT
printf '%s\n' "$DEV_E2E_KEYS_PRIVATE" > "$private_key"
chmod 600 "$private_key"

export API_ENVIRONMENT=internal-dev
export PROXY_NAME=nhs-notify-supplier--internal-dev--nhs-notify-supplier
if [[ -z "$pr_number" ]]; then
  : "${DEV_E2E_KEYS_APIM_MAIN:?DEV_E2E_KEYS_APIM_MAIN is required}"
  export NON_PROD_API_KEY="$DEV_E2E_KEYS_APIM_MAIN"
  export NON_PROD_SECONDARY_API_KEY="${DEV_E2E_KEYS_APIM_MAIN_SECONDARY-}"
  if [[ -z "$NON_PROD_SECONDARY_API_KEY" ]]; then
    echo "::warning::The main secondary API key was not supplied; secondary-supplier tests may fail" >&2
  fi
else
  : "${DEV_E2E_KEYS_APIM_PR:?DEV_E2E_KEYS_APIM_PR is required}"
  : "${DEV_E2E_KEYS_APIM_PR_SECONDARY:?DEV_E2E_KEYS_APIM_PR_SECONDARY is required}"
  export PROXY_NAME="${PROXY_NAME}-PR-${pr_number}"
  export NON_PROD_API_KEY="$DEV_E2E_KEYS_APIM_PR"
  export NON_PROD_SECONDARY_API_KEY="$DEV_E2E_KEYS_APIM_PR_SECONDARY"
fi
export STATUS_ENDPOINT_API_KEY="$DEV_E2E_KEYS_APIM_STATUS"
export NON_PROD_PRIVATE_KEY="$private_key"
export PR_NUMBER="$pr_number"
make .internal-dev-test
exit "$component_status"
