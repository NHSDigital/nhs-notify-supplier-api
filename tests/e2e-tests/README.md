# E2E Tests

## Set Proxy Name

Set the `PROXY_NAME` environment variable to specify the environment for test execution. You can find the proxy name by logging into [Apigee](https://apigee.com/edge), navigating to 'API Proxies' and searching for 'supplier-api' for lower environments like internal-dev.

```shell
export PROXY_NAME=nhs-notify-supplier--internal-dev--nhs-notify-supplier
```

Available values for `PROXY_NAME` include:

- `nhs-notify-supplier--internal-dev--nhs-notify-supplier`
- `nhs-notify-supplier--internal-dev--nhs-notify-supplier-PR-<num>`

## Set Target Environment (only needed for your PR, defaults to main) in the format <pr123>

```shell
export TARGET_ENVIRONMENT=your-pr
```

## Set Up API Keys

Set the following environment variables to use the Apigee API keys:

```shell
export NON_PROD_API_KEY=******
export NON_PROD_SECONDARY_API_KEY=******
export STATUS_ENDPOINT_API_KEY=******
```

Note:  The NON_PROD_API_KEY should be for the Supplier1 app in APIGEE, while the NON_PROD_SECONDARY_API_KEY should
be for the TestSupplier1 app.

The values have been redacted here but you can obtain them from another team member, or check [.env.template](/.env.template) for more information on how to set them up.

## Unit Tests

The `unit` folder tests the e2e helpers without calling a deployed environment. CI runs them in the "Unit tests" job. To run them locally:

```bash
cd tests/e2e-tests && poetry install && PYTHONPATH=. poetry run pytest -q -n 0 unit
```

## Test Data and Flakiness

- e2e requests go through the Apigee proxy and use the supplier registered for the app (`supplier1`), which some component tests also use in the same environment.
- `get_pending_letter_ids` seeds letters with the letter-test-data CLI, then waits for each one through `GET /letters/{id}`. Don't use `GET /letters` to find seeded letters: it returns at most `limit` letters out of the whole supplier backlog and hides every letter it returns for the visibility timeout.
- Use the `pending_letter_ids` fixture when seeding letters. Its teardown conditionally moves test-owned PENDING letters to ACCEPTED directly in DynamoDB, so the stream removes them from the queue; cleanup failures are logged without masking test failures.
- The `GET /letters` Apigee smoke test checks the response shape and limit, and accepts an empty queue. The API Gateway component tests verify populated responses, hashes, priority ordering, and visibility using their own supplier and letters.
- Each test sends a unique `X-Request-ID`. For a 5xx, `ErrorHandler.handle_retry` includes request and response trace headers in the failure, without logging response bodies, query strings or other headers. Use these to trace the failure in Apigee when nothing shows up in the lambda's CloudWatch logs. Only 429, 502 and 504 are retried.
