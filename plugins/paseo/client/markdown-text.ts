/**
 * Escapes "<" outside code, so placeholders like paseo-res-<slug> stay visible instead of being read as HTML tags.
 * Fenced blocks and inline code spans render literally already, so they are left alone.
 */
export function escapeAngles(text: string): string {
  return text.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part.replace(/</g, "\\<"))).join("");
}
