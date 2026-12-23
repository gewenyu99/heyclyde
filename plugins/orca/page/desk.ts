// The editor for .clyde files: one file holds the wall, and each sheet is a file of its own. It never writes to either.
import { readFile } from "../core/sheet.ts";
import { showSheet } from "./sheet.ts";
import { showWall } from "./wall.ts";

const root = document.getElementById("desk")!;
let shown: { kind: string; update?: (text: string) => void; stop: () => void } | null = null;

orca.document!.onDidChange((doc) => {
  const text = doc.content.kind === "text" ? doc.content.text : "";
  const kind = readFile(text).kind === "wall" ? "wall" : "sheet";
  if (shown?.kind === kind) return shown.update?.(text);
  shown?.stop();
  shown = kind === "wall" ? { kind, stop: showWall(root) } : { kind, ...showSheet(root, text) };
});
