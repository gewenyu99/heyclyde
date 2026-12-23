import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Reads one of the plugin's own JSON files, or null when it is missing or unreadable. */
export function readJson<T>(name: string): T | null {
  try {
    return JSON.parse(readFileSync(join(process.env.CLYDE_HOME || join(homedir(), ".clyde"), name), "utf8")) as T;
  } catch {
    return null;
  }
}
