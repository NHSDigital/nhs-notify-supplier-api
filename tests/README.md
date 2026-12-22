# Tests

## Purpose

Test suites that validate the supplier API beyond individual package unit tests. Each suite targets a different layer of the system.

## Test Suites

| Suite           | Location                                         | Framework   | Description                                                                                           |
| --------------- | ------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------- |
| **Component**   | `tests/component-tests/`                         | Playwright  | API Gateway integration tests that exercise endpoints directly in an AWS environment with seeded data |
| **Sandbox**     | `tests/sandbox/`                                 | Playwright  | Tests against the sandbox Express server to validate mock API behaviour                               |
| **Performance** | `tests/performance/`                             | Playwright  | Load and latency tests against deployed environments                                                  |
| **Pact**        | `tests/pact-tests/`, `tests/contracts/provider/` | Pact + Jest | Consumer-driven contract tests ensuring API compatibility with known consumers                        |
| **E2E**         | `tests/e2e-tests/`                               | pytest      | End-to-end tests targeting generated proxies and AWS environments                                     |

## Prerequisites

Shared variants used by allocation and event-subscription component tests have status `PROD` in `config/suppliers/letter-variant/`. Deploy and seed these fixtures before running the tests; test setup does not overwrite shared variant statuses. The letter-variant tests create isolated temporary variants with statuses `DRAFT`, `INT`, and `DISABLED`, verify the inactive-variant log and DLQ delivery, and delete the temporary configuration afterwards.

Non-`PROD` variant tests expect successful DLQ delivery and assert the logger's emitted `log_reference` field; these are passing negative tests, not expected test failures.

Run the allocation suite against a deployed environment with the updated supplier configuration fixtures:

```bash
pnpm --filter nhs-notify-supplier-api-tests run test:component --project=allocation-tests
```

- **Unit and Pact tests**: There are no prerequisites as they run locally with no external dependencies.
- **Component tests** require a running AWS login and a deployed environment:
  1. Deploy a dynamic environment (can be achieved by creating a Pull Request). Take a note of the environment e.g. pr1234
  2. In the root level create an `.env` file and setup the `GITHUB_TOKEN` and `TARGET_ENVIRONMENT` variables (use `.env.template` as a guide)
  3. Source the env file by running `set -a` -> `source .env` -> `set +a`
  4. Login to your AWS account by running `aws sso login` in the terminal
- **Sandbox tests**: We need to start the sandbox server from the `/sandbox` folder in the root directory (read /sandbox/README.md for more information).
  - Run locally:
    1. from project's root directory `cd sandbox && npm install && npm start` to start the sandbox server
    2. from project's root directory `make test-sandbox` or `pnpm install && pnpm --filter nhs-notify-supplier-api-tests run test:sandbox` to run the tests
  - Run in Pipeline:
    1. You need to deploy the proxies in your Pull Request with the label `deploy-proxy`. This should then build the sandbox server, deploy the artifact and deploy the sandbox proxy via proxygen (you might need to re-run the acceptance tests stage in the pipeline, as the server might take some time to deploy and be unreachable from the tests).
- **Performance test** require AWS credentials and deployed infrastructure.
  1. Deploy a dynamic environment (can be achieved by creating a Pull Request). Take a note of the environment e.g. pr1234.
  2. In the root level create an `.env` file and setup the `GITHUB_TOKEN`, `TARGET_ENVIRONMENT`, `TARGET_ACCOUNT_GROUP`, `API_ENVIRONMENT` variables. (use `.env.template` as a guide)
  3. Source the env file by running `set -a` -> `source .env` -> `set +a`
  4. Login to your AWS account by running `aws sso login` in the terminal
- **E2E tests** require AWS credentials, deployed infrastructure and require seeded test data. See `scripts/test-data/` for test data generation and `tests/e2e-tests/README.md` for environment-specific setup.
  1. Deploy a dynamic environment (can be achieved by creating a Pull Request). Take a note of the environment e.g. pr1234.
  2. Build proxies in the dynamic environment by setting the label `deploy_proxy` (ask a member of the team if you need help)
  3. In the root level create an `.env` file and setup the `GITHUB_TOKEN`, `TARGET_ENVIRONMENT`, `TARGET_ACCOUNT_GROUP`, `PROXY_NAME`, `API_ENVIRONMENT`, `NON_PROD_API_KEY`, `NON_PROD_SECONDARY_API_KEY`, `STATUS_ENDPOINT_API_KEY` & `NON_PROD_PRIVATE_KEY` variables. (use `/.env.template` and `/tests/e2e-tests/README.md` as a guide)
  4. Source the env file by running `set -a` -> `source .env` -> `set +a`
  5. Login to your AWS account by running `aws sso login` in the terminal

