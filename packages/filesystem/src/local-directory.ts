import type { FailureClassification } from "@datatap/core";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Predicate } from "effect";

import { StateConflict, StateLocked } from "./errors.ts";
import type { ListedObject, Storage, Upload, WriteCondition } from "./storage.ts";

const versionOf = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

const codeOf = (error: unknown) =>
  Predicate.hasProperty(error, "code") && Predicate.isString(error.code) ? error.code : undefined;

const NOT_WRITABLE: FailureClassification = {
  kind: "auth",
  hint: "The process cannot write to the directory of localDirectory(). Check its permissions, and that the disk is not mounted read-only.",
};

const DISK_FULL: FailureClassification = {
  kind: "transient",
  hint: "The disk under localDirectory() is full. Free some space and run again.",
};

const BY_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["EACCES", NOT_WRITABLE],
  ["EPERM", NOT_WRITABLE],
  ["EROFS", NOT_WRITABLE],
  ["ENOSPC", DISK_FULL],
]);

const classifyLocalError = (error: unknown) => {
  const code = codeOf(error);

  return code === undefined ? undefined : BY_CODE.get(code);
};

const unlessMissing = async <A>(read: () => Promise<A>) => {
  try {
    return await read();
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
};

const readOptional = (path: string) => unlessMissing(() => readFile(path));

export const localDirectory = (directory: string): Storage => {
  const root = resolve(directory);
  const temporary = join(root, "_datatap", "tmp");
  const pathOf = (key: string) => join(root, ...key.split("/"));

  const replaceAtomically = async (path: string, body: Uint8Array) => {
    await mkdir(temporary, { recursive: true });
    await mkdir(dirname(path), { recursive: true });
    const staged = join(temporary, randomUUID());
    const handle = await open(staged, "wx");

    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }

    await rename(staged, path);
  };

  const write = async (key: string, body: Uint8Array, condition: WriteCondition) => {
    const path = pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    const lock = `${path}.lock`;
    const held = await open(lock, "wx").catch((error: unknown) => {
      throw codeOf(error) === "EEXIST"
        ? new StateLocked({ key, message: `The state object ${key} is locked by ${lock}.` })
        : error;
    });

    try {
      const current = await readOptional(path);
      const currentVersion = current === undefined ? null : versionOf(current);

      if (currentVersion !== condition.ifVersion) {
        throw new StateConflict({
          key,
          message: `The state object ${key} changed since this run read it.`,
        });
      }

      await replaceAtomically(path, body);
    } finally {
      await held.close();
      await rm(lock, { force: true });
    }
  };

  const upload = async (key: string): Promise<Upload> => {
    await mkdir(temporary, { recursive: true });
    const staged = join(temporary, randomUUID());
    const handle = await open(staged, "wx");

    return {
      part: async (bytes) => {
        await handle.write(bytes);
      },
      complete: async () => {
        await handle.sync();
        await handle.close();
        const path = pathOf(key);
        await mkdir(dirname(path), { recursive: true });
        await rename(staged, path);
      },
      abort: async () => {
        await handle.close();
        await rm(staged, { force: true });
      },
    };
  };

  async function* list(prefix: string): AsyncIterable<ListedObject> {
    const folder = pathOf(prefix.slice(0, prefix.lastIndexOf("/") + 1));
    const entries =
      (await unlessMissing(() => readdir(folder, { recursive: true, withFileTypes: true }))) ?? [];

    for (const entry of entries) {
      const path = join(entry.parentPath, entry.name);
      const key = relative(root, path).split(sep).join("/");
      const stats =
        entry.isFile() && key.startsWith(prefix)
          ? await unlessMissing(() => stat(path))
          : undefined;

      if (stats !== undefined) {
        yield { key, lastModified: stats.mtime, size: stats.size };
      }
    }
  }

  const readRange = async (key: string, start: number, end: number) => {
    const handle = await open(pathOf(key), "r");

    try {
      const bytes = new Uint8Array(Math.max(end - start, 0));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);

      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  };

  return {
    read: async (key) => {
      const body = await readOptional(pathOf(key));

      return body === undefined ? undefined : { body, version: versionOf(body) };
    },
    write,
    upload,
    delete: (key) => rm(pathOf(key), { force: true }),
    list,
    readRange,
    locate: pathOf,
    classify: classifyLocalError,
  };
};
