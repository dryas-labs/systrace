// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { createHash } from "node:crypto";
import { AdapterError } from "../../errors.js";
import type {
  GraphPosition,
  GraphTarget,
  GraphTransport,
  RelationGraph,
  RelationGraphProtocol,
} from "../../relation-graph.js";

const position = z.object({
  line: z.number().int().nonnegative(),
  character: z.number().int().nonnegative(),
});
const range = z.object({ start: position, end: position });
const origin = z.object({
  uri: z.string().min(1),
  range,
  selectionRange: range.optional(),
  digest: z.string().optional(),
});
const port = z.object({
  id: z.string().min(1),
  name: z.string(),
  elementId: z.string().optional(),
  direction: z.string().optional(),
  type: z.string().optional(),
});
const node = z.object({
  id: z.string().min(1),
  name: z.string(),
  kind: z.string(),
  type: z.string().default(""),
  fqn: z.string().optional(),
  parent: z.string().optional(),
  ports: z.array(port).default([]),
  origin: origin.optional(),
});
const edge = z.object({
  from: z.string(),
  to: z.string(),
  fromPort: z.string().optional(),
  toPort: z.string().optional(),
  kind: z.string(),
  label: z.string().default(""),
  fqn: z.string().optional(),
  origin: origin.optional(),
});
const rendering = z.object({
  kind: z.string(),
  version: z.number().int(),
  nodes: z.array(node).max(10000).default([]),
  edges: z.array(edge).max(20000).default([]),
  notices: z.array(z.string()).default([]),
});
type NativeNode = z.infer<typeof node>;
type NativeRendering = z.infer<typeof rendering>;
const compare = (a: GraphPosition, b: GraphPosition) =>
  a.line - b.line || a.character - b.character;
function sameUri(a: string, b: string): boolean {
  const key = (value: string) => {
    const uri = new URL(value);
    const path = decodeURIComponent(uri.pathname).replace(
      /^\/([A-Z]):\//u,
      (_match, drive: string) => `/${drive.toLowerCase()}:/`,
    );
    return `${uri.protocol}//${uri.hostname}${path}${uri.search}`;
  };
  return key(a) === key(b);
}

function locate(nodes: NativeNode[], target: GraphTarget): NativeNode {
  const matches = nodes
    .filter((n) => {
      if (!n.origin || !sameUri(n.origin.uri, target.uri)) return false;
      const declaration = n.origin.range;
      const identifier = n.origin.selectionRange;
      if (target.range)
        return [declaration, identifier].some(
          (r) =>
            r &&
            compare(r.start, target.range!.start) === 0 &&
            compare(r.end, target.range!.end) === 0,
        );
      // DocumentSymbol.selectionRange can span the whole declaration in the
      // existing engine; render.origin.selectionRange instead spans its name.
      // Accept an exact declaration start, not arbitrary enclosing body text.
      return (
        compare(declaration.start, target.position) === 0 ||
        (!!identifier &&
          compare(identifier.start, target.position) <= 0 &&
          compare(target.position, identifier.end) < 0)
      );
    })
    .sort(
      (a, b) =>
        compare(b.origin!.range.start, a.origin!.range.start) ||
        compare(a.origin!.range.end, b.origin!.range.end),
    );
  const found = matches[0];
  if (!found)
    throw new AdapterError(
      "UNSUPPORTED_CAPABILITY",
      "The language engine did not expose this declaration in its structure view. Select a containing part, action or state.",
    );
  if (
    matches[1] &&
    compare(found.origin!.range.start, matches[1].origin!.range.start) === 0 &&
    compare(found.origin!.range.end, matches[1].origin!.range.end) === 0
  )
    throw new AdapterError(
      "AMBIGUOUS_ELEMENT",
      "The language engine returned ambiguous declarations at this location.",
    );
  return found;
}
function family(kind: string): "state" | "action" | "interconnection" | "tree" {
  if (/^state(?: |$)/u.test(kind)) return "state";
  if (/^(action|perform|send|accept|decision|merge|fork|join|loop|if|terminate)(?: |$)/u.test(kind))
    return "action";
  if (/^(part|port|interface|connection)(?: |$)/u.test(kind)) return "interconnection";
  return "tree";
}
async function render(
  transport: GraphTransport,
  uri: string,
  view: string,
): Promise<NativeRendering> {
  const parsed = rendering.safeParse(
    await transport.request("opensysml/render", { textDocument: { uri }, view, form: "text" }),
  );
  if (!parsed.success)
    throw new AdapterError(
      "ENGINE_PROTOCOL_ERROR",
      "The language engine returned invalid graph data.",
    );
  const ids = new Set(parsed.data.nodes.map((n) => n.id));
  if (
    ids.size !== parsed.data.nodes.length ||
    parsed.data.edges.some((e) => !ids.has(e.from) || !ids.has(e.to)) ||
    parsed.data.nodes.some((n) => n.parent && !ids.has(n.parent))
  )
    throw new AdapterError(
      "ENGINE_PROTOCOL_ERROR",
      "The language engine graph contains duplicate identities or missing endpoints.",
    );
  return parsed.data;
}

