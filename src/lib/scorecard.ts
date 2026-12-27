export type RowStatus = "not_yet_measured" | "on_track" | "at_risk" | "off_track";

/** The four Balanced Scorecard perspectives, GES canonical naming. */
export const CANONICAL_PERSPECTIVES = [
  "Financial",
  "Customer & Stakeholder",
  "Internal Processes",
  "Organisational Capacity",
] as const;

/**
 * Platform-standard perspectives. Both the classic four and the GES
 * expanded labels are accepted (see migration 0008); this list defines
 * the canonical display order — anything not listed sorts to the end.
 */
export const PERSPECTIVES = [
  ...CANONICAL_PERSPECTIVES,
  // Classic aliases still valid for older/other tenants:
  "Customer",
  "Internal Process",
  "Learning & Growth",
] as const;

const PERSPECTIVE_ORDER: Record<string, number> = {
  financial: 0,
  "customer & stakeholder": 1,
  customer: 1,
  "internal processes": 2,
  "internal process": 2,
  "organisational capacity": 3,
  "learning & growth": 3,
};

export function perspectiveSortIndex(perspective: string): number {
  return PERSPECTIVE_ORDER[perspective.trim().toLowerCase()] ?? 99;
}

/**
 * Strategy-map row level (bottom to top): 0 = Learning & Growth /
 * Organisational Capacity, 3 = Financial. This is the Kaplan-Norton
 * causality order (capability enables process enables outcomes enables
 * financial results) — deliberately the INVERSE of perspectiveSortIndex
 * above, which orders Financial first for the scorecard table UI. The two
 * numbering conventions serve different UIs; do not conflate them. Derived
 * from perspectiveSortIndex rather than duplicating the alias table.
 */
export function perspectiveMapLevel(perspective: string): number | null {
  const index = perspectiveSortIndex(perspective);
  return index === 99 ? null : 3 - index;
}

/**
 * Buckets any perspective label (classic or GES) into one of the four
 * canonical performance-score columns. Used wherever per-perspective
 * scores get written to fixed DB columns (financial_score, etc.) rather
 * than kept as free-form per-tenant labels.
 */
export const PERSPECTIVE_BUCKETS = ["financial", "customer", "internal_process", "learning_growth"] as const;
export type PerspectiveBucket = (typeof PERSPECTIVE_BUCKETS)[number];

export function perspectiveBucket(perspective: string): PerspectiveBucket | null {
  const index = perspectiveSortIndex(perspective);
  return index >= 0 && index < PERSPECTIVE_BUCKETS.length ? PERSPECTIVE_BUCKETS[index] : null;
}

/**
 * Stable, code-level display order for the 16 fixed scorecard columns
 * (the 14-column template plus Responsible Person and the internal
 * Lower-is-Better toggle — see the bsc-generator skill for why those two
 * are practical additions beyond the strictly "printed" 14). These never
 * move relative to each other. Custom columns (scorecard_columns) can be
 * inserted anywhere in the gaps between them — 100 apart leaves plenty of
 * room; see migration 0014 for how existing custom columns were rescaled
 * to sit after all of these.
 */
export const FIXED_COLUMN_ORDER = {
  perspective: 100,
  strategic_objective: 200,
  strategic_theme_alignment: 300,
  intended_result: 400,
  key_initiatives: 500,
  perspective_weight: 600,
  objective_weight: 700,
  kpi: 800,
  unit: 900,
  lower_is_better: 1000,
  baseline: 1100,
  target: 1200,
  measurement_frequency: 1300,
  actual: 1400,
  responsible_person: 1500,
  status: 1600,
} as const;

export type FixedColumnKey = keyof typeof FIXED_COLUMN_ORDER;

