// SPDX-License-Identifier: Apache-2.0
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { hash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AdapterError } from "./errors.js";

export interface ModelDocument {
  name: string;
  content: string;
  language: "sysml" | "kerml";
}
export interface Snapshot {
  roots: string[];
  documents: ModelDocument[];
  scopeKey?: string;
  references?: import("./project-graph.js").ReferenceSummary[];
}
const maxFiles = 2000;
const maxBytes = 32 * 1024 * 1024;
const readWidth = 8;

// Digests belong to immutable documents. No path, source buffer or snapshot is retained here.
const digests = new WeakMap<ModelDocument, string>();

interface ProjectSources {
  prefix: string;
  previous: ReadonlyMap<string, ModelDocument> | undefined;
}

export function relativeName(name: string): string {
  const normalized = name.replaceAll("\\", "/");
  if (
    !name ||
    isAbsolute(name) ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    normalized.split("/").includes("..") ||
    normalized.includes("\0")
  ) {
    throw new AdapterError(
      "INVALID_PATH",
      "Paths must stay inside the project and use relative names.",
    );
  }
  return normalized.replace(/^\.\//, "").replace(/\/$/, "") || ".";
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function resolveModelRoots(project: string, roots: string[]): Promise<string[]> {
  if (!roots.length)
    throw new AdapterError("INVALID_PATH", "Configure at least one model source folder.");
  try {
    const base = await realpath(project);
    const resolved: string[] = [];
    for (const name of roots) {
      const requested = resolve(base, relativeName(name));
      const segments = relative(base, requested).split(sep).filter(Boolean);
      if (segments.some((segment) => segment === "node_modules" || segment.startsWith(".")))
        throw new AdapterError(
          "INVALID_PATH",
          "Model roots must stay outside dependency and hidden directories.",
        );
      let parent = base;
      for (const segment of segments) {
        parent = join(parent, segment);
        if ((await lstat(parent)).isSymbolicLink())
          throw new AdapterError(
            "INVALID_PATH",
            "Model roots cannot pass through symbolic links or junctions.",
          );
      }
      const path = await realpath(requested);
      if (!inside(base, path) || !(await stat(path)).isDirectory())
        throw new AdapterError(
          "INVALID_PATH",
          "A model root is not a directory inside the project.",
        );
      if (!resolved.includes(path)) resolved.push(path);
    }
    return resolved;
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError(
      "INVALID_PATH",
      "A configured project or model folder could not be opened.",
    );
  }
}

export async function readSnapshot(
  project: string,
  roots: string[],
  signal?: AbortSignal,
  allowEmpty = false,
  sources?: ProjectSources,
): Promise<Snapshot> {
  try {
    const base = await realpath(project);
    const folders = await resolveModelRoots(base, roots);
    const docs = new Map<string, ModelDocument>();
    let bytes = 0,
      directories = 0;
    function checkCancelled() {
      if (signal?.aborted) throw new AdapterError("CANCELLED", "The request was cancelled.");
    }
    async function checkedPath(file: string) {
      const canonical = await realpath(file);
      if (!inside(base, canonical))
        throw new AdapterError("INVALID_PATH", "A model entry points outside the project.");
      return canonical;
    }
    async function readDocument(file: string, name: string): Promise<ModelDocument> {
      checkCancelled();
      const canonical = await checkedPath(file);
      const before = await lstat(file);
      if (before.isSymbolicLink() || !before.isFile())
        throw new AdapterError("PROJECT_CHANGED", "A model file changed during loading.");
      bytes += before.size;
      if (before.size > 2 * 1024 * 1024 || bytes > maxBytes)
        throw new AdapterError(
          "LIMIT_EXCEEDED",
          "The project exceeds the model file or byte limit.",
        );
      checkCancelled();
      const data = await readFile(file);
      const after = await lstat(file);
      if (
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.size !== data.length ||
        before.mtimeMs !== after.mtimeMs ||
        after.isSymbolicLink() ||
        (await realpath(file)) !== canonical
      )
        throw new AdapterError("PROJECT_CHANGED", "A model file changed during loading.");
      checkCancelled();
      const digest = sources && hash("sha256", data);
      const previous = sources?.previous?.get(name);
      if (previous && digest && digests.get(previous) === digest) return previous;
      const content = new TextDecoder("utf-8", { fatal: true }).decode(data);
      const document: ModelDocument = {
        name,
        content,
        language: /\.kerml$/i.test(name) ? "kerml" : "sysml",
      };
      if (digest) digests.set(Object.freeze(document), digest);
      return document;
    }
    async function visit(folder: string): Promise<void> {
      checkCancelled();
      if (++directories > 4000)
        throw new AdapterError(
          "LIMIT_EXCEEDED",
          "The model source tree exceeds the directory limit.",
        );
      const batch: { file: string; name: string }[] = [];
      async function flush() {
        if (!batch.length) return;
        const results = await Promise.allSettled(
          batch.map(({ file, name }) => readDocument(file, name)),
        );
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          docs.set(result.value.name, result.value);
        }
        batch.length = 0;
      }
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        checkCancelled();
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const file = join(folder, entry.name);
        if (entry.isSymbolicLink())
          throw new AdapterError(
            "INVALID_PATH",
            "Symbolic links and junctions inside model folders are not supported.",
          );
        if (!/\.(sysml|kerml)$/i.test(entry.name) || !entry.isFile()) {
          await checkedPath(file);
          if (entry.isDirectory()) {
            await flush();
            await visit(file);
          }
          continue;
        }
        const name = (sources?.prefix ?? "") + relative(base, file).split(sep).join("/");
        if (docs.has(name)) continue;
        if (docs.size + batch.length >= maxFiles)
          throw new AdapterError(
            "LIMIT_EXCEEDED",
            "The project exceeds the model file or byte limit.",
          );
        batch.push({ file, name });
        if (batch.length === readWidth) await flush();
      }
      await flush();
    }
    for (const folder of folders) await visit(folder);
    checkCancelled();
    if (!docs.size && !allowEmpty)
      throw new AdapterError(
        "EMPTY_PROJECT",
        "No SysML or KerML files were found in the configured model folders.",
      );
    return {
      roots: folders,
      documents: [...docs.values()].sort((a, b) => a.name.localeCompare(b.name, "en")),
    };
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError(
      "PROJECT_CHANGED",
      "Project files could not be read consistently as UTF-8.",
    );
  }
}

export function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return (
    a.scopeKey === b.scopeKey &&
    a.roots.length === b.roots.length &&
    a.roots.every((r, i) => r === b.roots[i]) &&
    a.documents.length === b.documents.length &&
    a.documents.every(
      (d, i) => d.name === b.documents[i]?.name && d.content === b.documents[i]?.content,
    )
  );
}
