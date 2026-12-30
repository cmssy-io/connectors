# Cmssy connectors

Run marketplace adapters outside Cmssy. The shared engine uses the Commerce API and has no seller credentials of its own.

- [OLX Poland](./olx-connector/README.md) includes OAuth, read-only previews and an offline pilot. Publishing, stock and price changes and order imports run against simulators. Live seller validation is pending.
- [Channel connector](./channel-connector/README.md) provides the shared engine, a fake marketplace and recovery tests. Follow the [English](./channel-connector/GUIDE.md) or [Polish guide](./channel-connector/GUIDE.pl.md) to build another adapter.
- The [Allegro Sandbox example](https://github.com/cmssy-io/examples/tree/main/allegro-connector) remains in the examples repository.

## Run locally

Use Node.js 22.12 or later. Keep both directories together. The following commands need no marketplace account or workspace key.

```sh
git clone https://github.com/cmssy-io/connectors.git
cd connectors/olx-connector
npm ci
npm run demo
npm run lifecycle
npm test
npm run typecheck
cd ../channel-connector
npm test
```

[OLX setup and browser tests](./olx-connector/README.md) cover the separate OAuth callback and the limits of the simulation. Keep credentials and journals outside version control.

The shared engine originated in [cmssy-io/examples](https://github.com/cmssy-io/examples/tree/0fd877d37a1451a22a0ce1538a4ee6d4d9b4bf5d/channel-connector). See [LICENSE](./LICENSE).