export const FIXED_COLUMN_LABELS: Record<FixedColumnKey, string> = {
  perspective: "BSC Perspective",
  strategic_objective: "Strategic Objective",
  strategic_theme_alignment: "Strategic Theme Alignment",
  intended_result: "Intended Result",
  key_initiatives: "Key Initiatives & Intended Results",
  perspective_weight: "Persp. Wt (%)",
  objective_weight: "Obj. Wt (%)",
  kpi: "KPI / Measure",
  unit: "Unit",
  lower_is_better: "Lower is Better?",
  baseline: "Baseline",
  target: "Target",
  measurement_frequency: "Measurement Frequency",
  actual: "Actual Performance",
  responsible_person: "Responsible Person",
  status: "Status (RAG)",
};

/** Columns 1-7 of the template — shared across all of an objective's KPI rows. */
export const OBJECTIVE_SHARED_COLUMNS = new Set<FixedColumnKey>([
  "perspective",
  "strategic_objective",
  "strategic_theme_alignment",
  "intended_result",
  "key_initiatives",
  "perspective_weight",
  "objective_weight",
]);

export const FIXED_COLUMN_SEQUENCE = (Object.keys(FIXED_COLUMN_ORDER) as FixedColumnKey[]).sort(
  (a, b) => FIXED_COLUMN_ORDER[a] - FIXED_COLUMN_ORDER[b],
);

const SCALES: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mn: 1e6,
  million: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
  trillion: 1e12,
};
const SCALE = String.raw`(k|mn?|bn?|(?:thousand|million|billion|trillion)s?)(?![\p{L}\p{N}])`;

// Spaces only join groups of exactly three digits, so "2026 100" stays two
// numbers. A comma before one or two digits is a decimal comma, unless more
// groups follow: "1,20,000" and the slip "1,2000" are whole numbers.
const NUMBER = new RegExp(
  String.raw`(\d{1,3}(?:,\d{2,3})*,\d{3,}(?![\d,])|\d{1,3}(?:,\d{3})+(?!\d)|\d{1,3}(?: \d{3})+(?!\d)|\d+)(\.\d+|,\d{1,2}(?![\d,]))?(?:( ?)${SCALE})?`,
  "iu",
);
const UNIT_SCALE = new RegExp(String.raw`(?:^|[^\p{L}\p{N}])${SCALE}`, "iu");
const CURRENCY = new RegExp(
  String.raw`(^|[^\p{L}])(?:(?:US)?\$|[€£]|(?:RWF|FRW|USD|EUR|GBP|KES|KSH|UGX|TZS|BIF|CDF|ZAR|R)(?!\p{L}))`,
  "iu",
);
const M_UNIT = /^\s*(?:m|min(?:ute)?s?|months?|met(?:re|er)s?)(?![\p{L}\p{N}])/iu;

function scaleOf(word: string): number {
  return SCALES[word.toLowerCase().replace(/s$/, "")];
}

type Reading = {
  /** The number as written, with its sign. */
  amount: number;
  scale: number;
  /** Whether the entry names its scale itself, rather than taking the unit's. */
  ownScale: boolean;
  isMoney: boolean;
};

function readNumber(value: string | null | undefined, unit?: string | null): Reading | null {
  if (!value) return null;
  const text = value.replace(/[^\S\r\n]/g, " ").replace(/\u2212/g, "-");
  const match = text.match(NUMBER);
  if (!match) return null;
  const [token, digits, decimals = "", gap, word] = match;

  // Outside money, "m" can also be minutes, months or metres: it is not a
  // scale when the unit says so, or when it stands apart from the number.
  const isMoney = CURRENCY.test(text) || CURRENCY.test(unit ?? "");
  const isLengthOrTime = (w: string, apart: boolean) =>
    !isMoney && /^mn?$/i.test(w) && (M_UNIT.test(unit ?? "") || (apart && w.length === 1));

  const unitWord = unit?.match(UNIT_SCALE)?.[1];
  const ownScale = Boolean(word) && !isLengthOrTime(word, gap !== "");
  let scale = 1;
  if (ownScale) scale = scaleOf(word);
  else if (unitWord && !isLengthOrTime(unitWord, true)) scale = scaleOf(unitWord);

  // "-$1,200" and the accounting form "(1,200)", with or without a currency.
  const before = text.slice(0, match.index).replace(CURRENCY, "$1");
  const after = text.slice(match.index! + token.length).replace(CURRENCY, "$1");
  const isNegative =
    /(?:^|[^\p{L}\p{N}])-$|^ *- *$/u.test(before) || (/^ *\( *$/.test(before) && /^ *%? *\)/.test(after));

  const magnitude = parseFloat(digits.replace(/[, ]/g, "") + decimals.replace(",", "."));
  return { amount: isNegative ? -magnitude : magnitude, scale, ownScale, isMoney };
}

