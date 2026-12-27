// Deterministic strategy-map layout: given objectives (each with a causal
// "level", 0 = bottom) and the connections an LLM already decided between
// them, compute a left-to-right order per row that avoids crossing lines
// where it can. This is plain combinatorial code on purpose, not LLM
// reasoning — a well-established layered-graph-drawing technique
// (barycenter + transpose, the same family Graphviz's `dot` uses) is far
// more reliable at this than free-form model output, especially as
// objective count grows. Some maps can't be drawn without a crossing in any
// order (two objectives that both support the same two objectives).

export type MapObjective = { id: string; level: number };
export type MapConnectionType = "vertical" | "lateral";
export type MapConnection = { from: string; to: string; type: MapConnectionType };

/** Direction Constraint: same level (lateral), or exactly one level up (vertical).
 *  Returns null when neither holds — i.e. the edge is invalid and must be rejected. */
export function deriveConnectionType(fromLevel: number, toLevel: number): MapConnectionType | null {
  if (toLevel === fromLevel) return "lateral";
  if (toLevel === fromLevel + 1) return "vertical";
  return null;
}

/**
 * Drops exact-duplicate connections (an LLM's tool-call output can name
 * the same (from, to) pair twice — nothing in a JSON Schema forbids it),
 * and collapses a two-node lateral cycle (A→B and B→A at the same level)
 * down to whichever direction was seen first. Vertical edges can never
 * form a two-node cycle — their direction is fixed by the two distinct
 * levels involved — so only the exact-duplicate check applies to them.
 */
export function dedupeConnections(candidates: MapConnection[]): MapConnection[] {
  const seenDirected = new Set<string>();
  const seenLateral = new Set<string>();
  const result: MapConnection[] = [];

  for (const c of candidates) {
    const directedKey = `${c.from}>${c.to}`;
    if (seenDirected.has(directedKey)) continue;
    seenDirected.add(directedKey);

    if (c.type === "lateral") {
      const undirectedKey = [c.from, c.to].sort().join("|");
      if (seenLateral.has(undirectedKey)) continue;
      seenLateral.add(undirectedKey);
    }

    result.push(c);
  }

  return result;
}

/**
 * Two edges between the same pair of adjacent rows cross iff their source
 * order and target order disagree. Converging targets (t1 === t2) are
 * never a crossing — two arrows landing on the same objective just meet.
 */
export function edgesCross(s1: number, t1: number, s2: number, t2: number): boolean {
  if (t1 === t2) return false;
  return (s1 < s2 && t1 > t2) || (s1 > s2 && t1 < t2);
}

type Edge = { from: string; to: string };

// Edges run from the neighbouring row to rowOrder.
function countCrossings(rowOrder: string[], neighbourOrder: string[], edges: Edge[]): number {
  const rowIndex = new Map(rowOrder.map((id, i) => [id, i]));
  const neighbourIndex = new Map(neighbourOrder.map((id, i) => [id, i]));
  const relevant = edges.filter((e) => neighbourIndex.has(e.from) && rowIndex.has(e.to));
  let count = 0;
  for (let i = 0; i < relevant.length; i++) {
    for (let j = i + 1; j < relevant.length; j++) {
      const e1 = relevant[i];
      const e2 = relevant[j];
      if (
        edgesCross(
          neighbourIndex.get(e1.from)!,
          rowIndex.get(e1.to)!,
          neighbourIndex.get(e2.from)!,
          rowIndex.get(e2.to)!,
        )
      ) {
        count++;
      }
    }
  }
  return count;
}

// Adjacent-pair swap, repeated to a fixed point. Edges between non-adjacent
// levels never occur (rejected upstream), so this is a safe no-op for a row
// with no real level directly next to it.
function transposeRefine(rowOrder: string[], neighbourOrder: string[], edges: Edge[]): string[] {
  let current = [...rowOrder];
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < current.length - 1; i++) {
      const before = countCrossings(current, neighbourOrder, edges);
      const swapped = [...current];
      [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
      const after = countCrossings(swapped, neighbourOrder, edges);
      if (after < before) {
        current = swapped;
        improved = true;
      }
    }
  }
  return current;
}

