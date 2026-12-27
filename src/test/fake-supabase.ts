import { randomUUID } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export type Row = Record<string, unknown>;
type DbError = { message: string; code?: string };
type Operation = "select" | "insert" | "upsert" | "update" | "delete";
type Result = { data: unknown; error: DbError | Error | null; count?: number | null };

type Reference = { table: string; column: string; parent: string; onDelete: "cascade" | "set null" | "restrict" };

/** PostgREST never returns more than this many rows, and doesn't say so. */
const MAX_ROWS = 1000;

/**
 * An in-memory stand-in for the database behind the Supabase client, for
 * testing flows where what is left in the tables matters more than which
 * calls were made. Enforces the foreign keys it is given, and rolls back a
 * statement that breaks one. Every statement moves the (fake) clock on by a
 * millisecond, so created_at reflects the order of inserts.
 */
export class FakeDatabase {
  tables: Record<string, Row[]> = {};
  /** Return an error to make a statement fail. */
  fail: ((table: string, operation: Operation, payload: unknown) => DbError | Error | null) | null = null;

  constructor(
    private readonly references: Reference[],
    private readonly defaults: Record<string, Row>,
    private readonly tick: () => void,
  ) {}

  rows(table: string): Row[] {
    return (this.tables[table] ??= []);
  }

  client(): SupabaseClient {
    return { from: (table: string) => this.query(table) } as unknown as SupabaseClient;
  }

  private brokenReference(): DbError | null {
    for (const { table, column, parent } of this.references) {
      const parentIds = new Set(this.rows(parent).map((r) => r.id));
      if (this.rows(table).some((r) => r[column] != null && !parentIds.has(r[column]))) {
        return { message: `violates foreign key constraint on ${table}.${column}`, code: "23503" };
      }
    }
    return null;
  }

  private remove(table: string, ids: Set<unknown>) {
    this.tables[table] = this.rows(table).filter((r) => !ids.has(r.id));
    for (const ref of this.references.filter((r) => r.parent === table)) {
      const children = this.rows(ref.table).filter((r) => ids.has(r[ref.column]));
      if (ref.onDelete === "set null") children.forEach((r) => (r[ref.column] = null));
      if (ref.onDelete === "cascade" && children.length > 0) this.remove(ref.table, new Set(children.map((r) => r.id)));
    }
  }

  private query(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    const orders: { column: string; ascending: boolean }[] = [];
    let operation: Operation = "select";
    let payload: Row | Row[] = [];
    let range: [number, number] | null = null;
    let limit = MAX_ROWS;
    let shape: "many" | "one" | "maybe" = "many";
    let returning = false;
    let countOnly = false;

    const run = (): Result => {
      this.tick();
      const failure = this.fail?.(table, operation, payload);
      if (failure) return { data: null, error: failure, count: null };

      const before = structuredClone(this.tables);
      const matching = () => this.rows(table).filter((row) => filters.every((matches) => matches(row)));
      let affected: Row[] = [];

      if (operation === "select") {
        affected = matching();
        for (const { column, ascending } of [...orders].reverse()) {
          const direction = ascending ? 1 : -1;
          affected = [...affected].sort((a, b) => {
            const [x, y] = [a[column] as string, b[column] as string];
            return (x < y ? -1 : x > y ? 1 : 0) * direction;
          });
        }
        if (countOnly) return { data: null, error: null, count: affected.length };
        const [from, to] = range ?? [0, MAX_ROWS - 1];
        affected = affected.slice(from, Math.min(to + 1, from + MAX_ROWS)).slice(0, limit);
      } else if (operation === "insert" || operation === "upsert") {
        for (const values of [payload].flat()) {
          const existing = operation === "upsert" && this.rows(table).find((r) => r.id === values.id);
          if (existing) affected.push(Object.assign(existing, values));
          else {
            const row = { id: randomUUID(), created_at: new Date().toISOString(), ...this.defaults[table], ...values };
            this.rows(table).push(row);
            affected.push(row);
          }
        }
      } else {
        affected = matching();
        if (operation === "update") affected.forEach((row) => Object.assign(row, payload));
        else this.remove(table, new Set(affected.map((r) => r.id)));
      }

      if (operation !== "select") {
        const broken = this.brokenReference();
        if (broken) {
          this.tables = before;
          return { data: null, error: broken };
        }
      }

      const data = structuredClone(affected);
      if (shape !== "many" && (data.length > 1 || (shape === "one" && data.length === 0))) {
        return { data: null, error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" } };
      }
      if (shape !== "many") return { data: data[0] ?? null, error: null };
      return { data: operation === "select" || returning ? data : null, error: null };
    };

    const builder = {
      select: (_columns?: string, options?: { head?: boolean }) => {
        returning = true;
        countOnly = options?.head ?? false;
        return builder;
      },
      insert: (values: Row | Row[]) => ((operation = "insert"), (payload = values), builder),
      upsert: (values: Row | Row[]) => ((operation = "upsert"), (payload = values), builder),
      update: (values: Row) => ((operation = "update"), (payload = values), builder),
      delete: () => ((operation = "delete"), builder),
      eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), builder),
      neq: (column: string, value: unknown) => (filters.push((r) => r[column] !== value), builder),
      in: (column: string, values: unknown[]) => (filters.push((r) => values.includes(r[column])), builder),
      is: (column: string, value: unknown) => (filters.push((r) => (r[column] ?? null) === value), builder),
      not: (column: string, _operator: string, value: unknown) => (
        filters.push((r) => (r[column] ?? null) !== value), builder
      ),
      lt: (column: string, value: string) => (
        filters.push((r) => r[column] != null && (r[column] as string) < value), builder
      ),
      order: (column: string, options?: { ascending?: boolean }) => (
        orders.push({ column, ascending: options?.ascending !== false }), builder
      ),
      range: (from: number, to: number) => ((range = [from, to]), builder),
      limit: (count: number) => ((limit = count), builder),
      single: () => ((shape = "one"), builder),
      maybeSingle: () => ((shape = "maybe"), builder),
      then: (resolve: (result: Result) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve().then(run).then(resolve, reject),
    };
    return builder;
  }
}
