# GitHub Workflows

## NFT deployment

When a release is created, `.github/workflows/release_created.yaml` now starts
two deployments:

- `deploy_main` deploys the backend to the non-prod account and the proxy
  to the `int` APIM environment, targeting `main`.
- `deploy_nft` deploys the backend to the non-prod account, targeting
  `nft` environment. No Proxy is deployed.

The reusable workflow in `.github/workflows/deploy-supplier-api.yaml` accepts a
`target_environment` input. It supports `main` and `nft`, defaults to `main`,
and only permits `nft` with the `nonprod` backend account group.
