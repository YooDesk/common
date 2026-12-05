# Shared implementation

This repository is the single source for product metadata, icons, browser code, page assets, protocol contracts and build adapters. Consumers mount the same pinned Git commit at `frontend/` to preserve existing Node build paths. Consumer repositories must not carry independent copies of these files.

Edit `product.json` to configure the product identity, display name and selected icon under `branding/`. Go and Rust builds embed that configuration; installers derive their labels and platform icon formats from the same input. Protocol identifiers, package namespaces and historical credential formats are stable implementation identities, not display branding.

`packages/transport` contains the shared browser transport SDK, `packages/viewer` the business viewers, `packages/desk` the Desk scripts, and `admin` the Connector administration page. `pages`, `assets`, `protocol`, `rust` and `python` hold their shared resources and build adapters. Generated browser bundles are owned here and rebuilt here once.

Run `npm ci --ignore-scripts`, `npm run build`, `npm run build:viewers`, `npm test`, `npm run lint` and `npm run protocol:check`. Tests requiring the monorepo's Rust host sources run in that consumer checkout; the runner reports when those integration suites are not selected. Run `go test . ./protocol ./viewerui` for the embedded Go resources.

Commit and push changes here first, then update every consumer's Git submodule pointer to that exact commit. CI checks out the `frontend` gitlink revision from the `common` repository under the workflow repository's owner. If `common` is private, configure the consumers' `COMMON_READ_TOKEN` secret with read-only Contents access to `common`; the default workflow token does not grant access to another private repository. Do not add credentials, local profiles, binaries from installed services or dependency caches to this repository.
