// SPDX-License-Identifier: Apache-2.0
(() => {
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  const svgNS = "http://www.w3.org/2000/svg";
  let graph,
    revision = 0,
    stale = true,
    selected,
    menuNode,
    scale = 1;
  const saved = vscode.getState() || {};
  byId("depth").value = [1, 2, 3].includes(saved.depth) ? String(saved.depth) : "2";
  const labels = {
    "view-containment": "contains",
    connection: "connection",
    binding: "binding",
    succession: "then",
    flow: "flow",
    transition: "transition",
  };
  function send(type, id, entity = "node") {
    vscode.postMessage({ type, id, entity, revision });
  }
  function element(tag, text, className) {
    const e = document.createElement(tag);
    if (text) e.textContent = text;
    if (className) e.className = className;
    return e;
  }
  function svg(tag, attrs, text) {
    const e = document.createElementNS(svgNS, tag);
    for (const [key, val] of Object.entries(attrs || {})) e.setAttribute(key, String(val));
    if (text) e.textContent = text;
    return e;
  }
  function action(text, type, id, entity, disabled = false) {
    const button = element("button", text);
    button.disabled = stale || disabled;
    button.addEventListener("click", () => send(type, id, entity));
    return button;
  }
  function details(id, entity) {
    selected = { id, entity };
    const pane = byId("details");
    pane.replaceChildren();
    const item =
      entity === "edge"
        ? graph.edges.find((e) => e.id === id)
        : graph.nodes.find((n) => n.id === id);
    if (!item) return;
    const origin = entity === "edge" ? item.evidence.origin : item.origin;
    if (entity === "edge") {
      const source = graph.nodes.find((n) => n.id === item.source),
        target = graph.nodes.find((n) => n.id === item.target);
      pane.append(
        element("strong", `${source.name} ${item.directed ? "→" : "—"} ${target.name}`),
        element("p", `${labels[item.kind] || item.kind}${item.label ? ` · ${item.label}` : ""}`),
      );
      pane.append(
        element(
          "p",
          item.kind === "view-containment"
            ? "Containment in the language engine rendering. This does not assert declaration ownership or physical composition."
            : "Semantic relationship reported by the language engine's rendering.",
        ),
      );
    } else {
      pane.append(
        element("strong", item.name),
        element(
          "p",
          [item.kind, item.type ? `Type: ${item.type}` : ""].filter(Boolean).join(" · "),
        ),
      );
      if (item.element) pane.append(element("code", item.element));
    }
    if (origin)
      pane.append(
        element(
          "p",
          `${decodeURIComponent(origin.uri.split("/").at(-1))}:${origin.range.start.line + 1}`,
          "location",
        ),
      );
    else
      pane.append(
        element("p", "No source location was supplied for this generated element or relationship."),
      );
    const buttons = element("div", "", "actions");
    if (entity === "node")
      buttons.append(action("Explore from here", "explore", id, entity, !origin));
    buttons.append(
      action(entity === "edge" ? "Open evidence" : "Open source", "source", id, entity, !origin),
    );
    pane.append(buttons);
    document
      .querySelectorAll("[data-entity]")
      .forEach((e) =>
        e.classList.toggle("selected", e.dataset.entity === entity && e.dataset.id === id),
      );
  }
  function neighborhood() {
    const depth = Number(byId("depth").value),
      distance = new Map([[graph.center, 0]]);
    for (let step = 0; step < depth; step++) {
      const next = [];
      for (const edge of graph.edges) {
        if (distance.get(edge.source) === step && !distance.has(edge.target))
          next.push(edge.target);
        if (distance.get(edge.target) === step && !distance.has(edge.source))
          next.push(edge.source);
      }
      for (const id of next) distance.set(id, step + 1);
    }
    return {
      nodes: graph.nodes.filter((n) => distance.has(n.id)),
      edges: graph.edges.filter((e) => distance.has(e.source) && distance.has(e.target)),
      distance,
    };
  }
  function menu(event, node) {
    event.preventDefault();
    menuNode = node;
    const menu = byId("menu");
    menu.hidden = false;
    menu.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - 190))}px`;
    menu.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - 85))}px`;
    byId("menu-explore").disabled = stale || !node.origin;
    byId("menu-source").disabled = stale || !node.origin;
    byId("menu-explore").focus();
  }
  function draw() {
    if (!graph) return;
    const canvas = byId("graph");
    canvas.replaceChildren();
    const { nodes, edges, distance } = neighborhood();
    const columns = new Map(),
      positions = new Map();
    for (const node of nodes) {
      const rank = distance.get(node.id);
      if (!columns.has(rank)) columns.set(rank, []);
      columns.get(rank).push(node);
    }
    for (const [rank, column] of columns)
      column
        .sort((a, b) => a.name.localeCompare(b.name))
        .forEach((node, i) => positions.set(node.id, { x: 40 + rank * 300, y: 45 + i * 135 }));
    const height = Math.max(300, ...[...columns.values()].map((c) => c.length * 135 + 50));
    const width = Math.max(550, columns.size * 300 + 150);
    canvas.setAttribute("viewBox", `0 0 ${width} ${height}`);
    canvas.style.width = `${width * scale}px`;
    canvas.style.height = `${height * scale}px`;
    const defs = svg("defs");
    const marker = svg("marker", {
      id: "arrow",
      markerWidth: 8,
      markerHeight: 8,
      refX: 7,
      refY: 4,
      orient: "auto",
    });
    marker.append(svg("path", { d: "M0 0L8 4L0 8z", fill: "var(--vscode-descriptionForeground)" }));
    defs.append(marker);
    canvas.append(defs);
    const pairs = new Map();
    for (const edge of edges) {
      const from = positions.get(edge.source),
        to = positions.get(edge.target);
      const pair = [edge.source, edge.target].sort().join("/");
      const order = pairs.get(pair) || 0;
      pairs.set(pair, order + 1);
      let x1 = from.x + 210,
        y1 = from.y + 36,
        x2 = to.x,
        y2 = to.y + 36;
      if (from.x > to.x) {
        x1 = from.x;
        x2 = to.x + 210;
      }
      const bend = order * 30;
      const sameColumn = from.x === to.x;
      const self = edge.source === edge.target;
      const d = self
        ? `M${from.x + 210} ${from.y + 20} C${from.x + 285 + bend} ${from.y - 25},${from.x + 285 + bend} ${from.y + 100},${from.x + 210} ${from.y + 56}`
        : sameColumn
          ? `M${from.x + 210} ${y1} C${from.x + 255 + bend} ${y1},${to.x + 255 + bend} ${y2},${to.x + 210} ${y2}`
          : `M${x1} ${y1} C${(x1 + x2) / 2} ${y1 - bend},${(x1 + x2) / 2} ${y2 - bend},${x2} ${y2}`;
      const group = svg("g", {
        class: `edge ${edge.kind}`,
        "data-entity": "edge",
        "data-id": edge.id,
        role: "button",
        tabindex: 0,
        "aria-label": `${labels[edge.kind] || edge.kind}: ${graph.nodes.find((n) => n.id === edge.source).name} to ${graph.nodes.find((n) => n.id === edge.target).name}`,
      });
      const path = svg("path", { d, class: "edge-line" });
      if (edge.directed) path.setAttribute("marker-end", "url(#arrow)");
      group.append(svg("path", { d, class: "edge-hit" }), path);
      const lx = sameColumn ? from.x + 247 + bend : (x1 + x2) / 2;
      const ly = self ? from.y + 38 : (y1 + y2) / 2 - bend * 0.75 - 8;
      const text = labels[edge.kind] || edge.kind;
      group.append(svg("text", { x: lx, y: ly, "text-anchor": "middle" }, text));
      const title = svg("title", {}, [edge.kind, edge.label].filter(Boolean).join(" · "));
      group.append(title);
      group.addEventListener("click", () => details(edge.id, "edge"));
      group.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          details(edge.id, "edge");
        }
      });
      canvas.append(group);
    }
    for (const node of nodes) {
      const p = positions.get(node.id);
      const group = svg("g", {
        class: `node${node.id === graph.center ? " center" : ""}`,
        transform: `translate(${p.x},${p.y})`,
        "data-entity": "node",
        "data-id": node.id,
        role: "button",
        tabindex: 0,
        "aria-label": `${node.name}, ${node.kind}${node.id === graph.center ? ", exploration center" : ""}`,
      });
      group.append(
        svg("rect", { width: 210, height: 76, rx: 4 }),
        svg("title", {}, `${node.name}\n${node.kind}\n${node.element || ""}`),
      );
      const name = node.name;
      group.append(
        svg(
          "text",
          { x: 12, y: 23, class: "node-name" },
          name.length > 25 ? name.slice(0, 23) + "…" : name,
        ),
      );
      group.append(
        svg("text", { x: 12, y: 45, class: "node-kind" }, node.kind),
        svg(
          "text",
          { x: 12, y: 64, class: "node-kind" },
          node.id === graph.center
            ? "Exploration center"
            : node.type
              ? `: ${node.type.slice(0, 24)}`
              : "",
        ),
      );
      group.addEventListener("click", () => details(node.id, "node"));
      group.addEventListener("contextmenu", (event) => menu(event, node));
      group.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          details(node.id, "node");
        }
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          const rect = group.getBoundingClientRect();
          menu(
            {
              preventDefault: () => event.preventDefault(),
              clientX: rect.left,
              clientY: rect.bottom,
            },
            node,
          );
        }
      });
      canvas.append(group);
    }
    const notices = byId("notices");
    notices.replaceChildren(...graph.coverage.notices.map((n) => element("li", n)));
    if (nodes.length < graph.nodes.length)
      notices.prepend(
        element(
          "li",
          `Showing ${nodes.length} of ${graph.nodes.length} nodes in the current rendering scope. Increase depth to display more.`,
        ),
      );
    if (
      selected &&
      ((selected.entity === "node" && nodes.some((n) => n.id === selected.id)) ||
        (selected.entity === "edge" && edges.some((e) => e.id === selected.id)))
    )
      details(selected.id, selected.entity);
    else details(graph.center, "node");
  }
  window.addEventListener("message", (event) => {
    const m = event.data;
    if (m.type === "graph") {
      graph = m.graph;
      revision = m.revision;
      stale = false;
      selected = { id: graph.center, entity: "node" };
      const center = graph.nodes.find((n) => n.id === graph.center);
      byId("title").textContent = `Relations: ${center.name}`;
      byId("history").textContent = `Center: ${center.element || center.name}`;
      byId("scope").textContent = `${graph.scope.kind} · ${graph.scope.name}`;
      byId("back").disabled = !m.canBack;
      byId("status").textContent =
        "Read-only · Current editor model · Click a relationship for evidence";
      byId("status").className = "";
      byId("refresh").disabled = false;
      draw();
    } else if (["stale", "error", "loading"].includes(m.type)) {
      stale = true;
      byId("status").textContent = m.message || "Loading relations…";
      byId("status").className = m.type;
      byId("back").disabled = true;
      byId("refresh").disabled = m.type === "loading";
      byId("menu").hidden = true;
      if (selected && graph) details(selected.id, selected.entity);
    }
  });
  byId("back").addEventListener("click", () => send("back"));
  byId("refresh").addEventListener("click", () => send("refresh"));
  byId("depth").addEventListener("change", () => {
    vscode.setState({ depth: Number(byId("depth").value) });
    draw();
  });
  byId("zoom-in").addEventListener("click", () => {
    scale = Math.min(2.5, scale * 1.2);
    draw();
  });
  byId("zoom-out").addEventListener("click", () => {
    scale = Math.max(0.25, scale / 1.2);
    draw();
  });
  byId("fit").addEventListener("click", () => {
    if (graph) {
      scale = Math.max(
        0.25,
        Math.min(
          1,
          byId("canvas").clientWidth / Number(byId("graph").getAttribute("viewBox").split(" ")[2]),
          byId("canvas").clientHeight / Number(byId("graph").getAttribute("viewBox").split(" ")[3]),
        ),
      );
      draw();
    }
  });
  byId("menu-explore").addEventListener("click", () => {
    if (menuNode) send("explore", menuNode.id);
    byId("menu").hidden = true;
  });
  byId("menu-source").addEventListener("click", () => {
    if (menuNode) send("source", menuNode.id);
    byId("menu").hidden = true;
  });
  document.addEventListener("click", (event) => {
    if (!byId("menu").contains(event.target)) byId("menu").hidden = true;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") byId("menu").hidden = true;
  });
  send("ready");
})();
