// SPDX-License-Identifier: Apache-2.0
import { beforeEach, expect, it, vi } from "vitest";
import type * as VSCode from "vscode";
import type { RelationGraph, RelationGraphProtocol } from "@dryas/engine-adapter";

const host = vi.hoisted(() => ({
  receive: undefined as undefined | ((message: unknown) => Promise<void>),
  messages: [] as Record<string, unknown>[],
  opened: vi.fn(),
  version: 1,
}));
vi.mock("vscode", () => ({
  commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { joinPath: (_root: unknown, name: string) => name },
  ViewColumn: { One: 1, Beside: 2 },
  Range: class {
    constructor(..._args: unknown[]) {}
  },
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel() {
      this.token.isCancellationRequested = true;
    }
    dispose() {}
  },
  workspace: {
    onDidChangeTextDocument: () => ({ dispose() {} }),
    createFileSystemWatcher: () => ({
      onDidChange() {},
      onDidCreate() {},
      onDidDelete() {},
      dispose() {},
    }),
    openTextDocument: async () => ({ version: host.version, getText: () => "source" }),
  },
  window: {
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showTextDocument: host.opened,
    createWebviewPanel: (_type: string, title: string) => ({
      title,
      dispose() {},
      onDidDispose() {},
      webview: {
        html: "",
        cspSource: "self",
        asWebviewUri: (uri: string) => uri,
        onDidReceiveMessage: (receive: typeof host.receive) => {
          host.receive = receive;
        },
        postMessage: async (message: Record<string, unknown>) => {
          host.messages.push(message);
          return true;
        },
      },
    }),
  },
}));
import { RelationGraphs, type GraphSession } from "../src/relation-graphs.js";
import type { ContentNode } from "../src/project-tree.js";
const target = { uri: "file:///model.sysml", position: { line: 0, character: 0 } };
const origin = {
  uri: target.uri,
  range: { start: target.position, end: { line: 1, character: 0 } },
};
const graph: RelationGraph = {
  version: 1,
  center: "node",
  scope: { name: "Assembly", uri: target.uri, kind: "interconnection", documentVersion: 1 },
  nodes: [
    {
      id: "node",
      element: "Assembly",
      name: "Assembly",
      kind: "part",
      type: "",
      parent: null,
      origin,
    },
  ],
  edges: [],
  coverage: { complete: false, notices: [] },
};
beforeEach(() => {
  host.receive = undefined;
  host.messages = [];
  host.version = 1;
  host.opened.mockClear();
});
async function setup(load: RelationGraphProtocol["load"] = async () => graph) {
  const session: GraphSession = {
    capabilities: {},
    timeoutMs: 1000,
    current: () => true,
    toNative: () => target.uri,
    toEditor: (uri) => uri as unknown as VSCode.Uri,
    request: async () => null,
  };
  const controller = new RelationGraphs(
    { extensionUri: "extension" } as unknown as VSCode.ExtensionContext,
    { supports: () => true, load },
    () => session,
  );
  await controller.show({
    nodeType: "element",
    label: "Assembly",
    uri: "source",
    range: origin.range,
    folder: {},
  } as unknown as ContentNode);
  return controller;
}
it("navigates only result identities and ignores forged URIs and old revisions", async () => {
  const controller = await setup();
  await host.receive!({ type: "ready" });
  expect(controller.status()[0]?.stale).toBe(false);
  await host.receive!({ type: "source", id: "missing", uri: "command:untrusted", revision: 1 });
  await host.receive!({ type: "source", id: "node", revision: 0 });
  expect(host.opened).not.toHaveBeenCalled();
  await host.receive!({ type: "source", id: "node", revision: 1 });
  expect(host.opened).toHaveBeenCalledWith(target.uri, expect.anything());
  controller.invalidate();
  await host.receive!({ type: "source", id: "node", revision: 1 });
  expect(host.opened).toHaveBeenCalledTimes(1);
  controller.dispose();
});
it("does not publish a late response after sources change", async () => {
  let finish!: (value: RelationGraph) => void;
  const controller = await setup(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = host.receive!({ type: "ready" });
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  controller.invalidate();
  finish(graph);
  await pending;
  expect(host.messages.some((m) => m.type === "graph")).toBe(false);
  controller.dispose();
});
it("rejects a rendering from an old buffer version", async () => {
  host.version = 2;
  const controller = await setup();
  await host.receive!({ type: "ready" });
  expect(host.messages.some((m) => m.type === "graph")).toBe(false);
  expect(controller.status()[0]?.stale).toBe(true);
  controller.dispose();
});
it("explores and returns using host-held source locations", async () => {
  const load = vi.fn(async () => graph);
  const controller = await setup(load);
  await host.receive!({ type: "ready" });
  await host.receive!({ type: "explore", id: "node", revision: 1 });
  expect(load).toHaveBeenLastCalledWith(expect.anything(), target);
  expect(host.messages.at(-1)?.canBack).toBe(true);
  await host.receive!({ type: "back", revision: 2 });
  expect(host.messages.at(-1)?.canBack).toBe(false);
  controller.dispose();
});