/**
 * Orders one row against a neighbouring row that stays fixed: sorted by the
 * average position of each objective's connections in that row, then
 * transpose-refined. An objective with no connection to it falls back to its
 * own index as the sort key (not 0), so it doesn't collapse to the left
 * edge — ties keep their order, so it stays near its original neighbours.
 * reverseTies swaps tied objectives instead, so a repeated pass can get past
 * an order it would otherwise return to every time.
 */
function orderRow(row: string[], neighbourOrder: string[], edges: Edge[], reverseTies = false): string[] {
  const sorted = row
    .map((id, i) => {
      const positions = edges
        .filter((e) => e.to === id)
        .map((e) => neighbourOrder.indexOf(e.from))
        .filter((position) => position !== -1);
      const barycenter = positions.length > 0 ? positions.reduce((a, b) => a + b, 0) / positions.length : i;
      return { id, i, key: barycenter };
    })
    .sort((a, b) => a.key - b.key || (reverseTies ? b.i - a.i : a.i - b.i))
    .map((x) => x.id);
  return transposeRefine(sorted, neighbourOrder, edges);
}

const MAX_EXTRA_PASSES = 20;

/**
 * Computes each objective's left-to-right position within its row. The first
 * pass keeps the bottom row's input order and orders each row above against
 * the one below it. If lines still cross, further passes go down and up in
 * turn, now moving the bottom row too, and the best order found is kept.
 */
export function computeMapOrder(objectives: MapObjective[], connections: MapConnection[]): Map<string, number> {
  const levels = Array.from(new Set(objectives.map((o) => o.level))).sort((a, b) => a - b);
  const upward: Edge[] = connections.filter((c) => c.type === "vertical");
  const downward: Edge[] = upward.map((e) => ({ from: e.to, to: e.from }));

  const rows = levels.map((level) => objectives.filter((o) => o.level === level).map((o) => o.id));
  const orderAgainstRowBelow = (reverseTies = false) => {
    for (let i = 1; i < rows.length; i++) rows[i] = orderRow(rows[i], rows[i - 1], upward, reverseTies);
  };
  const totalCrossings = () =>
    rows.reduce((total, row, i) => (i === 0 ? 0 : total + countCrossings(row, rows[i - 1], upward)), 0);

  const orderAgainstRowAbove = (reverseTies: boolean) => {
    for (let i = rows.length - 2; i >= 0; i--) rows[i] = orderRow(rows[i], rows[i + 1], downward, reverseTies);
  };

  orderAgainstRowBelow();
  let best = [...rows];
  let fewestCrossings = totalCrossings();
  for (let pass = 0; pass < MAX_EXTRA_PASSES && fewestCrossings > 0; pass++) {
    const reverseTies = pass % 4 < 2;
    if (pass % 2 === 0) orderAgainstRowAbove(reverseTies);
    else orderAgainstRowBelow(reverseTies);
    const crossings = totalCrossings();
    if (crossings < fewestCrossings) {
      best = [...rows];
      fewestCrossings = crossings;
    }
  }

  return new Map(best.flatMap((row) => row.map((id, i): [string, number] => [id, i])));
}

/**
 * Post-layout cleanup: drops any lateral edge whose endpoints didn't end up
 * immediately adjacent (§9 — a lateral edge may only connect neighbours;
 * re-running causal reasoning for just that edge is out of scope for a
 * first version, so it's simply excluded rather than re-prompted). Vertical
 * edges are all kept, including any that still cross.
 */
export function resolveConnections(connections: MapConnection[], order: Map<string, number>): MapConnection[] {
  return connections.filter((c) => {
    if (c.type !== "lateral") return true;
    const oa = order.get(c.from);
    const ob = order.get(c.to);
    return oa !== undefined && ob !== undefined && Math.abs(oa - ob) === 1;
  });
}
