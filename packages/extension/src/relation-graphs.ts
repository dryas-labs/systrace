// SPDX-License-Identifier: Apache-2.0
import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import {
  AdapterError,
  publicError,
  type GraphOrigin,
  type RelationGraph,
  type RelationGraphProtocol,
  type GraphTarget,
} from "@dryas/engine-adapter";
import { isContentNode, type ProjectNode } from "./project-tree.js";

export interface GraphSession {
  capabilities: unknown;
  timeoutMs: number;
  current(): boolean;
  toNative(uri: vscode.Uri): string;
  toEditor(uri: string): vscode.Uri;
  request(method: string, params: unknown, token: vscode.CancellationToken): Promise<unknown>;
}
interface Page {
  panel: vscode.WebviewPanel;
  folder: vscode.WorkspaceFolder;
  target: GraphTarget;
  graph?: RelationGraph;
  session?: GraphSession;
  history: GraphTarget[];
  request: number;
  revision: number;
  stale: boolean;
  disposed: boolean;
  cancellation?: vscode.CancellationTokenSource;
}

/** Read-only pages; navigation resolves IDs against the host's last result, never a webview URI. */
export class RelationGraphs implements vscode.Disposable {
  private readonly pages = new Set<Page>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private epoch = 0;
  private watching = false;
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly protocol: RelationGraphProtocol | undefined,
    private readonly session: (folder: vscode.WorkspaceFolder) => GraphSession,
  ) {
    this.subscriptions.push(
      vscode.commands.registerCommand("dryas.showRelations", (node?: ProjectNode) =>
        this.show(node),
      ),
    );
  }
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length && ["sysml", "kerml"].includes(event.document.languageId))
          this.invalidate();
      }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher("**/*.{sysml,kerml}");
    watcher.onDidChange(() => this.invalidate());
    watcher.onDidCreate(() => this.invalidate());
    watcher.onDidDelete(() => this.invalidate());
    this.subscriptions.push(watcher);
  }
  invalidate(): void {
    this.epoch++;
    for (const page of this.pages) {
      page.stale = true;
      page.cancellation?.cancel();
      void page.panel.webview.postMessage({
        type: "stale",
        message:
          "Model sources or the language service changed. Refresh before exploring or opening an old source location.",
      });
    }
  }
  status() {
    return [...this.pages].map((page) => ({
      title: page.panel.title,
      stale: page.stale,
      documentVersion: page.graph?.scope.documentVersion,
      center: page.graph?.nodes.find((n) => n.id === page.graph?.center)?.element,
      nodes: page.graph?.nodes.length ?? 0,
      relations: page.graph?.edges.map((e) => e.kind) ?? [],
    }));
  }
  async show(node?: ProjectNode): Promise<void> {
    if (!node || !isContentNode(node) || node.nodeType !== "element" || !node.uri || !node.range) {
      await vscode.window.showInformationMessage(
        "Select a model element in Systrace: Projects and choose Show Relations.",
      );
      return;
    }
    try {
      const session = this.session(node.folder);
      if (!this.protocol?.supports(session.capabilities))
        throw new AdapterError(
          "UNSUPPORTED_CAPABILITY",
          "This language service does not expose supported relation renderings.",
        );
      this.watch();
      const target = {
        uri: session.toNative(node.uri),
        position: { line: node.range.start.line, character: node.range.start.character },
        range: {
          start: { line: node.range.start.line, character: node.range.start.character },
          end: { line: node.range.end.line, character: node.range.end.character },
        },
      };
      const panel = vscode.window.createWebviewPanel(
        "systrace.relations",
        `Relations: ${node.label}`,
        vscode.ViewColumn.Beside,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
        },
      );
      const page: Page = {
        panel,
        folder: node.folder,
        target,
        history: [],
        request: 0,
        revision: 0,
        stale: true,
        disposed: false,
      };
      this.pages.add(page);
      panel.onDidDispose(() => {
        page.disposed = true;
        page.cancellation?.cancel();
        this.pages.delete(page);
      });
      panel.webview.onDidReceiveMessage((message) => this.receive(page, message));
      const nonce = randomUUID().replaceAll("-", "");
      const resource = (name: string) =>
        panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", name));
      panel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${resource("relation-graph.css")}"></head><body>
        <header><button id="back" disabled>Back</button><strong id="title">Relations</strong><button id="refresh">Refresh</button></header>
        <nav aria-label="Exploration history" id="history"></nav>
        <div class="toolbar"><label>Depth <select id="depth"><option value="1">1</option><option value="2" selected>2</option><option value="3">3</option></select></label><button id="zoom-out" aria-label="Zoom out">−</button><button id="zoom-in" aria-label="Zoom in">+</button><button id="fit">Fit</button><span id="scope"></span></div>
        <p id="status" role="status">Loading relations…</p><div id="canvas"><svg id="graph" role="group" aria-label="Semantic relation graph"></svg></div>
        <section id="details" aria-label="Selected relation or element"></section><details id="coverage"><summary>Scope and limitations</summary><ul id="notices"></ul></details>
        <div id="menu" role="menu" hidden><button id="menu-explore" role="menuitem">Explore from here</button><button id="menu-source" role="menuitem">Open source</button></div>
        <script nonce="${nonce}" src="${resource("relation-graph.js")}"></script></body></html>`;
    } catch (error) {
      await vscode.window.showWarningMessage(publicError(error).message);
    }
  }
  private async load(page: Page, target = page.target, push = false): Promise<void> {
    const request = ++page.request;
    page.cancellation?.cancel();
    const cancellation = new vscode.CancellationTokenSource();
    page.cancellation = cancellation;
    const epoch = this.epoch;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const session = this.session(page.folder);
      if (!this.protocol?.supports(session.capabilities))
        throw new AdapterError(
          "UNSUPPORTED_CAPABILITY",
          "The current language service cannot provide this graph.",
        );
      page.stale = true;
      await page.panel.webview.postMessage({ type: "loading" });
      const document = await vscode.workspace.openTextDocument(session.toEditor(target.uri));
      const version = document.version;
      const graph = await Promise.race([
        this.protocol.load(
          { request: (method, params) => session.request(method, params, cancellation.token) },
          target,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            cancellation.cancel();
            reject(
              new AdapterError(
                "TIMEOUT",
                "The relation query exceeded its deadline. Refresh to retry.",
              ),
            );
          }, session.timeoutMs);
        }),
      ]);
      if (page.disposed || request !== page.request) return;
      if (
        epoch !== this.epoch ||
        document.version !== version ||
        graph.scope.documentVersion !== version ||
        !session.current() ||
        cancellation.token.isCancellationRequested
      )
        throw new AdapterError(
          "STALE_MODEL",
          "The model changed while loading relations. Refresh the graph.",
        );
      if (push) page.history = [...page.history, page.target].slice(-30);
      page.target = target;
      page.graph = graph;
      page.session = session;
      page.stale = false;
      page.revision++;
      page.panel.title = `Relations: ${graph.nodes.find((n) => n.id === graph.center)!.name}`;
      await page.panel.webview.postMessage({
        type: "graph",
        graph,
        revision: page.revision,
        canBack: !!page.history.length,
      });
    } catch (error) {
      if (!page.disposed && request === page.request) {
        page.stale = true;
        await page.panel.webview.postMessage({
          type: "error",
          message: publicError(error).message,
        });
      }
    } finally {
      clearTimeout(timer);
      cancellation.dispose();
      if (page.cancellation === cancellation) delete page.cancellation;
    }
  }
  private async receive(page: Page, message: unknown): Promise<void> {
    if (page.disposed || !message || typeof message !== "object" || !("type" in message)) return;
    const m = message as Record<string, unknown>;
    if (m.type === "ready" || m.type === "refresh") {
      await this.load(page);
      return;
    }
    if (page.stale || m.revision !== page.revision || !page.graph || !page.session?.current())
      return;
    if (m.type === "back") {
      const previous = page.history.at(-1);
      if (previous) {
        page.history.pop();
        await this.load(page, previous);
      }
      return;
    }
    if (typeof m.id !== "string") return;
    const node = page.graph.nodes.find((n) => n.id === m.id),
      edge = page.graph.edges.find((e) => e.id === m.id);
    const origin = m.entity === "edge" ? edge?.evidence.origin : node?.origin;
    if (!origin) return;
    try {
      await this.checkOrigin(page, origin);
      if (m.type === "source") {
        const selected = origin.selectionRange ?? origin.range;
        await vscode.window.showTextDocument(page.session.toEditor(origin.uri), {
          preview: true,
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(
            selected.start.line,
            selected.start.character,
            selected.end.line,
            selected.end.character,
          ),
        });
      } else if (m.type === "explore" && node)
        await this.load(
          page,
          { uri: origin.uri, position: (origin.selectionRange ?? origin.range).start },
          true,
        );
    } catch (error) {
      page.stale = true;
      await page.panel.webview.postMessage({ type: "error", message: publicError(error).message });
    }
  }
  private async checkOrigin(page: Page, origin: GraphOrigin): Promise<void> {
    const session = page.session!;
    if (!session.current() || page.stale)
      throw new AdapterError("STALE_MODEL", "Refresh the graph before navigating.");
    const document = await vscode.workspace.openTextDocument(session.toEditor(origin.uri));
    if (this.protocol?.sourceMatches && !this.protocol.sourceMatches(origin, document.getText()))
      throw new AdapterError(
        "STALE_MODEL",
        "The source no longer matches this relation's evidence. Refresh the graph.",
      );
    if (!session.current() || page.stale)
      throw new AdapterError(
        "STALE_MODEL",
        "The source changed. Refresh the graph before navigating.",
      );
  }
  dispose(): void {
    for (const page of this.pages) {
      page.cancellation?.cancel();
      page.panel.dispose();
    }
    this.pages.clear();
    this.subscriptions.forEach((s) => s.dispose());
  }
}
