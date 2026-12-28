# kysely-data-api-casts

A Kysely plugin that adds the casts Aurora Data API needs, plus a CLI that generates the column type table.

See [packages/kysely-data-api-casts/README.md](packages/kysely-data-api-casts/README.md) for the documentation.

## Releasing

Releases use [Changesets](https://github.com/changesets/changesets).

1. In a pull request that changes the package, run `pnpm changeset` and commit the generated file.
2. After it is merged, the Release workflow opens or updates a "Version Packages" pull request with the version bump and changelog.
3. Merging that pull request publishes to npm through trusted publishing (no npm token), and tags the release.

## License

MIT
