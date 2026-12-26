// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenSysMLBackend } from "../src/backends/opensysml/backend.js";
import { createLanguageBackend, type LanguageEngineProvider } from "../src/provider.js";
import { ProjectSession } from "../src/project.js";
import { AdapterError } from "../src/errors.js";
import {
  LANGUAGE_ENGINE_INTERFACE_VERSION,
  type BackendCapability,
  type BackendDiagnostic,
  type BackendInfo,
  type BackendValidation,
  type LanguageBackend,
  type ModelHandle,
  type ValidationEvidence,
} from "../src/backend.js";
import type {
  DescribeInput,
  ElementDescription,
  ElementSummary,
  FindInput,
  LibraryInput,
  QueryAnswer,
} from "../src/queries.js";
import type { ModelDocument } from "../src/snapshot.js";

const identity = { name: "ContractFixture", version: "17.test" };
const evidence: ValidationEvidence = {
  library: { name: "Fixture library", identity: "fixture-library-edition", version: "2.test" },
  completeness: {
    parse: "incomplete",
    libraryLoad: "complete",
    resolution: "unknown",
    reasons: ["Programmed fixture evidence; no semantic analysis was performed."],
  },
  checks: { performed: ["Fixture response only"], notProven: ["All language semantics"] },
};
function element(name: string): ElementSummary {
  return { id: name, name, qualifiedName: name, kind: "fixture", owner: null, documentation: null };
}

/** NON-SEMANTIC fixture. Exercises the contract; does not parse or validate SysML. */
class AlternateBackend implements LanguageBackend {
  readonly id = "contract-fixture";
  interfaceVersion = LANGUAGE_ENGINE_INTERFACE_VERSION;
  generation = 0;
  connected = false;
  capabilities: BackendCapability[] = [
    "validate",
    "find_element",
    "describe_element",
    "library_lookup",
  ];
  readonly documents: ModelDocument[][] = [];
  readonly calls: { method: string; model: ModelHandle; input: unknown }[] = [];
  libraryOpens = 0;
  closeCalls = 0;
  reconnectDuringFind = false;
  reconnectAfterValidation = false;
  readonly scopes = new WeakMap<ModelHandle, "project" | "library">();
  diagnostics: BackendDiagnostic[] = [
    {
      file: "model/main.sysml",
      line: 1,
      column: 2,
      severity: "error",
      category: "FIXTURE_DIAGNOSTIC",
      message: "unresolved reference: fixture text only",
      raw: { diagnosticNumber: 901, byteOffset: 3, payload: { fixture: true } },
    },
    {
      file: "model/main.sysml",
      line: 1,
      column: 4,
      severity: "warning",
      category: "FIXTURE_WARNING",
      message: "Programmed warning",
      raw: { diagnosticNumber: 902 },
    },
  ];
  async start(): Promise<BackendInfo> {
    if (!this.connected) {
      this.generation += 1;
      this.connected = true;
    }
    return { engine: identity, capabilities: this.capabilities };
  }
  async validate(documents: readonly ModelDocument[]): Promise<BackendValidation> {
    this.documents.push(documents.map((document) => ({ ...document })));
    const model = this.handle("project");
    // Reconnect after delivering the handle, while the product rereads saved files.
    if (this.reconnectAfterValidation) setImmediate(() => this.simulateReconnect());
    return { model, diagnostics: this.diagnostics, evidence };
  }
  async openLibrary(): Promise<ModelHandle> {
    this.libraryOpens += 1;
    return this.handle("library");
  }
  async findElement(model: ModelHandle, input: FindInput): Promise<QueryAnswer<ElementSummary>> {
    this.calls.push({ method: "find", model, input });
    if (this.reconnectDuringFind) this.simulateReconnect();
    return {
      items: input.name === "NoMatches" ? [] : [element("ProjectOne"), element("ProjectTwo")],
      limitations: [],
    };
  }
  async describeElement(
    model: ModelHandle,
    input: DescribeInput,
  ): Promise<QueryAnswer<ElementDescription>> {
    this.calls.push({ method: "describe", model, input });
    return {
      items: [
        {
          element: element(input.qualifiedName),
          nativeKind: "fixture-description",
          typeInfo: null,
          multiplicity: null,
          typedBy: [],
          declaredSpecializations: [],
          generalizations: [],
          features: [],
          metadata: [],
          relationships: [],
        },
      ],
      limitations: ["This programmed fixture provides no semantic coverage."],
    };
  }
  async libraryLookup(
    model: ModelHandle,
    input: LibraryInput,
  ): Promise<QueryAnswer<ElementSummary>> {
    this.calls.push({ method: "library", model, input });
    return { items: [element("LibraryOne"), element("LibraryTwo")], limitations: [] };
  }
  close(): void {
    this.closeCalls += 1;
    this.connected = false;
  }
  simulateReconnect(): void {
    this.generation += 1;
    this.connected = true;
  }
  private handle(scope: "project" | "library"): ModelHandle {
    const model = Object.freeze({ generation: this.generation });
    this.scopes.set(model, scope);
    return model;
  }
}

