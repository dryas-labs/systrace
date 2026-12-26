// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AdapterError } from "./errors.js";
import {
  LANGUAGE_ENGINE_INTERFACE_VERSION,
  type LanguageBackend,
  type EngineOptions,
  type BackendInfo,
  type BackendCapability,
  type BackendDiagnostic,
  type ModelHandle,
  type ValidationEvidence,
} from "./backend.js";
import { createLanguageBackend } from "./provider.js";
import { DEFAULT_LANGUAGE_ENGINE_PROVIDER } from "./default-engine.js";
import { relativeName, sameSnapshot, type Snapshot } from "./snapshot.js";
import { readProjectSnapshot as readSnapshot, type ReferenceSummary } from "./project-graph.js";
import {
  parseInput,
  findInputSchema,
  describeInputSchema,
  libraryInputSchema,
  type FindInput,
  type DescribeInput,
  type LibraryInput,
  type ElementSummary,
  type ElementDescription,
  type QueryAnswer,
} from "./queries.js";

export interface ProjectOptions {
  projectRoot: string;
  modelRoots?: string[];
  engine: EngineOptions;
}
export interface ValidateInput {
  paths?: string[];
  cursor?: string;
  limit?: number;
}
interface Cursor {
  revision: number;
  offset: number;
  paths: string[];
}
interface Diagnostic extends BackendDiagnostic {
  id: string;
}

interface Counts {
  errors: number;
  warnings: number;
}

function numbered(diagnostics: BackendDiagnostic[], revision: number): Diagnostic[] {
  return diagnostics.map((d, i) => ({ ...d, id: `r${revision}-d${i + 1}` }));
}
export interface ValidationResult {
  status: "errors" | "incomplete";
  engine: { name: string; version: string };
  library: ValidationEvidence["library"];
  completeness: ValidationEvidence["completeness"];
  checks: ValidationEvidence["checks"];
  content: {
    sessionId: string;
    projectRevision: number;
    files: { file: string; revision: number }[];
    references?: ReferenceSummary[];
  };
  project: Counts;
  scope: Counts & { paths: string[] };
  diagnostics: Diagnostic[];
  nextCursor: string | null;
}
interface Cache {
  snapshot: Snapshot;
  diagnostics: Diagnostic[];
  totals: Counts;
  info: BackendInfo;
  model: ModelHandle | null;
  evidence: ValidationEvidence;
  generation: number;
}

type QueryItem = ElementSummary | ElementDescription;
type QueryKind = "find_element" | "describe_element" | "library_lookup";
export interface ModelQueryResult<T = QueryItem> {
  status: "answered" | "partial";
  source: "project" | "bundled-library";
  engine: { name: string; version: string };
  content: { sessionId: string; projectRevision: number | null };
  validation: ({ status: "errors" | "incomplete" } & Counts) | null;
  items: T[];
  total: number;
  nextCursor: string | null;
  limitations: string[];
}
interface QueryPage {
  kind: QueryKind;
  filters: string;
  revision: number;
  generation: number;
  offset: number;
  answer: QueryAnswer<QueryItem>;
}

const maxSearches = 8;
const maxSearchItems = 128;
const maxSearchBytes = 128 * 1024;

function counts(diagnostics: Diagnostic[]): Counts {
  return {
    errors: diagnostics.filter((d) => d.severity === "error").length,
    warnings: diagnostics.filter((d) => d.severity === "warning").length,
  };
}
export class ProjectSession {
  private readonly engine: LanguageBackend;
  private readonly sessionId = randomUUID();
  private revision = 0;
  private cache: Cache | undefined;
  private undo: Cache | undefined;
  private versions = new Map<string, number>();
  private cursors = new Map<string, Cursor>();
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private closed = false;
  private libraryCache: ModelHandle | undefined;
  private queryPages = new Map<string, QueryPage>();
  // Only the current live project revision owns reusable searches. Undo retains none.
  private readonly searches = new Map<string, QueryAnswer<QueryItem>>();

  constructor(
    private readonly options: ProjectOptions,
    backend?: LanguageBackend,
  ) {
    this.engine =
      backend ?? createLanguageBackend(DEFAULT_LANGUAGE_ENGINE_PROVIDER, options.engine);
    if (this.engine.interfaceVersion !== LANGUAGE_ENGINE_INTERFACE_VERSION) {
      this.engine.close();
      throw new AdapterError(
        "ENGINE_PROTOCOL_ERROR",
        "The language backend implements an incompatible interface version.",
      );
    }
  }