// The native rendering response spells qualified names in textual notation,
// while its pseudo-view request looks up display identities. Translate this
// protocol spelling only; name resolution remains in the language engine.
function renderingIdentity(fqn: string): string {
  return fqn.replace(/'((?:\\.|[^'\\])*)'/gu, (_match, name: string) =>
    name.replace(
      /\\(.)/gu,
      (_escape, char: string) => ({ n: "\n", r: "\r", t: "\t" })[char] ?? char,
    ),
  );
}

// The renderer may omit the label of a named connection. Preserve quoted segments
// in its native FQN so that 'control::signal' remains a single name.
function connectionName(fqn: string): string {
  const segment = /(?:^|::)('(?:\\.|[^'\\])*'|[^:']+)$/u.exec(fqn)?.[1];
  return segment ? renderingIdentity(segment) : "";
}

function relationEdges(view: NativeRendering): RelationGraph["edges"] {
  const ports = new Map(view.nodes.map((n) => [n.id, new Map(n.ports.map((p) => [p.id, p]))]));
  if (view.nodes.some((n) => ports.get(n.id)?.size !== n.ports.length))
    throw new AdapterError(
      "ENGINE_PROTOCOL_ERROR",
      "The language engine returned duplicate pin identities.",
    );
  const edges: RelationGraph["edges"] = [];
  for (const e of view.edges) {
    const sourcePort = e.fromPort ? ports.get(e.from)?.get(e.fromPort) : undefined;
    const targetPort = e.toPort ? ports.get(e.to)?.get(e.toPort) : undefined;
    if ((e.fromPort && !sourcePort) || (e.toPort && !targetPort))
      throw new AdapterError(
        "ENGINE_PROTOCOL_ERROR",
        "The language engine returned an unknown endpoint pin.",
      );
    const endpoints = {
      source: e.from,
      target: e.to,
      element: e.fqn || null,
      evidence: {
        kind: e.origin ? ("declaration" as const) : ("rendering" as const),
        origin: e.origin ?? null,
      },
    };
    // Older renderings supply these two relations separately. A combined edge
    // represents both with one declaration, and only its flow joins the pins.
    const combined = e.kind === "succession flow";
    if (combined)
      edges.push({
        ...endpoints,
        id: "relation-" + edges.length,
        kind: "succession",
        label: "",
        directed: true,
      });
    const kind = combined ? "flow" : e.kind;
    let label = combined ? e.label.replace(/^«succession flow»\s*/u, "") : e.label;
    if (!label && kind === "flow")
      label = [sourcePort?.name, targetPort?.name].filter(Boolean).join(" to ");
    if (!label && kind === "connection" && e.fqn) label = connectionName(e.fqn);
    edges.push({
      ...endpoints,
      id: "relation-" + edges.length,
      kind,
      label,
      directed: !["connection", "binding"].includes(kind),
      sourcePort,
      targetPort,
    });
  }
  return edges;
}

