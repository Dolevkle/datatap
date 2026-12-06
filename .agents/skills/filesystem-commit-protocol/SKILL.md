---
name: filesystem-commit-protocol
description: Formally verify the filesystem destination commit, conflict, merge rewrite, ambiguous-write recovery, orphan cleanup, and crash protocol with the BFS model checker in verify/formal/filesystem-commit.mjs.
---

# Filesystem Commit Protocol Verification

Covered files: `packages/filesystem/src/{filesystem,state,local-directory,s3,storage}.ts`.

```sh
node verify/formal/filesystem-commit.mjs
node verify/formal/filesystem-commit.mjs --verify-variants
node verify/formal/filesystem-commit.mjs --list-variants
```

When changing commit ordering, conditional state writes, conflict/lock cleanup, merge rewrites, ambiguous-write recovery, orphan cleanup, or rollback, update `verify/formal/filesystem-commit.mjs` to match the code and rerun `--verify-variants`. Never weaken an invariant to hide a real counterexample.
