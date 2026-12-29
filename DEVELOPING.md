# Developing 10and2

This repository is the source of the `10and2` npm package: the connector for [10 & 2](https://10and2.app), and the brain it runs for `10and2 brain` (`brain/`). It's
exported from Self-Deprecated's own repository at each release, where the connector is tested against the service it
talks to; changes are made there and arrive here as one commit per version.

- `npm ci && npm run check:node`: types, tests, the bundles (`dist/10and2.js`, and `dist/brain/main.js` from `brain/`) and a smoke test of them, with Node's own tools. Node 22.13 or newer.
- `bun ci && bun run check`: the same with Bun's (`bun check`, `bun test`; Bun 1.4.4), as Self-Deprecated's repository runs it; the smoke test still runs on Node. `package-lock.json` is the lockfile for both: change a dependency with `npm install`.
- `npm run test:harness` runs seven command-line agents in a container against a simulated model. Use `npm run test:harness -- t3` for T3 Code alone. Building the image needs internet access and Podman or Docker. The tests run offline.
- `nix build` (or `nix run . -- help`): the same bundle on Node 24. `nix develop` for a shell with Node.
- `src/win32/build.sh --check` cross-compiles the optional Windows x64 folder helper from source with the pinned Zig and Node headers and compares it byte for byte with the shipped file. Omit `--check` to rebuild it.
- CI (`.github/workflows/ci.yml`), on every push and pull request: `npm run check:node` on Linux, macOS and Windows with Node 22 and 24, the built package on Node 22.13, and `nix run . -- version` on Linux and macOS.
- `src/contract.ts`: the types the connector shares with the service.
- To publish, start from a clean checkout of a release tag. Run `npm publish`. The `prepublishOnly` script installs what the lockfile says (`npm ci`), then runs `check:node`.

Source-available, not open source: see [LICENSE](LICENSE).
