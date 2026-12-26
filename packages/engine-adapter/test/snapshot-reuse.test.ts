// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { readProjectSnapshot, writeProjectDefinition } from "../src/project-graph.js";
import { sameSnapshot } from "../src/snapshot.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "systrace-snapshot-"));
});
afterEach(async () => {
  if (dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith("systrace-snapshot-"))
    throw new Error("Unexpected snapshot fixture path");
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

it("shares unchanged inputs but detects a same-size, same-mtime edit in a referenced project", async () => {
  const main = join(root, "main");
  const library = join(root, "library");
  for (const folder of [main, library]) await mkdir(folder);
  await writeProjectDefinition(main, { version: 1, modelRoots: ["."], references: ["../library"] });
  await writeFile(join(main, "types.sysml"), "package A;");
  const file = join(library, "types.sysml");
  const time = new Date("2025-01-01");
  await writeFile(file, "package '齿轮';");
  await utimes(file, time, time);
  const first = await readProjectSnapshot(main);
  const second = await readProjectSnapshot(main, ["."], undefined, false, first);
  expect(second.documents).toHaveLength(2);
  expect(second.documents[0]).toBe(first.documents[0]);
  expect(second.documents[1]).toBe(first.documents[1]);
  expect(Object.isFrozen(first.documents[0])).toBe(true);
  await writeFile(file, "package '轴承';");
  await utimes(file, time, time);
  const third = await readProjectSnapshot(main, ["."], undefined, false, second);
  expect(sameSnapshot(second, third)).toBe(false);
  expect(third.documents[0]).toBe(first.documents[0]);
  expect(third.documents[1]?.content).toBe("package '轴承';");
  expect(second.documents[1]?.content).toBe("package '齿轮';");
  await writeProjectDefinition(main, { version: 1, modelRoots: ["."], references: [] });
  const removed = await readProjectSnapshot(main, ["."], undefined, false, third);
  expect(removed.documents).toHaveLength(1);
  expect(removed.scopeKey).not.toBe(third.scopeKey);
  expect(removed.documents[0]).not.toBe(third.documents[0]);
});

it("keeps sorted, distinct names across overlapping roots, batch boundaries and renames", async () => {
  const folder = join(root, "model");
  await mkdir(folder);
  const names = Array.from(
    { length: 20 },
    (_, i) => `model/file${String(i).padStart(2, "0")}.kerml`,
  );
  for (const name of names.slice().reverse()) await writeFile(join(root, name), "package P;");
  const roots = [".", "model"];
  const first = await readProjectSnapshot(root, roots);
  expect(first.documents.map((d) => d.name)).toEqual(names);
  await rename(join(root, names[0]!), join(folder, "z.kerml"));
  const second = await readProjectSnapshot(root, roots, undefined, false, first);
  expect(second.documents.map((d) => d.name)).toEqual([...names.slice(1), "model/z.kerml"]);
  expect(second.documents[0]).toBe(first.documents[1]);
  expect(second.documents.at(-1)).not.toBe(first.documents[0]);
  expect(second.documents.every((d) => d.language === "kerml")).toBe(true);
  await expect(
    readProjectSnapshot(root, roots, AbortSignal.abort(), false, second),
  ).rejects.toMatchObject({ code: "CANCELLED" });
  await writeFile(join(folder, "z.kerml"), Buffer.from([0xc0, 0x80]));
  await expect(readProjectSnapshot(root, roots, undefined, false, second)).rejects.toMatchObject({
    code: "PROJECT_CHANGED",
  });
});

it("does not reuse a document after its bytes change even if decoding strips a BOM", async () => {
  const file = join(root, "part.sysml");
  await writeFile(file, "package A;");
  const first = await readProjectSnapshot(root);
  await writeFile(file, "\uFEFFpackage A;");
  const second = await readProjectSnapshot(root, ["."], undefined, false, first);
  expect(second.documents[0]?.content).toBe("package A;");
  expect(second.documents[0]).not.toBe(first.documents[0]);
});