## Running Tests

Unit tests:

```bash
pnpm run test:unit
```

This workspace's unit tests cover acceptance-test helpers. See the root package scripts for unit tests in other workspaces.

Component, sandbox, and performance tests (from `tests` workspace):

```bash
pnpm run test:component
pnpm run test:sandbox
pnpm run test:performance
```

Pact tests:

```bash
pnpm run test:pact
make test-contract (from root level Makefile)
```

E2E tests (require AWS credentials and environment configuration):

```bash
make .internal-dev-test (from root level Makefile)
```

## Writing Component Tests Against Shared State

All suites run against the same deployed environment, and most tests use `supplier1`. In CI, the nhs-notify-internal contextual test workflow runs `scripts/contextual-tests.sh` once for each entry in `.github/actions/test-types.json`. That file lists `component-then-e2e`, so the script runs the component and e2e suites one after the other in one job. Sandbox tests run in parallel because they don't touch AWS state. To keep the suites stable:

- **`GET /letters` changes state.** Every letter it returns is hidden for the visibility timeout (10s on dev), and a call returns at most `limit` letters out of the supplier backlog. Specs that call the list endpoint belong in `component-tests/letter-list-tests/`. Use the `letterQueue` fixture for assertions on populated responses: it creates a supplier for the test, seeds only the required letters, and checks readiness without calling the list endpoint. It deletes only its own supplier and letters. This works against API Gateway directly; Apigee still uses `supplier1`. On a shared queue, assert on your own letter IDs rather than expecting the queue to be empty.
- **Supplier quotas are shared counters.** The allocator updates the daily and per-volume-group allocation rows in the supplier-quotas table. Tests that overwrite those counters, or assert exact totals, belong in `component-tests/allocation-serial-tests/`. That Playwright project runs with one worker after `allocation-tests`, `events-tests` and `letter-list-tests`, which all send letters through the allocator. The other projects run together in parallel first. Playwright starts a dependent project only after every project in the earlier phase has finished, so keep the serial project short and don't add dependencies between the parallel projects without a reason. Use the old value returned by the setup write to undo only the test's change in `finally`, with a relative adjustment rather than an absolute value. Use the same allocation date for setup, assertions, and cleanup.
- **Volume group dates are shared config.** Tests that change a volume group's `startDate` or `endDate` stay in `component-tests/allocation-tests/volume-group-dates.spec.ts`. That file uses `test.describe.configure({ mode: "default" })`, so its tests run one at a time in a single worker, alongside the other files.
- **Supplier configuration is shared too.** Restore test changes in `finally` using the value replaced by the setup write. Conditional restores avoid silently overwriting a concurrent change; a conflict fails the test and needs investigation.
- **The `supplier-allocator-dlq` queue is shared.** On `main` it also collects events from other teams' environments, so it can hold thousands of messages. `pollQueueForLetterEvent` checks up to 50 messages per round and puts non-matching ones straight back, so parallel specs don't hide each other's messages. It deletes only the message the test produced. SQS can't search, so a backlog of thousands of messages can still make these tests time out.
- **Clean up letters you create.** A PENDING letter stays in the supplier's letter queue until its 7-day TTL and is returned by every later `GET /letters` call. Push each letter ID (or allocator `domainId`) you expect to become PENDING onto the spec's `testLetterIds`, which an `afterEach` passes to `releaseTestLetters`. It finds the letter by ID, waits up to 30 seconds for it to be created, and moves it from PENDING to ACCEPTED in the letters table, so the change stream removes it from the queue for whichever supplier it was allocated to. It never fails the test. Don't track letters that are expected to be rejected or sent to a DLQ: they never reach the queue, so the helper would wait the full 30 seconds.
- **Allocation dates use Europe/London.** Use `getAllocationDate()` rather than `new Date().toISOString()`.
