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

## SLA tests

The alarm tests are not part of the default API acceptance run. To run them serially against a deployed non-production environment, set `TARGET_ENVIRONMENT`, `TARGET_ACCOUNT_GROUP` and AWS credentials, install the Poetry dependencies, and run `make test-e2e-sla` from the repository root.

These tests write and delete test objects in the reporting bucket, start the shared SLA state machine for historical dates, and publish real breach metrics that can affect the environment's alarms. Do not run them concurrently with another SLA test run or the scheduled SLA execution. The weekday and weekend scenarios only run in supplier-dev `main` in `eu-west-2`. The alarm transition test skips if the shared alarm is already in ALARM.
