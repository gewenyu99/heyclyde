import { json } from "../core/json.ts";

// Builds elements from data. Text always goes in as text, never as HTML: quests and sheets are written by agents.
type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

function fill(el: Element, props: Props | null, children: Child[]) {
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
}
export function h(tag: string, props?: Props | null, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  fill(el, props ?? null, children);
  return el;
}
export function svg(tag: string, props?: Props | null, ...children: Child[]): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  fill(el, props ?? null, children);
  return el;
}

/** Clyde's head, from the page itself. */
export const face = () => (document.getElementById("clyde") as HTMLTemplateElement).content.cloneNode(true);

/** Asks the plugin's worker. */
export const ask = <T>(name: string, input: object = {}, timeoutMs = 30_000): Promise<T> =>
  orca.plugin.request(name, json(input) as Record<string, string>, { timeoutMs }) as Promise<T>;

export const day = (at: string) => new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
export const clock = (at: string | number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
