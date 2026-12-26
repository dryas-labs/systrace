// SPDX-License-Identifier: Apache-2.0
import * as vscode from "vscode";
import assert from "node:assert/strict";
import type { ProjectNode, ContentNode } from "../../packages/extension/src/project-tree.js";

interface GraphStatus {
  stale: boolean;
  center?: string;
  nodes: number;
  relations: string[];
  documentVersion?: number;
}
export async function checkRelations(folder: vscode.WorkspaceFolder): Promise<void> {
  const extension = vscode.extensions.getExtension("dryas-labs.systrace")!;
  const status = () =>
    (extension.exports as { getRelationGraphStatus(): GraphStatus[] }).getRelationGraphStatus();
  const uri = vscode.Uri.joinPath(folder.uri, "model", "relation-check.sysml");
  const source =
    "package GraphHost { port def Port; part def Assembly { part a { port p : Port; } part b { port p : ~Port; } interface wire connect a.p to b.p; } }\n";
  await vscode.workspace.fs.writeFile(uri, Buffer.from(source));
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document);
  const tree = (
    extension.exports as {
      getProjectTree(): { getChildren(node?: ProjectNode): Promise<ProjectNode[]> };
    }
  ).getProjectTree();
  async function findElement(parent: ProjectNode): Promise<ContentNode | undefined> {
    for (const node of await tree.getChildren(parent)) {
      if (!("nodeType" in node)) continue;
      if (
        node.nodeType === "element" &&
        node.uri?.toString() === uri.toString() &&
        node.label === "a"
      )
        return node;
      if (
        ["source", "directory"].includes(node.nodeType) ||
        (["file", "element"].includes(node.nodeType) && node.uri?.toString() === uri.toString())
      ) {
        const found = await findElement(node);
        if (found) return found;
      }
    }
    return undefined;
  }
  let command: ContentNode | undefined;
  const treeDeadline = Date.now() + 10000;
  while (!command && Date.now() < treeDeadline) {
    command = await findElement(folder);
    if (!command) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(command, "The actual project tree exposes the child declaration");
  await vscode.commands.executeCommand("dryas.showRelations", command);
  const until = Date.now() + 30000;
  while (
    Date.now() < until &&
    !status().some((s) => !s.stale && s.center === "GraphHost::Assembly::a")
  )
    await new Promise((resolve) => setTimeout(resolve, 100));
  const graph = status().find((s) => !s.stale && s.center === "GraphHost::Assembly::a");
  assert(graph, "Native graph loaded through the extension and its webview ready handshake");
  assert(graph.relations.includes("connection"), "Native connection reaches the graph");
  assert(graph.nodes >= 5, "Parts and ports are present");
  const edit = new vscode.WorkspaceEdit();
  edit.insert(uri, new vscode.Position(0, 0), "// Unsaved change\n");
  assert(await vscode.workspace.applyEdit(edit));
  assert(document.isDirty);
  assert(
    status().every((s) => s.stale),
    "Unsaved model edit invalidates graph navigation",
  );
  for (const group of vscode.window.tabGroups.all) {
    const tabs = group.tabs.filter(
      (tab) =>
        tab.input instanceof vscode.TabInputWebview &&
        tab.input.viewType.includes("systrace.relations"),
    );
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
  }
}
