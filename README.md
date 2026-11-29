<img src="assets/icon.svg" width="64" height="64" alt="">

# datatap

Tap into any data source from TypeScript. datatap pulls data from APIs, databases and files into your own database, with incremental sync, schema inference and typed tables.

> Early development. Nothing is published yet.

## Quick start

```ts
import { createPipeline, defineResource } from "@datatap/core";
import { sqlite } from "@datatap/sqlite";

const issues = defineResource({
  name: "issues",
  writeDisposition: "merge",
  primaryKey: "id",
  incremental: { cursor: "updated_at", initialValue: "2026-01-01T00:00:00Z" },
  async *load({ lastValue, signal }) {
    const response = await fetch(`https://api.example.com/issues?since=${lastValue}`, { signal });

    yield await response.json();
  },
});

const pipeline = createPipeline({ name: "example", destination: sqlite({ path: "data.db" }) });
const result = await pipeline.run(issues);
```

Or describe a REST API and let `@datatap/rest` handle pagination, auth, retries and the cursor:

```ts
import { createPipeline } from "@datatap/core";
import { restApi } from "@datatap/rest";
import { sqlite } from "@datatap/sqlite";

const github = restApi({
  name: "github",
  client: {
    baseUrl: "https://api.github.com/repos/dlt-hub/dlt",
    auth: { type: "bearer", token: process.env.GITHUB_TOKEN ?? "" },
    paginator: { type: "link-header" },
  },
  resources: [
    {
      name: "issues",
      writeDisposition: "merge",
      primaryKey: "id",
      endpoint: { path: "issues", params: { state: "all", per_page: 100 } },
      incremental: { cursor: "updated_at", param: "since", initialValue: "2026-01-01T00:00:00Z" },
    },
    "pulls",
  ],
});

await createPipeline({ name: "github", destination: sqlite({ path: "data.db" }) }).run(github);
```

The first run creates an `issues` table with columns inferred from the data. Each later run fetches only records changed since the stored cursor, upserts them by `id`, and adds columns for any new fields. Rows, schema and cursor are committed together, so a failed run changes nothing.

See [examples/](examples/) for runnable programs against GitHub, PokéAPI, DummyJSON and a local CSV file, and [docs/architecture.md](docs/architecture.md) for how it works and what comes next.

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