/**
 * The first number in a free-text entry, or null if there is none. A number
 * without its own "million", "k" etc. takes the scale named in `unit`, so
 * "800 million" and "1.2" in "RWF billion" can be compared.
 */
export function parseNumeric(value: string | null | undefined, unit?: string | null): number | null {
  const reading = readNumber(value, unit);
  return reading && reading.amount * reading.scale;
}

const MILLION = 1e6;

/**
 * The value of one entry of an actual/target pair. People mix notations: they
 * write "650,000,000" next to "800" in "RWF million", or "650" next to
 * "RWF 800 million". The other entry then shows which one is meant.
 */
function valueBeside(entry: Reading, other: Reading): number {
  const { amount, scale } = entry;
  const value = amount * scale;
  const otherValue = Math.abs(other.amount * other.scale);
  if (entry.ownScale || amount === 0 || otherValue === 0) return value;

  // Written out in full although the unit says millions
  if (scale >= MILLION && Math.abs(amount) >= MILLION) {
    const distance = (v: number) => Math.abs(Math.log(Math.abs(v) / otherValue));
    return distance(amount) < distance(value) ? amount : value;
  }
  // Shorthand for the other entry's millions. Only for money: 650 customers
  // against a target of 1 million is a real figure, RWF 650 is not.
  if (scale === 1 && other.ownScale && other.scale >= MILLION && (entry.isMoney || other.isMoney) && Math.abs(amount) < 1000) {
    const inOtherScale = amount * other.scale;
    if (Math.abs(inOtherScale) <= otherValue * 10) return inOtherScale;
  }
  return value;
}

/**
 * Platform-standard 4-state RAG status (see bsc-generator skill):
 *   - Not Yet Measured: Actual blank / unparseable
 *   - On Track:  ratio ≥ 95%
 *   - At Risk:   ratio 80–94%
 *   - Off Track: ratio < 80%
 * `lowerIsBetter` flips the ratio for cost/error/days-type KPIs.
 */
export function computeAutoStatus(
  actual: string | null,
  target: string | null,
  lowerIsBetter = false,
  unit?: string | null,
): RowStatus {
  const pct = computeProgressPercent(actual, target, lowerIsBetter, unit);
  if (pct === null) return "not_yet_measured";
  if (pct >= 95) return "on_track";
  if (pct >= 80) return "at_risk";
  return "off_track";
}

/** Best-effort progress percentage from free-text fields, or null if unparseable. */
export function computeProgressPercent(
  actual: string | null,
  target: string | null,
  lowerIsBetter = false,
  unit?: string | null,
): number | null {
  const actualReading = readNumber(actual, unit);
  const targetReading = readNumber(target, unit);
  if (!actualReading || !targetReading) return null;
  const actualNum = valueBeside(actualReading, targetReading);
  const targetNum = valueBeside(targetReading, actualReading);
  if (lowerIsBetter) {
    // Zero is the best possible result for a lower-is-better KPI (e.g. 0
    // complaints against a target of 5) — it's a real measurement, not a
    // missing one, so treat it as fully met rather than dividing by zero.
    // Below zero (e.g. under budget) is better still, but a ratio with a
    // negative actual would come out negative.
    if (actualNum === 0 || (actualNum < 0 && targetNum >= 0)) return 100;
    return (targetNum / actualNum) * 100;
  }
  if (targetNum === 0) return null;
  return (actualNum / targetNum) * 100;
}
