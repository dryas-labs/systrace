// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, mkdir, mkdtemp, copyFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";
import {
  DEFAULT_LANGUAGE_ENGINE_PROVIDER,
  engineEnvironment,
} from "../packages/engine-adapter/dist/index.js";
import { loadConfig, root } from "./config.mjs";

const config = await loadConfig();
await mkdir(resolve(root, ".tmp"), { recursive: true });
const folder = await mkdtemp(resolve(root, ".tmp/relation-smoke-"));
const file = resolve(folder, "examples.sysml");
await copyFile(resolve(root, "test/fixtures/relation-graph/model/examples.sysml"), file);
const text = await readFile(file, "utf8"),
  uri = pathToFileURL(file).href;
const child = spawn(config.engine.lspPath, ["-strict", "-no-record-cache"], {
  stdio: "pipe",
  windowsHide: true,
  env: engineEnvironment(),
});
const connection = createMessageConnection(
  new StreamMessageReader(child.stdout),
  new StreamMessageWriter(child.stdin),
);
connection.onRequest("workspace/configuration", () => [null]);
connection.listen();
const timer = setTimeout(() => {
  child.kill();
}, 60000);
const protocol = DEFAULT_LANGUAGE_ENGINE_PROVIDER.languageService.relationGraph;
const target = async (name) => {
  const symbols = await connection.sendRequest("textDocument/documentSymbol", {
    textDocument: { uri },
  });
  const flatten = (items) => items.flatMap((item) => [item, ...flatten(item.children || [])]);
  const matches = flatten(symbols).filter((symbol) => symbol.name === name);
  assert.equal(matches.length, 1, `The native outline identifies ${name}`);
  const range = matches[0].selectionRange ?? matches[0].location.range;
  return { uri, position: range.start, range };
};
const evidence = [];
try {
  const initialized = await connection.sendRequest("initialize", {
    processId: null,
    rootUri: pathToFileURL(folder).href,
    capabilities: {
      experimental: protocol.experimentalClientCapabilities,
      textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
    },
  });
  assert(protocol.supports(initialized.capabilities));
  await connection.sendNotification("initialized", {});
  await connection.sendNotification("textDocument/didOpen", {
    textDocument: { uri, languageId: "sysml", version: 1, text },
  });
  const request = (method, params) => connection.sendRequest(method, params);
  for (const [name, kind] of [
    ["LampContext", "connection"],
    ["InterfaceContext", "connection"],
    ["Transfer", "flow"],
    ["Controller", "transition"],
  ]) {
    const graph = await protocol.load({ request }, await target(name));
    assert(
      graph.edges.some((e) => e.kind === kind && e.evidence.origin),
      `${name} exposes ${kind} and its source`,
    );
    assert(graph.nodes.some((n) => n.id === graph.center && n.name.includes(name)));
    assert.equal(graph.coverage.complete, false);
    if (kind === "connection") {
      const label = name === "LampContext" ? "command" : "link";
      assert(graph.edges.some((e) => e.kind === kind && e.label === label));
    }
    if (name === "Transfer") {
      const flow = graph.edges.find((e) => e.kind === "flow");
      const succession = graph.edges.find((e) => e.kind === "succession");
      assert(flow && succession);
      assert.notEqual(flow.id, succession.id);
      assert.equal(flow.element, "RelationExamples::Transfer::delivered");
      assert.equal(flow.element, succession.element);
      assert.equal(flow.label, "value to value");
      assert.deepEqual(flow.evidence.origin, succession.evidence.origin);
      assert.equal(graph.nodes.find((n) => n.id === flow.source)?.name, "produce");
      assert.equal(graph.nodes.find((n) => n.id === flow.target)?.name, "consume");
      assert.equal(flow.source, succession.source);
      assert.equal(flow.target, succession.target);
    }
    evidence.push({ name, graph });
  }
  const graph = await protocol.load({ request }, await target("lamp"));
  assert.equal(graph.nodes.find((n) => n.id === graph.center).name, "lamp");
  assert.equal(graph.scope.name, "RelationExamples::LampContext");
  const changed = text.replace("lamp {", "light { ");
  await connection.sendNotification("textDocument/didChange", {
    textDocument: { uri, version: 2 },
    contentChanges: [{ text: changed }],
  });
  const updated = await protocol.load({ request }, await target("LampContext"));
  assert.equal(updated.scope.documentVersion, 2);
  assert(updated.nodes.some((n) => n.name === "light"));
  assert(!updated.nodes.some((n) => n.name === "lamp"));
  await writeFile(resolve(folder, "results.json"), JSON.stringify(evidence, null, 2));
  console.log(
    "Relation graph native checks passed: connection, flow, succession, transitions, source origins, leaf selection and unsaved updates.",
  );
} finally {
  clearTimeout(timer);
  connection.dispose();
  child.kill();
}