/** Combines existing native renderings. Does not parse text or invent semantic relationships. */
export const OPEN_SYSML_RELATION_GRAPH: RelationGraphProtocol = {
  experimentalClientCapabilities: { openSysmlCrossDocumentLayout: true },
  sourceMatches: (origin, text) =>
    !origin.digest ||
    createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32) === origin.digest,
  supports(capabilities) {
    const parsed = z
      .object({ experimental: z.object({ openSysmlRenderForms: z.array(z.string()) }) })
      .safeParse(capabilities);
    return parsed.success && parsed.data.experimental.openSysmlRenderForms.includes("text");
  },
  async load(transport, target) {
    const structure = await render(transport, target.uri, "#tree");
    const selected = locate(structure.nodes, target);
    let scope = selected;
    const kind = family(selected.kind);
    const seen = new Set([scope.id]);
    let ancestor = structure.nodes.find((n) => n.id === scope.parent);
    // A container's view supplies incident connections and nested behavior transitions.
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      if (family(ancestor.kind) !== kind || kind === "tree") break;
      if (ancestor.fqn) scope = ancestor;
      ancestor = structure.nodes.find((n) => n.id === ancestor!.parent);
    }
    if (!scope.fqn)
      throw new AdapterError(
        "UNSUPPORTED_CAPABILITY",
        "This declaration has no addressable rendering scope. Select a named containing element.",
      );
    const view = await render(transport, target.uri, `#${kind}:${renderingIdentity(scope.fqn)}`);
    if (view.version !== structure.version)
      throw new AdapterError(
        "STALE_MODEL",
        "The document changed while its relations were being collected. Refresh the graph.",
      );
    const edgeCount =
      view.edges.length +
      view.edges.filter((e) => e.kind === "succession flow").length +
      view.nodes.filter((n) => n.parent).length;
    if (view.nodes.length > 500 || edgeCount > 2000)
      throw new AdapterError(
        "LIMIT_EXCEEDED",
        "This rendering scope exceeds 500 nodes or 2000 edges. Select a smaller containing element.",
      );
    const center = view.nodes.find(
      (n) =>
        n.origin &&
        selected.origin &&
        sameUri(n.origin.uri, selected.origin.uri) &&
        compare(n.origin.range.start, selected.origin.range.start) === 0 &&
        compare(n.origin.range.end, selected.origin.range.end) === 0,
    );
    if (!center)
      throw new AdapterError(
        "UNSUPPORTED_CAPABILITY",
        "This element is omitted by the language engine's selected rendering. Select a containing element.",
      );
    const graph: RelationGraph = {
      version: 1,
      center: center.id,
      scope: { name: scope.fqn, kind, uri: target.uri, documentVersion: view.version },
      nodes: view.nodes.map((n) => ({
        id: n.id,
        element: n.fqn || null,
        name:
          (n.id === center.id ? selected.name : n.fqn === scope.fqn ? scope.name : n.name) ||
          "(unnamed)",
        kind: n.kind,
        type: n.type,
        parent: n.parent || null,
        origin: n.origin ?? null,
      })),
      edges: relationEdges(view),
      coverage: {
        complete: false,
        notices: [
          ...view.notices,
          "Relations are limited to the language engine's rendering scope. Types, inheritance, execution references, requirements and other omitted relations are not exhaustively queried.",
        ],
      },
    };
    for (const n of graph.nodes)
      if (n.parent)
        graph.edges.push({
          id: `membership-${n.id}`,
          kind: "view-containment",
          source: n.parent,
          target: n.id,
          label: "contains",
          directed: true,
          element: null,
          evidence: { kind: "rendering", origin: n.origin },
        });
    return graph;
  },
};
