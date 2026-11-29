<img src="assets/icon.svg" width="64" height="64" alt="">

# datatap

Tap into any data source from TypeScript. datatap pulls data from APIs, databases and files into your own database, with incremental sync, schema inference and typed tables.

> Early development. Nothing is published yet.

## Development

Requirements: Node.js 26 (see `.node-version`) and the [Vite+](https://viteplus.dev/guide/) CLI (`vp`). Without the global CLI, prefix commands with `pnpm exec`.

```sh
vp install         # install dependencies, git hooks and the Effect lint patch
vp check           # format, lint and type check
vp test            # run tests
vp run knip        # find unused files, exports and dependencies
vp run -r build    # build packages and validate them with publint and attw
vp run changeset   # record a user-facing change
```

The commit hook runs `vp check --fix` on staged files. CI runs the same checks on every pull request.

See [CLAUDE.md](CLAUDE.md) for project conventions. It is written for coding agents and humans alike.

## License

MIT