function alternateProvider(backend: AlternateBackend): LanguageEngineProvider {
  return {
    id: backend.id,
    interfaceVersion: LANGUAGE_ENGINE_INTERFACE_VERSION,
    defaultEngineVersion: identity.version,
    createBackend: () => backend,
    languageService: {
      id: backend.id,
      interfaceVersion: LANGUAGE_ENGINE_INTERFACE_VERSION,
      version: { args: [], matchesOutput: () => false },
      launch: { args: [], environment: () => ({}) },
      standardLibrary: {
        scheme: "contract-fixture",
        storageKeyPrefix: "contract-fixture-library",
        supports: () => false,
        request: () => {
          throw new Error("No editor protocol in this non-semantic fixture.");
        },
        decode: () => undefined,
      },
    },
  };
}

const sessions: ProjectSession[] = [];
const folders: string[] = [];
async function project(backend = new AlternateBackend()) {
  const root = await mkdtemp(join(tmpdir(), "systrace-contract-"));
  folders.push(root);
  await mkdir(join(root, "model"));
  await writeFile(join(root, "model/main.sysml"), "package Fixture { part def Example; }");
  const options = {
    projectRoot: root,
    engine: { executable: "unused-contract-fixture", timeoutMs: 1500 },
  };
  const session = new ProjectSession(options, backend);
  sessions.push(session);
  return { root, session, backend, options };
}
afterEach(async () => {
  sessions.splice(0).forEach((session) => session.close());
  for (const folder of folders.splice(0)) {
    if (
      dirname(folder) !== resolve(tmpdir()) ||
      !folder.startsWith(resolve(tmpdir()) + sep + "systrace-contract-")
    )
      throw new Error("Unexpected contract-test folder");
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("replaceable language backend (non-semantic contract tests)", () => {
  it("preserves alternate engine identity, diagnostic meaning and completeness evidence", async () => {
    const { session, backend } = await project();
    const result = await session.validate();
    expect(result.engine).toEqual(identity);
    expect(result.library).toEqual(evidence.library);
    expect(result.completeness).toEqual(evidence.completeness);
    expect(result.checks).toEqual(evidence.checks);
    expect(result.project).toEqual({ errors: 1, warnings: 1 });
    expect(result.status).toBe("errors");
    expect(result.diagnostics[0]).toMatchObject(backend.diagnostics[0]!);
    expect(result.diagnostics[0]?.category).toBe("FIXTURE_DIAGNOSTIC");
    expect(result.diagnostics[0]?.raw).not.toHaveProperty("span");
    expect(backend.documents).toEqual([
      [
        {
          name: "model/main.sysml",
          language: "sysml",
          content: "package Fixture { part def Example; }",
        },
      ],
    ]);
  });

  it("does not infer complete validation from an alternate backend's empty diagnostic list", async () => {
    const backend = new AlternateBackend();
    backend.diagnostics = [];
    const { session } = await project(backend);
    const result = await session.validate();
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe("incomplete");
    expect(result.completeness).toEqual(evidence.completeness);
    expect(result.checks.notProven).toEqual(["All language semantics"]);
  });

  it("reuses validation on undo without reviving old revisions, cursors or diagnostics modified by callers", async () => {
    const { root, session, backend } = await project();
    const file = join(root, "model/main.sysml");
    const original = "package Fixture { part def Example; }";
    const first = await session.validate({ limit: 1 });
    const cursor = (await session.findElement({ limit: 1 })).nextCursor!;
    first.diagnostics[0]!.raw.diagnosticNumber = 0;
    first.diagnostics[0]!.message = "caller changed this";
    await writeFile(file, "package Fixture { part def Renamed; }");
    backend.diagnostics = [];
    const changed = await session.validate();
    expect(changed.project.errors).toBe(0);
    await writeFile(file, original);
    const undo = await session.validate({ limit: 1 });
    expect(backend.documents).toHaveLength(2);
    expect(undo.project.errors).toBe(1);
    expect(undo.content.projectRevision).toBe(3);
    expect(undo.content.files[0]!.revision).toBe(3);
    expect(undo.diagnostics[0]!.id).toBe("r3-d1");
    expect(undo.diagnostics[0]!.message).not.toBe("caller changed this");
    expect(undo.diagnostics[0]!.raw.diagnosticNumber).toBe(901);
    await expect(session.validate({ cursor: first.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    await expect(session.findElement({ cursor })).rejects.toMatchObject({ code: "STALE_CURSOR" });
    expect((await session.validate()).content.projectRevision).toBe(3);
    expect(backend.documents).toHaveLength(2);
    // A fresh engine response takes priority even if the restored text is identical.
    const rebound = await session.findElement();
    expect(rebound.validation?.errors).toBe(0);
    await expect(session.validate({ cursor: undo.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    expect(backend.documents).toHaveLength(3);
    expect(backend.calls.at(-1)!.model).not.toBe(backend.calls[0]!.model);
    expect((await session.validate()).project.errors).toBe(0);
  });

  it("binds an undo to a fresh handle without changing its revision when results agree", async () => {
    const { root, session, backend } = await project();
    const file = join(root, "model/main.sysml");
    await session.findElement();
    await writeFile(file, "package Changed;");
    await session.validate();
    await writeFile(file, "package Fixture { part def Example; }");
    const restored = await session.validate({ limit: 1 });
    const query = await session.findElement();
    expect(query.content.projectRevision).toBe(restored.content.projectRevision);
    expect(backend.calls.at(-1)!.model).not.toBe(backend.calls[0]!.model);
    await session.validate({ cursor: restored.nextCursor! });
    await session.findElement();
    expect(backend.documents).toHaveLength(3);
  });

  it("forgets undo results when the project scope changes even with identical source files", async () => {
    const { root, session, backend } = await project();
    await session.validate();
    await mkdir(join(root, ".systrace"));
    const config = join(root, ".systrace", "project.json");
    await writeFile(config, JSON.stringify({ version: 1, modelRoots: ["model"] }));
    await session.validate();
    await rm(config);
    await session.validate();
    expect(backend.documents).toHaveLength(3);
  });

  it("does not reuse a previous revision across a reconnect or a second intervening revision", async () => {
    const { root, session, backend } = await project();
    const file = join(root, "model/main.sysml");
    const original = "package Fixture { part def Example; }";
    await session.validate();
    for (const text of ["package B;", "package C;", original]) {
      await writeFile(file, text);
      await session.validate();
    }
    expect(backend.documents).toHaveLength(4);
    backend.simulateReconnect();
    await writeFile(file, "package C;");
    await session.validate();
    expect(backend.documents).toHaveLength(5);
    await writeFile(file, original);
    await session.validate();
    expect(backend.documents).toHaveLength(6);
  });

  it("keeps a page result isolated from the cached answer", async () => {
    const { session } = await project();
    const first = await session.findElement({ limit: 1 });
    first.limitations.push("unexpected");
    const second = await session.findElement({ cursor: first.nextCursor! });
    expect(second.status).toBe("answered");
    expect(second.limitations).toEqual([]);
    expect(second.items).toEqual([element("ProjectTwo")]);
  });

  it("reuses complete searches across page sizes with independent cursors and caller-owned results", async () => {
    const { session, backend } = await project();
    const original = backend.findElement.bind(backend);
    const supplied = [element("ProjectOne"), element("ProjectTwo")];
    backend.findElement = async (model, input) => ({
      ...(await original(model, input)),
      items: supplied,
    });
    const first = await session.findElement({ name: "Project", limit: 1 });
    supplied[1]!.kind = "changed by backend";
    first.items.length = 0;
    first.limitations.push("mutated");
    const second = await session.findElement({ name: "Project", limit: 1 });
    expect(second.nextCursor).toBeTruthy();
    expect(second.nextCursor).not.toBe(first.nextCursor);
    expect(second.limitations).toEqual([]);
    expect(second.items).toEqual([element("ProjectOne")]);
    const item = second.items[0]!;
    if ("kind" in item) item.kind = "mutated";
    const all = await session.findElement({ name: "Project", limit: 2 });
    expect(all.items).toEqual([element("ProjectOne"), element("ProjectTwo")]);
    expect(all.nextCursor).toBeNull();
    for (const cursor of [first.nextCursor!, second.nextCursor!]) {
      expect((await session.findElement({ cursor })).items).toEqual([element("ProjectTwo")]);
    }
    expect(backend.calls).toHaveLength(1);
  });

  it("isolates empty search results by filters and still checks capabilities and cancellation", async () => {
    const { session, backend } = await project();
    const input = { name: "NoMatches", scope: ["A"], metadata: { type: "Tag", values: { n: 1 } } };
    expect((await session.findElement(input)).total).toBe(0);
    await session.findElement({ ...input, scope: ["B"] });
    await session.findElement({ ...input, metadata: { type: "Tag", values: { n: "1" } } });
    await session.findElement({ ...input, specializes: "Base" });
    await session.findElement({ ...input, kind: "PartDefinition" });
    expect((await session.findElement(input)).total).toBe(0);
    expect(backend.calls).toHaveLength(5);
    await expect(session.findElement(input, AbortSignal.abort())).rejects.toMatchObject({
      code: "CANCELLED",
    });
    backend.capabilities = ["validate"];
    await expect(session.findElement(input)).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
  });

  it("discards searches on edits, undo, scope changes and backend reconnect", async () => {
    const { root, session, backend } = await project();
    const file = join(root, "model/main.sysml");
    await session.findElement();
    await writeFile(file, "package Fixture { part def Revised; }");
    await session.findElement();
    await writeFile(file, "package Fixture { part def Example; }");
    await session.validate();
    await session.findElement();
    await mkdir(join(root, ".systrace"));
    await writeFile(
      join(root, ".systrace/project.json"),
      JSON.stringify({ version: 1, modelRoots: ["model"] }),
    );
    await session.findElement();
    backend.simulateReconnect();
    await session.findElement();
    await session.findElement();
    expect(backend.calls).toHaveLength(5);
    expect(new Set(backend.calls.map(({ model }) => model)).size).toBe(5);
  });

  it("does not publish failed searches or answers cancelled during the final generation check", async () => {
    const { session, backend } = await project();
    const controller = new AbortController();
    const start = backend.start.bind(backend);
    backend.start = async () => {
      if (backend.calls.length === 2) controller.abort();
      return start();
    };
    const find = backend.findElement.bind(backend);
    backend.findElement = async (model, input) => {
      const answer = await find(model, input);
      if (backend.calls.length === 1) throw new AdapterError("QUERY_UNAVAILABLE", "Rejected.");
      return answer;
    };
    await expect(session.findElement()).rejects.toMatchObject({ code: "QUERY_UNAVAILABLE" });
    await expect(session.findElement({}, controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
    expect((await session.findElement()).total).toBe(2);
    expect(backend.calls).toHaveLength(3);
  });

  it("bounds retained searches and excludes partial and oversized answers", async () => {
    const { session, backend } = await project();
    const find = backend.findElement.bind(backend);
    backend.findElement = async (model, input) => {
      const answer = await find(model, input);
      if (input.name === "Large") answer.items[0]!.documentation = "例".repeat(50000);
      if (input.name === "Partial") answer.limitations.push("Programmed limitation");
      if (input.name === "Many")
        answer.items = Array.from({ length: 129 }, (_, i) => element(String(i)));
      return answer;
    };
    for (let i = 0; i < 9; i++) await session.findElement({ name: String(i) });
    await session.findElement({ name: "8" });
    expect(backend.calls).toHaveLength(9);
    await session.findElement({ name: "0" });
    expect(backend.calls).toHaveLength(10);
    for (const name of ["Large", "Partial", "Many"]) {
      await session.findElement({ name, limit: 1 });
      await session.findElement({ name, limit: 1 });
    }
    expect(backend.calls).toHaveLength(16);
  });

  it("dispatches all three queries with opaque handles and preserves query limitations", async () => {
    const { session, backend } = await project();
    const find = {
      specializes: "FixtureBase",
      metadata: { type: "FixtureTag", values: { approved: true } },
    };
    const description = { qualifiedName: "ProjectOne", includeInherited: true };
    const library = { namespace: "FixtureLibrary", name: "Library", kind: "fixture" };
    const found = await session.findElement(find);
    const described = await session.describeElement(description);
    const referenced = await session.libraryLookup(library);
    expect(backend.calls.map(({ method, input }) => ({ method, input }))).toEqual([
      { method: "find", input: find },
      { method: "describe", input: description },
      { method: "library", input: library },
    ]);
    expect(backend.calls[0]?.model).toBe(backend.calls[1]?.model);
    expect(backend.calls[2]?.model).not.toBe(backend.calls[0]?.model);
    expect(backend.scopes.get(backend.calls[0]!.model)).toBe("project");
    expect(backend.scopes.get(backend.calls[2]!.model)).toBe("library");
    expect(found.engine).toEqual(identity);
    expect(described.engine).toEqual(identity);
    expect(referenced.engine).toEqual(identity);
    expect(described.status).toBe("partial");
    expect(described.limitations).toEqual([
      "This programmed fixture provides no semantic coverage.",
    ]);
    expect(referenced.validation).toBeNull();
    expect(referenced.content.projectRevision).toBeNull();
    expect(backend.documents).toHaveLength(1);
  });

  it("opens library context without loading project files and keeps it independent of project edits", async () => {
    const { root, session, backend } = await project();
    const first = await session.libraryLookup({ namespace: "FixtureLibrary", limit: 1 });
    expect(backend.documents).toHaveLength(0);
    expect(backend.libraryOpens).toBe(1);
    const libraryModel = backend.calls[0]!.model;
    await writeFile(join(root, "model/main.sysml"), "package Changed { part def Other; }");
    await session.validate();
    const second = await session.libraryLookup({ cursor: first.nextCursor! });
    expect(second.items).toEqual([element("LibraryTwo")]);
    await session.libraryLookup({ namespace: "FixtureLibrary" });
    expect(backend.calls.at(-1)?.model).toBe(libraryModel);
    expect(backend.libraryOpens).toBe(1);
  });

  it("distinguishes an unsupported query from a supported query with no matches", async () => {
    const backend = new AlternateBackend();
    backend.capabilities = ["validate", "find_element", "library_lookup"];
    const { session } = await project(backend);
    const empty = await session.findElement({ name: "NoMatches" });
    expect(empty).toMatchObject({ status: "answered", total: 0, items: [], limitations: [] });
    await expect(session.describeElement({ qualifiedName: "ProjectOne" })).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
    expect(backend.calls.map(({ method }) => method)).toEqual(["find"]);
  });

  it("rejects unsupported validation before invoking the backend", async () => {
    const backend = new AlternateBackend();
    backend.capabilities = ["library_lookup"];
    const { session } = await project(backend);
    await expect(session.validate()).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(backend.documents).toEqual([]);
    expect((await session.libraryLookup({ namespace: "FixtureLibrary" })).total).toBe(2);
  });

  it("invalidates diagnostic, project-query and library cursors when the backend reconnects", async () => {
    const { session, backend } = await project();
    const diagnostic = await session.validate({ limit: 1 });
    const query = await session.findElement({ limit: 1 });
    const library = await session.libraryLookup({ namespace: "FixtureLibrary", limit: 1 });
    backend.simulateReconnect();
    await expect(session.validate({ cursor: diagnostic.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    await expect(session.findElement({ cursor: query.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    await expect(session.libraryLookup({ cursor: library.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    const fresh = await session.findElement();
    expect(fresh.content.projectRevision).toBeGreaterThan(query.content.projectRevision!);
    expect(backend.documents).toHaveLength(2);
    await session.libraryLookup({ namespace: "FixtureLibrary" });
    expect(backend.libraryOpens).toBe(2);
  });

  it("rejects a reconnect during the saved-file reread without publishing a revision", async () => {
    const { root, session, backend } = await project();
    const baseline = await session.validate();
    await writeFile(join(root, "model/main.sysml"), "package Revised { part def Other; }");
    backend.reconnectAfterValidation = true;
    await expect(session.validate()).rejects.toMatchObject({ code: "STALE_MODEL" });
    expect(backend.documents).toHaveLength(2);
    backend.reconnectAfterValidation = false;
    const recovered = await session.validate();
    expect(recovered.content.projectRevision).toBe(baseline.content.projectRevision + 1);
    expect(recovered.content.files).toEqual([{ file: "model/main.sysml", revision: 2 }]);
    expect(backend.documents).toHaveLength(3);
    const query = await session.findElement();
    expect(query.total).toBe(2);
    expect(query.content.projectRevision).toBe(recovered.content.projectRevision);
    expect(backend.calls.at(-1)?.model.generation).toBe(backend.generation);
    expect(backend.documents).toHaveLength(3);
  });

  it("rejects an answer produced while its backend model generation changes", async () => {
    const { session, backend } = await project();
    backend.reconnectDuringFind = true;
    await expect(session.findElement()).rejects.toMatchObject({ code: "STALE_MODEL" });
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]!.model.generation).toBeLessThan(backend.generation);
    backend.reconnectDuringFind = false;
    expect((await session.findElement()).total).toBe(2);
    expect(backend.documents).toHaveLength(2);
    expect(backend.calls[1]!.model.generation).toBe(backend.generation);
  });

  it("rejects cursors from another project session even with identical backend identities", async () => {
    const a = await project(),
      b = await project();
    const diagnostic = await a.session.validate({ limit: 1 });
    const query = await a.session.findElement({ limit: 1 });
    const library = await a.session.libraryLookup({ namespace: "FixtureLibrary", limit: 1 });
    await expect(b.session.validate({ cursor: diagnostic.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    await expect(b.session.findElement({ cursor: query.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    await expect(b.session.libraryLookup({ cursor: library.nextCursor! })).rejects.toMatchObject({
      code: "STALE_CURSOR",
    });
    expect(a.backend.documents).toHaveLength(1);
    expect(b.backend.documents).toHaveLength(0);
  });

  it("rejects an incompatible backend interface before starting a process", async () => {
    const { options } = await project();
    const backend = new AlternateBackend();
    backend.interfaceVersion = LANGUAGE_ENGINE_INTERFACE_VERSION + 1;
    expect(() => new ProjectSession(options, backend)).toThrowError(AdapterError);
    try {
      new ProjectSession(options, backend);
    } catch (error) {
      expect(error).toMatchObject({ code: "ENGINE_PROTOCOL_ERROR" });
    }
    expect(backend.connected).toBe(false);
    expect(backend.documents).toEqual([]);
  });
});

describe("backend integration boundaries", () => {
  it("rejects fabricated, foreign, wrong-scope and previous-generation OpenSysML handles", async () => {
    const options = {
      executable: process.execPath,
      args: [fileURLToPath(new URL("./query-engine.mjs", import.meta.url))],
      timeoutMs: 1500,
    };
    const first = new OpenSysMLBackend(options);
    const second = new OpenSysMLBackend(options);
    const signal = new AbortController().signal;
    const documents: ModelDocument[] = [{ name: "fixture.sysml", language: "sysml", content: "" }];
    try {
      const own = await first.validate(documents);
      const foreign = await second.validate(documents);
      const library = await first.openLibrary();
      expect((await first.findElement(own.model, {}, signal)).items).toHaveLength(3);
      expect((await first.libraryLookup(library, { namespace: "P" }, signal)).items).toHaveLength(
        3,
      );
      for (const model of [
        Object.freeze({ generation: first.generation }),
        foreign.model,
        library,
      ]) {
        await expect(first.findElement(model, {}, signal)).rejects.toMatchObject({
          code: "STALE_MODEL",
        });
      }
      await expect(
        first.libraryLookup(own.model, { namespace: "P" }, signal),
      ).rejects.toMatchObject({ code: "STALE_MODEL" });
      await expect(first.findElement(own.model, { name: "Crash" }, signal)).rejects.toMatchObject({
        code: "ENGINE_UNAVAILABLE",
      });
      await first.start();
      await expect(
        first.describeElement(own.model, { qualifiedName: "P::First" }, signal),
      ).rejects.toMatchObject({ code: "STALE_MODEL" });
      await expect(first.libraryLookup(library, { namespace: "P" }, signal)).rejects.toMatchObject({
        code: "STALE_MODEL",
      });
      const fresh = await first.validate(documents);
      expect((await first.findElement(fresh.model, {}, signal)).items).toHaveLength(3);
    } finally {
      first.close();
      second.close();
    }
  });

  it("rejects and disposes a backend that belongs to a different provider", async () => {
    const backend = new AlternateBackend();
    await backend.start();
    const fixture = alternateProvider(backend);
    const mismatched: LanguageEngineProvider = {
      ...fixture,
      id: "different-provider",
      languageService: { ...fixture.languageService, id: "different-provider" },
    };
    expect(() =>
      createLanguageBackend(mismatched, { executable: "unused-contract-fixture" }),
    ).toThrowError(expect.objectContaining({ code: "ENGINE_PROTOCOL_ERROR" }));
    expect(backend.closeCalls).toBe(1);
    expect(backend.connected).toBe(false);
    expect(backend.documents).toEqual([]);
  });
});
