// Where a recall's time goes (R87). staged() opens a clock for one recall, and stage() times a piece of work on the clock that
// is open, or just runs it when none is. A name used twice adds up. Two uses that overlap count that time once, so a stage never
// says more than the wall clock did. Nothing here reads or writes the database: the recall logs the times on its own row.
import { AsyncLocalStorage } from "node:async_hooks";

type Span = { ms: number; open: number; since: number };
const clock = new AsyncLocalStorage<Map<string, Span>>();

/** Runs `work` with a fresh clock. It is handed a function that gives each stage's whole milliseconds so far, and one that gives the
 * stages still running, with how long each has been. */
export function staged<T>(work: (times: () => Record<string, number>, running: () => Record<string, number>) => Promise<T>): Promise<T> {
  const spans = new Map<string, Span>();
  return clock.run(spans, () =>
    work(
      () => Object.fromEntries([...spans].map(([name, s]) => [name, Math.round(s.ms)])),
      () => Object.fromEntries([...spans].filter(([, s]) => s.open).map(([name, s]) => [name, Math.round(performance.now() - s.since)])),
    ));
}

/** Runs `work` and adds how long it took to the stage, whether it returned or threw. */
export async function stage<T>(name: string, work: () => Promise<T>): Promise<T> {
  const spans = clock.getStore();
  if (!spans) return await work();
  let s = spans.get(name);
  if (!s) spans.set(name, s = { ms: 0, open: 0, since: 0 });
  if (s.open++ === 0) s.since = performance.now();
  try {
    return await work();
  } finally {
    if (--s.open === 0) s.ms += performance.now() - s.since;
  }
}