  private async requireCapability(
    capability: BackendCapability,
    signal?: AbortSignal,
  ): Promise<BackendInfo> {
    const info = await this.engine.start(signal);
    if (!info.capabilities.includes(capability))
      throw new AdapterError(
        "UNSUPPORTED_CAPABILITY",
        "The language engine does not support the requested operation.",
      );
    return info;
  }

  validate(input: ValidateInput = {}, signal?: AbortSignal): Promise<ValidationResult> {
    return this.enqueue(() => this.validateNow(input, signal), signal);
  }

  async findElement(input: FindInput = {}, signal?: AbortSignal): Promise<ModelQueryResult> {
    return this.query("find_element", parseInput(findInputSchema, input), signal);
  }

  async describeElement(input: DescribeInput, signal?: AbortSignal): Promise<ModelQueryResult> {
    return this.query("describe_element", parseInput(describeInputSchema, input), signal);
  }

  async libraryLookup(input: LibraryInput, signal?: AbortSignal): Promise<ModelQueryResult> {
    return this.query("library_lookup", parseInput(libraryInputSchema, input), signal);
  }

  private enqueue<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed)
      return Promise.reject(
        new AdapterError("ENGINE_UNAVAILABLE", "The project session is closed."),
      );
    if (this.pending >= 8)
      return Promise.reject(
        new AdapterError("QUEUE_FULL", "The project already has too many pending requests."),
      );
    this.pending += 1;
    const operation = this.queue
      .then(async () => {
        if (this.closed)
          throw new AdapterError("ENGINE_UNAVAILABLE", "The project session is closed.");
        if (signal?.aborted) throw new AdapterError("CANCELLED", "The request was cancelled.");
        return work();
      })
      .finally(() => {
        this.pending -= 1;
      });
    this.queue = operation.catch(() => undefined);
    if (!signal) return operation;
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(new AdapterError("CANCELLED", "The request was cancelled."));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  private async validateNow(input: ValidateInput, signal?: AbortSignal): Promise<ValidationResult> {
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new AdapterError("LIMIT_EXCEEDED", "The page limit must be an integer from 1 to 500.");
    const requestedPaths = [...new Set((input.paths ?? []).map(relativeName))].sort();
    const previous = this.cache;
    const before = await this.readSaved(signal);
    let offset = 0,
      paths = requestedPaths;
    if (input.cursor) {
      const cursor = this.cursors.get(input.cursor);
      if (
        !cursor ||
        !previous ||
        !this.engine.connected ||
        previous.generation !== this.engine.generation ||
        cursor.revision !== this.revision ||
        !sameSnapshot(previous.snapshot, before)
      )
        throw new AdapterError(
          "STALE_CURSOR",
          "The diagnostic page belongs to an expired project revision.",
        );
      if (input.paths && JSON.stringify(requestedPaths) !== JSON.stringify(cursor.paths))
        throw new AdapterError(
          "STALE_CURSOR",
          "A diagnostic cursor cannot change its path filter.",
        );
      offset = cursor.offset;
      paths = cursor.paths;
    }
    const cached = await this.loadSnapshot(before, signal);
    const scoped = paths.length
      ? cached.diagnostics.filter((d) =>
          paths.some((p) => p === "." || d.file === p || d.file.startsWith(p + "/")),
        )
      : cached.diagnostics;
    const page = scoped.slice(offset, offset + limit);
    let nextCursor: string | null = null;
    if (offset + limit < scoped.length) {
      if (this.cursors.size >= 512) this.cursors.delete(this.cursors.keys().next().value!);
      nextCursor = randomUUID();
      this.cursors.set(nextCursor, { revision: this.revision, offset: offset + limit, paths });
    }
    const project = { ...cached.totals };
    return {
      status: project.errors ? "errors" : "incomplete",
      engine: { ...cached.info.engine },
      ...structuredClone(cached.evidence),
      content: {
        sessionId: this.sessionId,
        projectRevision: this.revision,
        ...(cached.snapshot.references?.length
          ? { references: structuredClone(cached.snapshot.references) }
          : {}),
        files: cached.snapshot.documents.map((d) => ({
          file: d.name,
          revision: this.versions.get(d.name)!,
        })),
      },
      project,
      scope: { ...(paths.length ? counts(scoped) : project), paths: [...paths] },
      diagnostics: structuredClone(page),
      nextCursor,
    };
  }

  private readSaved(signal?: AbortSignal, previous = this.cache?.snapshot): Promise<Snapshot> {
    return readSnapshot(
      this.options.projectRoot,
      this.options.modelRoots ?? ["."],
      signal,
      false,
      previous,
    );
  }

  private async loadSnapshot(
    before: Snapshot,
    signal?: AbortSignal,
    needModel = false,
  ): Promise<Cache> {
    const current = this.cache;
    const live = current && this.engine.connected && current.generation === this.engine.generation;
    const unchanged = live && sameSnapshot(current.snapshot, before);
    if (unchanged && (!needModel || current.model)) return current;

    // A single undo can reuse a verified report. A native model can have been
    // evicted, so queries reacquire the handle lazily from the current backend.
    let next: Cache;
    if (live && !needModel && this.undo && sameSnapshot(this.undo.snapshot, before)) {
      next = {
        ...this.undo,
        snapshot: before,
        diagnostics: numbered(this.undo.diagnostics, this.revision + 1),
      };
    } else {
      const info = await this.requireCapability("validate", signal);
      const documents = Object.freeze(before.documents);
      const validated = await this.engine.validate(documents, signal);
      if (!this.engine.connected || validated.model.generation !== this.engine.generation)
        throw new AdapterError("STALE_MODEL", "The engine changed while validating the project.");
      const after = await this.readSaved(signal, before);
      if (!sameSnapshot(before, after))
        throw new AdapterError(
          "PROJECT_CHANGED",
          "Project files changed during validation; validate the saved files again.",
        );
      if (!this.engine.connected || validated.model.generation !== this.engine.generation)
        throw new AdapterError(
          "STALE_MODEL",
          "The engine changed while the saved snapshot was being verified.",
        );
      if (
        unchanged &&
        current.generation === validated.model.generation &&
        isDeepStrictEqual(current.diagnostics, numbered(validated.diagnostics, this.revision)) &&
        isDeepStrictEqual(current.evidence, validated.evidence)
      ) {
        current.model = validated.model;
        return current;
      }
      const diagnostics = numbered(validated.diagnostics, this.revision + 1);
      next = {
        snapshot: before,
        info,
        model: validated.model,
        evidence: validated.evidence,
        generation: validated.model.generation,
        diagnostics,
        totals: counts(diagnostics),
      };
    }
    const prior = new Map(current?.snapshot.documents.map((d) => [d.name, d.content]));
    for (const doc of before.documents) {
      if (prior.get(doc.name) !== doc.content)
        this.versions.set(doc.name, (this.versions.get(doc.name) ?? 0) + 1);
    }
    this.undo =
      live &&
      !unchanged &&
      current.generation === next.generation &&
      current.snapshot.scopeKey === before.scopeKey
        ? { ...current, model: null }
        : undefined;
    this.revision++;
    this.cursors.clear();
    this.searches.clear();
    for (const [token, page] of this.queryPages) {
      if (page.kind !== "library_lookup" || page.generation !== next.generation)
        this.queryPages.delete(token);
    }
    this.cache = next;
    return next;
  }

  private rememberSearch(page: QueryPage): void {
    const { filters, answer } = page;
    if (
      this.searches.has(filters) ||
      answer.limitations.length ||
      answer.items.length > maxSearchItems
    )
      return;
    // Check one item at a time so a broad search never needs a second full serialization.
    let bytes = Buffer.byteLength(filters);
    if (bytes > maxSearchBytes) return;
    for (const item of answer.items) {
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > maxSearchBytes) return;
    }
    if (this.searches.size >= maxSearches) this.searches.delete(this.searches.keys().next().value!);
    // A cursor and repeated searches can share this private copy of the backend answer.
    page.answer = structuredClone(answer);
    this.searches.set(filters, page.answer);
  }

  private query(
    kind: QueryKind,
    input: FindInput | DescribeInput | LibraryInput,
    signal?: AbortSignal,
  ): Promise<ModelQueryResult> {
    return this.enqueue(async () => {
      const deadline = AbortSignal.timeout(this.options.engine.timeoutMs ?? 30000);
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        return await this.queryNow(kind, input, combined);
      } catch (error) {
        if (deadline.aborted && !signal?.aborted)
          throw new AdapterError("TIMEOUT", "The model query exceeded its total deadline.");
        throw error;
      }
    }, signal);
  }

  private async queryNow(
    kind: QueryKind,
    input: FindInput | DescribeInput | LibraryInput,
    signal: AbortSignal,
  ): Promise<ModelQueryResult> {
    const library = kind === "library_lookup";
    const limit = "limit" in input ? (input.limit ?? 50) : 50;
    const cursor = "cursor" in input ? input.cursor : undefined;
    const filters: Record<string, unknown> = { ...input };
    delete filters.cursor;
    delete filters.limit;
    const fingerprint = JSON.stringify(filters);
    const before = library ? null : await this.readSaved(signal);
    let page: QueryPage;
    if (cursor) {
      const stored = this.queryPages.get(cursor);
      if (
        !stored ||
        stored.kind !== kind ||
        !this.engine.connected ||
        stored.generation !== this.engine.generation ||
        (!library &&
          (!before ||
            !this.cache ||
            stored.revision !== this.revision ||
            !sameSnapshot(before, this.cache.snapshot))) ||
        (Object.keys(filters).length > 0 && fingerprint !== stored.filters)
      )
        throw new AdapterError(
          "STALE_CURSOR",
          "This cursor belongs to another query, session or project revision.",
        );
      page = stored;
    } else {
      await this.requireCapability(kind, signal);
      let model: ModelHandle;
      if (library) {
        if (!this.libraryCache || this.libraryCache.generation !== this.engine.generation)
          this.libraryCache = await this.engine.openLibrary(signal);
        model = this.libraryCache;
      } else {
        model = (await this.loadSnapshot(before!, signal, true)).model!;
      }
      const answer: QueryAnswer<QueryItem> =
        kind === "find_element"
          ? (this.searches.get(fingerprint) ??
            (await this.engine.findElement(model, input as FindInput, signal)))
          : kind === "describe_element"
            ? await this.engine.describeElement(model, input as DescribeInput, signal)
            : await this.engine.libraryLookup(model, input as LibraryInput, signal);
      if (!this.engine.connected || model.generation !== this.engine.generation)
        throw new AdapterError(
          "STALE_MODEL",
          "The engine changed while answering the model query.",
        );
      page = {
        kind,
        filters: fingerprint,
        revision: this.revision,
        generation: this.engine.generation,
        offset: 0,
        answer,
      };
    }
    if (!library) {
      const after = await this.readSaved(signal, before!);
      if (!before || !sameSnapshot(before, after))
        throw new AdapterError(
          "PROJECT_CHANGED",
          "Saved project files changed during the query; request a fresh result.",
        );
    }
    if (signal.aborted) throw new AdapterError("CANCELLED", "The request was cancelled.");
    const info = await this.engine.start(signal);
    if (signal.aborted) throw new AdapterError("CANCELLED", "The request was cancelled.");
    if (this.closed || !this.engine.connected || this.engine.generation !== page.generation)
      throw new AdapterError(
        "STALE_CURSOR",
        "The engine restarted while the query result was being read.",
      );
    const diagnostics = !library && this.cache ? this.cache.totals : null;
    const nextCursor = page.offset + limit < page.answer.items.length ? randomUUID() : null;
    const result: ModelQueryResult = {
      status: page.answer.limitations.length ? "partial" : "answered",
      source: library ? "bundled-library" : "project",
      engine: { ...info.engine },
      content: { sessionId: this.sessionId, projectRevision: library ? null : page.revision },
      validation: diagnostics
        ? { ...diagnostics, status: diagnostics.errors ? "errors" : "incomplete" }
        : null,
      items: structuredClone(page.answer.items.slice(page.offset, page.offset + limit)),
      total: page.answer.items.length,
      nextCursor,
      limitations: [...page.answer.limitations],
    };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > 2 * 1024 * 1024)
      throw new AdapterError(
        "LIMIT_EXCEEDED",
        "The query response exceeds 2 MiB; use a narrower scope or smaller page.",
      );
    if (!cursor && kind === "find_element") this.rememberSearch(page);
    if (nextCursor) {
      if (this.queryPages.size >= 32) this.queryPages.delete(this.queryPages.keys().next().value!);
      this.queryPages.set(nextCursor, { ...page, offset: page.offset + limit });
    }
    return result;
  }

  close(): void {
    this.closed = true;
    this.cursors.clear();
    this.cache = undefined;
    this.undo = undefined;
    this.libraryCache = undefined;
    this.queryPages.clear();
    this.searches.clear();
    this.engine.close();
  }
}
