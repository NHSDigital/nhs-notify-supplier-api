#!/usr/bin/env bash

set -euo pipefail

script="$(git rev-parse --show-toplevel)/scripts/contextual-tests.sh"
test_dir=$(mktemp -d)
mkdir -p "$test_dir/tests/e2e-tests"
trap 'rm -f "$test_dir/calls" "$test_dir/result" "$test_dir/warning"; rmdir "$test_dir/tests/e2e-tests" "$test_dir/tests" "$test_dir"' EXIT

gh() {
  printf 'gh:%s\n' "$*" >> "$TEST_CALLS"
  [[ "${GH_FAIL:-false}" != true ]] || return 1
  printf '%s\n' "${MOCK_LABELS:-}"
}
mise() {
  printf 'mise:%s\n' "$*" >> "$TEST_CALLS"
  case "$*" in
    '--locked install python uv'|'exec uv -- mise --locked install poetry') ;;
    '--locked which python'|'--locked which poetry') echo "$TEST_DIR/bin/tool" ;;
    *) return 1 ;;
  esac
}
poetry() {
  printf 'poetry:%s\n' "$*" >> "$TEST_CALLS"
  [[ "$*" == install && "$PWD" == "$TEST_DIR/tests/e2e-tests" ]]
}
make() {
  printf 'make:%s\n' "$*" >> "$TEST_CALLS"
  if [[ "$1" == .internal-dev-test ]]; then
    [[ -f "$NON_PROD_PRIVATE_KEY" && "$(< "$NON_PROD_PRIVATE_KEY")" == mock-private-key ]]
    printf '%s\n' "$API_ENVIRONMENT" "$PROXY_NAME" "$NON_PROD_API_KEY" "$NON_PROD_SECONDARY_API_KEY" \
      "$STATUS_ENDPOINT_API_KEY" "$PR_NUMBER" "$NON_PROD_PRIVATE_KEY" > "$TEST_RESULT"
  else
    printf '%s\n' "$TARGET_ENVIRONMENT" "$TARGET_ACCOUNT_GROUP" "${SUPPLIER_API_URL_SANDBOX:-}" > "$TEST_RESULT"
  fi
  [[ "${MAKE_FAIL:-false}" != true && "${MAKE_FAIL_TARGET:-}" != "$1" ]]
}
export -f gh mise poetry make
export TEST_DIR="$test_dir" TEST_CALLS="$test_dir/calls" TEST_RESULT="$test_dir/result"
export TARGET_ENVIRONMENT=pr123 TARGET_ACCOUNT_GROUP=test-group
export DEV_E2E_KEYS_PRIVATE=mock-private-key DEV_E2E_KEYS_APIM_STATUS=mock-status
export DEV_E2E_KEYS_APIM_MAIN=mock-main DEV_E2E_KEYS_APIM_PR=mock-pr DEV_E2E_KEYS_APIM_PR_SECONDARY=mock-pr-secondary
cd "$test_dir"

TEST_TYPE=component bash "$script"
[[ "$(cat "$TEST_RESULT")" == $'pr123\ntest-group' ]]
[[ "$(cat "$TEST_CALLS")" == 'make:test-component' ]]

: > "$TEST_CALLS"
TEST_TYPE=sandbox MOCK_LABELS=other bash "$script"
[[ "$(wc -l < "$TEST_CALLS" | tr -d ' ')" == 1 ]]
[[ "$(cat "$TEST_CALLS")" == 'gh:pr view 123 --repo NHSDigital/nhs-notify-supplier-api --json labels --jq .labels[].name' ]]

: > "$TEST_CALLS"
TEST_TYPE=sandbox MOCK_LABELS=deploy-proxy bash "$script"
[[ "$(cat "$TEST_RESULT")" == $'pr123\ntest-group\nhttps://internal-dev-sandbox.api.service.nhs.uk/nhs-notify-supplier-PR-123' ]]
grep -Fxq 'make:test-sandbox' "$TEST_CALLS"

: > "$TEST_CALLS"
TEST_TYPE=sandbox TARGET_ENVIRONMENT=main bash "$script"
[[ "$(cat "$TEST_RESULT")" == $'main\ntest-group\nhttps://internal-dev-sandbox.api.service.nhs.uk/nhs-notify-supplier' ]]
[[ "$(cat "$TEST_CALLS")" == 'make:test-sandbox' ]]

