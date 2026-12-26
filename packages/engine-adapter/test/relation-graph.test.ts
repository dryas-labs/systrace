// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { OPEN_SYSML_RELATION_GRAPH as protocol } from "../src/backends/opensysml/relation-graph.js";
import { graphNeighborhood, type GraphTransport } from "../src/relation-graph.js";
const uri = "file:///model.sysml";
const at = (line: number) => ({
  uri,
  range: { start: { line, character: 0 }, end: { line, character: 25 } },
  selectionRange: { start: { line, character: 5 }, end: { line, character: 12 } },
});
const nodes = [
  { id: "root", name: "System", fqn: "P::System", kind: "part def", origin: at(0) },
  { id: "a", name: "a", fqn: "P::System::a", kind: "part", parent: "root", origin: at(1) },
  { id: "b", name: "b", fqn: "P::System::b", kind: "part", parent: "root", origin: at(2) },
];
function transport(
  edit?: (response: Record<string, unknown>, view: string) => void,
): GraphTransport {
  return {
    request: async (_method, params) => {
      const view = (params as { view: string }).view;
      const response = {
        version: 1,
        kind: view === "#tree" ? "tree" : "interconnection",
        nodes,
        edges:
          view === "#tree"
            ? []
            : [
                { from: "a", to: "b", kind: "flow", label: "value", origin: at(3) },
                { from: "a", to: "b", kind: "succession", label: "", origin: at(3) },
              ],
        notices: ["A hidden endpoint was omitted."],
      };
      edit?.(response, view);
      return response;
    },
  };
}
describe("relation graph boundary", () => {
  it("accepts an outline declaration range that starts before the identifier", async () => {
    const graph = await protocol.load(transport(), {
      uri,
      position: at(1).range.start,
      range: at(1).range,
    });
    expect(graph.center).toBe("a");
    expect((await protocol.load(transport(), { uri, position: at(1).range.start })).center).toBe(
      "a",
    );
    expect(
      (
        await protocol.load(transport(), {
          uri,
          position: at(1).selectionRange.start,
          range: at(1).selectionRange,
        })
      ).center,
    ).toBe("a");
  });
  it("does not substitute a containing declaration for stale outline coordinates", async () => {
    const input = transport((r) => {
      r.nodes = nodes.map((n) =>
        n.id === "root"
          ? {
              ...n,
              origin: { ...at(0), range: { start: at(0).range.start, end: at(5).range.end } },
            }
          : n,
      );
    });
    await expect(
      protocol.load(input, {
        uri,
        position: at(1).range.start,
        range: { start: at(1).range.start, end: at(3).range.end },
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await expect(
      protocol.load(input, { uri, position: { line: 1, character: 20 } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });
  it("translates native quoted names for the existing pseudo-view request", async () => {
    const views: string[] = [];
    const input = transport((r, view) => {
      views.push(view);
      r.nodes = nodes.map((n) => (n.id === "root" ? { ...n, fqn: "'Package Name'::System" } : n));
    });
    await protocol.load(input, { uri, position: { line: 1, character: 5 } });
    expect(views).toEqual(["#tree", "#interconnection:Package Name::System"]);
  });
  it("checks source evidence against the native text fingerprint", () => {
    const text = "// model\n";
    const origin = {
      ...at(0),
      digest: createHash("sha256").update(text).digest("hex").slice(0, 32),
    };
    expect(protocol.sourceMatches!(origin, text)).toBe(true);
    expect(protocol.sourceMatches!(origin, text + " ")).toBe(false);
  });
  it("keeps distinct semantics from the same source and preserves scope notices", async () => {
    const graph = await protocol.load(transport(), { uri, position: { line: 1, character: 5 } });
    expect(graph.center).toBe("a");
    expect(graph.scope.name).toBe("P::System");
    expect(graph.edges.filter((e) => e.source === "a").map((e) => e.kind)).toEqual([
      "flow",
      "succession",
    ]);
    expect(graph.edges.find((e) => e.kind === "view-containment")?.label).toBe("contains");
    expect(graph.coverage.complete).toBe(false);
    expect(graph.coverage.notices[0]).toContain("omitted");
    expect(graphNeighborhood(graph, 1).nodes).toHaveLength(3);
  });
  it("projects a combined succession flow as two traversable relations with common evidence", async () => {
    const input = transport((r, view) => {
      if (view === "#tree") return;
      r.nodes = nodes.map((n) => ({
        ...n,
        ports: [{ id: n.id + ".0", name: n.id === "a" ? "outValue" : "inValue" }],
      }));
      r.edges = [
        {
          from: "a",
          fromPort: "a.0",
          to: "b",
          toPort: "b.0",
          kind: "succession flow",
          label: "«succession flow»",
          fqn: "P::System::delivered",
          origin: at(3),
        },
        { from: "a", to: "b", kind: "flow", label: "independent", origin: at(4) },
      ];
    });
    const graph = await protocol.load(input, { uri, position: at(1).range.start });
    const edges = graphNeighborhood(graph, 1).edges.filter((e) => e.source === "a");
    expect(edges.map((e) => e.kind)).toEqual(["succession", "flow", "flow"]);
    expect(new Set(graph.edges.map((e) => e.id)).size).toBe(graph.edges.length);
    for (const relation of edges.slice(0, 2))
      expect(relation).toMatchObject({
        source: "a",
        target: "b",
        directed: true,
        element: "P::System::delivered",
        evidence: { kind: "declaration", origin: at(3) },
      });
    expect(edges[1]).toMatchObject({
      label: "outValue to inValue",
      sourcePort: { id: "a.0", name: "outValue" },
      targetPort: { id: "b.0", name: "inValue" },
    });
    expect(edges[2]).toMatchObject({ label: "independent", evidence: { origin: at(4) } });
  });
  it("recovers supplied connection names and plain flow pins without parsing the model", async () => {
    const input = transport((r, view) => {
      if (view === "#tree") return;
      r.nodes = nodes.map((n) => ({ ...n, ports: [{ id: n.id + ".0", name: "value" }] }));
      r.edges = [
        { from: "a", to: "b", kind: "connection", label: "", fqn: "P::'control::signal'" },
        { from: "a", to: "b", kind: "connection", label: "shown", fqn: "P::other" },
        { from: "a", to: "b", kind: "flow", fromPort: "a.0", toPort: "b.0", label: "" },
        { from: "a", to: "b", kind: "succession flow", label: "«succession flow» fuel" },
      ];
    });
    const graph = await protocol.load(input, { uri, position: at(1).range.start });
    const edges = graph.edges.filter((e) => e.source === "a");
    expect(edges.map((e) => e.label)).toEqual([
      "control::signal",
      "shown",
      "value to value",
      "",
      "fuel",
    ]);
    expect(edges.every((e) => e.evidence.origin === null)).toBe(true);
  });
  it("enforces the graph edge limit after expanding combined relations", async () => {
    const input = transport((r, view) => {
      if (view !== "#tree")
        r.edges = Array.from({ length: 1001 }, () => ({
          from: "a",
          to: "b",
          kind: "succession flow",
        }));
    });
    await expect(protocol.load(input, { uri, position: at(1).range.start })).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
    });
  });
  it("includes containment edges in the limit and admits exactly 2000 displayed edges", async () => {
    const combined = Array.from({ length: 999 }, () => ({
      from: "a",
      to: "b",
      kind: "succession flow",
    }));
    const input = transport((r, view) => {
      if (view !== "#tree") r.edges = combined;
    });
    const target = { uri, position: at(1).range.start };
    expect((await protocol.load(input, target)).edges).toHaveLength(2000);
    combined.push({ from: "a", to: "b", kind: "flow" });
    await expect(protocol.load(input, target)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });
  it("does not turn an absent declaration into its nearest named neighbor", async () => {
    await expect(
      protocol.load(transport(), { uri, position: { line: 15, character: 0 } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });
  it("refuses mixed document versions", async () => {
    await expect(
      protocol.load(
        transport((r, view) => {
          if (view !== "#tree") r.version = 2;
        }),
        { uri, position: { line: 1, character: 5 } },
      ),
    ).rejects.toMatchObject({ code: "STALE_MODEL" });
  });
  it("refuses edges with unknown endpoints", async () => {
    await expect(
      protocol.load(
        transport((r) => {
          r.edges = [{ from: "a", to: "missing", kind: "flow" }];
        }),
        { uri, position: { line: 1, character: 5 } },
      ),
    ).rejects.toMatchObject({ code: "ENGINE_PROTOCOL_ERROR" });
  });
  it("does not attach a flow to a pin owned by a different action", async () => {
    const input = transport((r, view) => {
      if (view === "#tree") return;
      r.nodes = nodes.map((n) =>
        n.id === "b" ? { ...n, ports: [{ id: "p", name: "input" }] } : n,
      );
      r.edges = [{ from: "a", to: "b", fromPort: "p", kind: "flow" }];
    });
    await expect(protocol.load(input, { uri, position: at(1).range.start })).rejects.toMatchObject({
      code: "ENGINE_PROTOCOL_ERROR",
    });
  });
  it("keeps connections nondirectional and generated nodes without invented source", async () => {
    const graph = await protocol.load(
      transport((r, view) => {
        if (view === "#tree") return;
        r.nodes = [...nodes, { id: "start", kind: "start", name: "start" }];
        r.edges = [
          { from: "a", to: "b", kind: "connection" },
          { from: "start", to: "a", kind: "succession" },
        ];
      }),
      { uri, position: { line: 1, character: 5 } },
    );
    expect(graph.edges[0]?.directed).toBe(false);
    expect(graph.nodes.at(-1)?.origin).toBeNull();
  });
});
