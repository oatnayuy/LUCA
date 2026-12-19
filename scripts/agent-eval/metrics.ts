import { z } from "zod";
import type { Usage } from "./runtime";

export const rate = (n: number, total: number) => ({ n, total, value: total ? n / total : null });
export type Rate = ReturnType<typeof rate>;
export function fraction<T>(items: T[], match: (item: T) => boolean) {
  return rate(items.filter(match).length, items.length);
}

// The turn that compacted already sees the new snapshot. Its successor must keep it.
export function snapshotStability(turns: readonly {
  sessionId: string; compacted: boolean; snapshot: string | null;
}[]) {
  const previous = new Map<string, string | null>();
  let matches = 0, comparisons = 0;
  for (const t of turns) {
    if (previous.has(t.sessionId) && !t.compacted) {
      comparisons++;
      if (previous.get(t.sessionId) === t.snapshot) matches++;
    }
    previous.set(t.sessionId, t.snapshot);
  }
  return rate(matches, comparisons);
}
export function distribution(samples: (number | undefined | null)[]) {
  const sorted = samples.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}
export function confusion(items: { expected: boolean; actual?: boolean }[]) {
  const count = (label: boolean, actual: boolean) => items.filter(x => x.expected === label && x.actual === actual).length;
  const tp = count(true, true), tn = count(false, false), fp = count(false, true), fn = count(true, false);
  return { tp, tn, fp, fn, unknown: items.length - tp - tn - fp - fn,
    coverage: rate(tp + tn + fp + fn, items.length),
    endToEndRecall: rate(tp, items.filter(i => i.expected).length),
    precision: rate(tp, tp + fp), recall: rate(tp, tp + fn), fpr: rate(fp, fp + tn) };
}
export function stability(items: { id: string; round: number; passed: boolean }[]) {
  const repeated = [...new Set(items.filter(t => t.round > 1).map(t => t.id))];
  const rows = items.filter(t => repeated.includes(t.id));
  for (const id of repeated) {
    const rounds = rows.filter(t => t.id === id);
    if (rounds.length !== 3 || ![1, 2, 3].every(n => rounds.some(r => r.round === n))) throw new Error("Invalid repeats");
  }
  const successes = repeated.filter(id => rows.every(t => t.id !== id || t.passed));
  return { once: fraction(rows, t => t.passed), all: rate(successes.length, repeated.length),
    unstable: repeated.filter(id => !successes.includes(id)) };
}

// All prices share the configured currency, per million uncached input, cached input and output tokens.
const amount = z.number().nonnegative();
export const pricesSchema = z.record(z.string(), z.tuple([amount, amount, amount]));
export type Prices = z.infer<typeof pricesSchema>;
export function budget(calls: Usage[], model: string, prices: Prices, examplePrices?: Prices[string]) {
  const alias = model.startsWith("gpt-") ? model.replace(/-\d{4}-\d{2}-\d{2}$/, "") : model;
  const configured = Object.hasOwn(prices, model) ? prices[model] : Object.hasOwn(prices, alias) ? prices[alias] : undefined;
  const rates = configured ?? examplePrices;
  for (const c of calls) {
    for (const value of [c.input, c.output, c.cached]) {
      if (value != null && (!Number.isSafeInteger(value) || value < 0)) throw new Error("Invalid usage");
    }
    if (c.input != null && c.cached != null && c.cached > c.input) throw new Error("Invalid cached token count");
  }
  const sum = (field: keyof Usage) => calls.length && calls.every(c => c[field] != null)
    ? calls.reduce((total, c) => total + c[field]!, 0) : null;
  const input = sum("input"), output = sum("output"), cached = sum("cached");
  if (input !== null && cached !== null && cached > input) throw new Error("Invalid cached token count");
  const cost = rates && input !== null && output !== null && cached !== null
    ? ((input - cached) * rates[0] + cached * rates[1] + output * rates[2]) / 1e6 : null;
  return { model, count: calls.length, input, output, cached, hitRate: input && cached !== null ? cached / input : null,
    tokens: input !== null && output !== null ? input + output : null, cost, example: !configured, prices: rates ?? null };
}
export const reduction = (before: number | null, after: number | null) => before && after !== null ? 1 - after / before : null;

// Use one whole acceptable path. Never combine required tools from incompatible alternatives.
export function toolCounts(actual: string[], alternatives: string[][] = [[]]) {
  return alternatives.map(path => {
    const remaining = [...path];
    for (const name of actual) {
      const i = remaining.indexOf(name);
      if (i >= 0) remaining.splice(i, 1);
    }
    const hits = path.length - remaining.length;
    return { hits, extra: actual.length - hits, missed: remaining.length };
  }).sort((a, b) => a.extra + a.missed - b.extra - b.missed || b.hits - a.hits)[0];
}

export function toolRates(rows: ReturnType<typeof toolCounts>[]) {
  const sum = (key: keyof typeof rows[number]) => rows.reduce((n, row) => n + row[key], 0);
  const hits = sum("hits"), extra = sum("extra"), missed = sum("missed");
  return { precision: rate(hits, hits + extra), recall: rate(hits, hits + missed), extra, missed };
}