: > "$TEST_CALLS"
TEST_TYPE=e2e MOCK_LABELS=other bash "$script"
[[ "$(wc -l < "$TEST_CALLS" | tr -d ' ')" == 1 ]]

: > "$TEST_CALLS"
TEST_TYPE=e2e MOCK_LABELS=deploy-proxy bash "$script"
[[ "$(sed -n '1,6p' "$TEST_RESULT")" == $'internal-dev\nnhs-notify-supplier--internal-dev--nhs-notify-supplier-PR-123\nmock-pr\nmock-pr-secondary\nmock-status\n123' ]]
[[ ! -e "$(sed -n '7p' "$TEST_RESULT")" ]]
grep -Fxq 'mise:--locked install python uv' "$TEST_CALLS"
grep -Fxq 'mise:exec uv -- mise --locked install poetry' "$TEST_CALLS"
grep -Fxq 'poetry:install' "$TEST_CALLS"
grep -Fxq 'make:.internal-dev-test' "$TEST_CALLS"

: > "$TEST_CALLS"
TEST_TYPE=e2e TARGET_ENVIRONMENT=main bash "$script" 2> "$test_dir/warning"
[[ "$(sed -n '1,5p' "$TEST_RESULT")" == $'internal-dev\nnhs-notify-supplier--internal-dev--nhs-notify-supplier\nmock-main\n\nmock-status' ]]
[[ ! -e "$(sed -n '7p' "$TEST_RESULT")" ]]
grep -Fq 'main secondary API key was not supplied' "$test_dir/warning"
if grep -q '^gh:' "$TEST_CALLS"; then
  echo "Main environment unexpectedly looked up a PR" >&2
  exit 1
fi

TEST_TYPE=e2e TARGET_ENVIRONMENT=main DEV_E2E_KEYS_APIM_MAIN_SECONDARY=mock-main-secondary bash "$script"
[[ "$(sed -n '4p' "$TEST_RESULT")" == mock-main-secondary ]]

if TEST_TYPE=e2e MOCK_LABELS=deploy-proxy MAKE_FAIL=true bash "$script"; then
  echo "Failed end-to-end tests were accepted" >&2
  exit 1
fi
[[ ! -e "$(sed -n '7p' "$TEST_RESULT")" ]]

if TEST_TYPE=e2e GH_FAIL=true bash "$script"; then
  echo "Failed label lookup was accepted" >&2
  exit 1
fi
: > "$TEST_CALLS"
TEST_TYPE=component-then-e2e MOCK_LABELS=deploy-proxy bash "$script"
[[ "$(grep '^make:' "$TEST_CALLS")" == $'make:test-component\nmake:.internal-dev-test' ]]

: > "$TEST_CALLS"
TEST_TYPE=component-then-e2e MOCK_LABELS=other bash "$script"
[[ "$(grep -v '^gh:' "$TEST_CALLS")" == 'make:test-component' ]]

: > "$TEST_CALLS"
TEST_TYPE=component-then-e2e TARGET_ENVIRONMENT=main bash "$script" 2> /dev/null
[[ "$(grep -E '^(gh|make):' "$TEST_CALLS")" == $'make:test-component\nmake:.internal-dev-test' ]]

: > "$TEST_CALLS"
if TEST_TYPE=component-then-e2e MOCK_LABELS=deploy-proxy MAKE_FAIL_TARGET=test-component bash "$script"; then
  echo "Failed component tests were accepted" >&2
  exit 1
fi
grep -Fxq 'make:.internal-dev-test' "$TEST_CALLS"

if TEST_TYPE=component-then-e2e MOCK_LABELS=other MAKE_FAIL_TARGET=test-component bash "$script"; then
  echo "Failed component tests were accepted when e2e was skipped" >&2
  exit 1
fi
if TEST_TYPE=component-then-e2e MOCK_LABELS=deploy-proxy MAKE_FAIL_TARGET=.internal-dev-test bash "$script"; then
  echo "Failed end-to-end tests were accepted after component tests" >&2
  exit 1
fi

if TEST_TYPE='component;false' bash "$script"; then
  echo "Invalid test type was accepted" >&2
  exit 1
fi
