import { UserError } from "@/lib/user-error";

export type ScorecardScope = "office_department" | "individual";

/** What one generation request achieved; `done` means every position has all its scorecards. */
export type CascadeResult = {
  done: boolean;
  completed: number;
  total: number;
  failures: { positionName: string; error: string }[];
};

/** Where setup stands, for a wizard that was closed, reloaded, or lost the answer to a request. */
export type SetupRun = {
  /** Every scorecard a new run would delete. */
  scorecards: number;
  /** Set when generation was cut short and can be continued. */
  progress: CascadeResult | null;
};

export type CascadePosition = { id: string; position_type: string; reports_to_id: string | null };

type PositionLink = { position_id: string; scorecard_scope: string };

function requiredScopes(positionType: string): ScorecardScope[] {
  if (positionType === "board") return [];
  if (positionType === "individual_staff") return ["individual"];
  return ["office_department", "individual"];
}

/**
 * Works out which scorecards are still missing, level by level below the
 * board, so an interrupted run can carry on where it stopped. Scopes are
 * checked one by one: a position can have its office scorecard but not yet
 * its individual one.
 */
export function planCascade<P extends CascadePosition>(positions: P[], links: PositionLink[]) {
  const existing = new Set(links.map((l) => `${l.position_id}:${l.scorecard_scope}`));

  const childrenOf = new Map<string, P[]>();
  for (const position of positions) {
    if (!position.reports_to_id) continue;
    const siblings = childrenOf.get(position.reports_to_id) ?? [];
    siblings.push(position);
    childrenOf.set(position.reports_to_id, siblings);
  }

  const levels: { position: P; missing: ScorecardScope[] }[][] = [];
  let total = 0;
  let completed = 0;

  const board = positions.find((p) => p.position_type === "board");
  let current = board ? (childrenOf.get(board.id) ?? []) : [];
  while (current.length > 0) {
    levels.push(
      current.map((position) => {
        const required = requiredScopes(position.position_type);
        const missing = required.filter((scope) => !existing.has(`${position.id}:${scope}`));
        if (required.length > 0) {
          total++;
          if (missing.length === 0) completed++;
        }
        return { position, missing };
      }),
    );
    current = current.flatMap((position) => childrenOf.get(position.id) ?? []);
  }

  return { levels, total, completed };
}

/**
 * True while the position above has to get its office scorecard first. Deriving
 * this one from the corporate scorecard instead would leave it there for good:
 * the next request only generates what is missing.
 */
export function waitsForParent(
  position: CascadePosition,
  positions: CascadePosition[],
  officeScorecards: { has: (positionId: string) => boolean },
): boolean {
  const parent = positions.find((p) => p.id === position.reports_to_id);
  if (!parent || !requiredScopes(parent.position_type).includes("office_department")) return false;
  return !officeScorecards.has(parent.id);
}

type TreeNode = { tempId: string; children: TreeNode[] };

/**
 * Database id for every node of a submitted org chart: its own when it is
 * already one of the tenant's positions, a new one otherwise. tempId comes
 * from the browser, so `existingIds` must hold this tenant's ids only —
 * anything else, another tenant's position id included, gets a new id.
 */
export function assignPositionIds(
  root: TreeNode,
  existingIds: ReadonlySet<string>,
  newId: () => string,
): Map<string, string> {
  const idByTempId = new Map<string, string>();
  const visit = (node: TreeNode) => {
    if (idByTempId.has(node.tempId)) {
      throw new UserError("This organization structure lists the same position twice. Reload the page and try again.");
    }
    idByTempId.set(node.tempId, existingIds.has(node.tempId) ? node.tempId : newId());
    node.children.forEach(visit);
  };
  visit(root);
  return idByTempId;
}
