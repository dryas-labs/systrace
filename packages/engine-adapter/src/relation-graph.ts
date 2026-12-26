// SPDX-License-Identifier: Apache-2.0
/** Editor coordinates are zero-based UTF-16. Identities are valid for this snapshot only. */
export interface GraphPosition {
  line: number;
  character: number;
}
export interface GraphRange {
  start: GraphPosition;
  end: GraphPosition;
}
export interface GraphOrigin {
  uri: string;
  range: GraphRange;
  selectionRange?: GraphRange | undefined;
  digest?: string | undefined;
}
export interface GraphTarget {
  uri: string;
  position: GraphPosition;
  /** Extent returned by the outline, which may cover the name or the whole declaration. */
  range?: GraphRange;
}
export interface RelationNode {
  id: string;
  /** Native declaration identity, distinct from the rendering-local node ID. */
  element: string | null;
  name: string;
  kind: string;
  type: string;
  parent: string | null;
  origin: GraphOrigin | null;
}
/** A pin on an endpoint node. Its id is local to that rendering. */
export interface RelationPort {
  id: string;
  name: string;
  elementId?: string | undefined;
  direction?: string | undefined;
  type?: string | undefined;
}
export interface RelationEdge {
  id: string;
  kind: string;
  source: string;
  target: string;
  sourcePort?: RelationPort | undefined;
  targetPort?: RelationPort | undefined;
  label: string;
  directed: boolean;
  element: string | null;
  evidence: { kind: "declaration" | "rendering"; origin: GraphOrigin | null };
}
export interface RelationGraph {
  version: 1;
  center: string;
  scope: { name: string; kind: string; uri: string; documentVersion: number };
  nodes: RelationNode[];
  edges: RelationEdge[];
  coverage: { complete: false; notices: string[] };
}
export interface GraphTransport {
  request(method: string, params: unknown): Promise<unknown>;
}
export interface RelationGraphProtocol {
  readonly experimentalClientCapabilities?: Record<string, unknown>;
  supports(capabilities: unknown): boolean;
  sourceMatches?(origin: GraphOrigin, text: string): boolean;
  load(transport: GraphTransport, target: GraphTarget): Promise<RelationGraph>;
}

/** Presentation traversal only: never creates semantic edges or resolves names. */
export function graphNeighborhood(graph: RelationGraph, depth: number): RelationGraph {
  const reached = new Set([graph.center]);
  for (let step = 0; step < Math.max(1, Math.min(3, depth)); step++) {
    const next = new Set(reached);
    for (const edge of graph.edges) {
      if (reached.has(edge.source)) next.add(edge.target);
      if (reached.has(edge.target)) next.add(edge.source);
    }
    for (const id of next) reached.add(id);
  }
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => reached.has(n.id)),
    edges: graph.edges.filter((e) => reached.has(e.source) && reached.has(e.target)),
    coverage: {
      complete: false,
      notices: [
        ...graph.coverage.notices,
        ...(reached.size < graph.nodes.length
          ? [
              `Showing ${reached.size} of ${graph.nodes.length} nodes in this rendering scope. Increase depth to see more.`,
            ]
          : []),
      ],
    },
  };
}
