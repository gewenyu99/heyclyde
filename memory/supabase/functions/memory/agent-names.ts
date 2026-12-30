// Agent names as a person reads them, for the chat cards. The same rule the website folds them by (memory/proxy/agent-names.js), which a
// test holds this to: some apps start a new agent for every session and name it by an id, so one computer can hold a hundred names nobody
// chose. Those are counted.
const AUTO = /^(?:(.+?)[-_:.])?(?:[0-9a-f]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** The list as words, at most `max` chosen names: "ann, bob, 2 more and 80 Paseo sessions". */
export function agentNames(list: readonly unknown[] | null | undefined): { named: string[]; auto: string[]; label: string; text: (max?: number) => string } {
  const named: string[] = [], auto: string[] = [];
  let paseo = true;
  for (const raw of list ?? []) {
    const name = String(raw), id = AUTO.exec(name), into = id ? auto : named;
    if (!name || into.includes(name)) continue;
    into.push(name);
    if (id && !/^paseo\b/i.test(id[1] || "")) paseo = false;
  }
  const kind = paseo ? "Paseo session" : "background session";
  const label = auto.length ? `${auto.length} ${kind}${auto.length === 1 ? "" : "s"}` : "";
  const text = (max = 5) => {
    if (auto.length === 1 && !named.length) return `a ${kind}`;
    const some = named.slice(0, max), more = named.length - some.length;
    const parts = [...some, ...(more ? [`${more} more`] : []), ...(label ? [label] : [])];
    return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] ?? "";
  };
  return { named, auto, label, text };
}
