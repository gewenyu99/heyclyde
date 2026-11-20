import type { PluginTheme } from "@getpaseo/plugin";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { palette } from "./brand.generated";
import { MIN_HIT_HEIGHT, scheme } from "./palette";
import { escapeAngles } from "./markdown-text";

/** A question a run asks Wen, rendered as markdown so bold, code and paragraphs read as written. */
export function AskText({ text }: { text: string }) {
  return <View style={{ flexShrink: 1 }}><Markdown>{escapeAngles(text)}</Markdown></View>;
}

/** The doc under review (a design doc), collapsed behind a toggle and rendered as markdown when opened. */
export function ReviewDoc({ theme, doc, open: initial = false }: { theme: PluginTheme; doc?: string; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  if (!doc?.trim()) return null;
  return (
    <View style={{ gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={{ minHeight: MIN_HIT_HEIGHT, justifyContent: "center" }}>
        <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>{open ? "Hide design doc ▴" : "Read design doc ▾"}</Text>
      </Pressable>
      {open && (
        <View style={{ borderWidth: 1, borderColor: palette[scheme(theme)].edge, backgroundColor: theme.colors.surface1, borderRadius: 8, padding: 14 }}>
          <Markdown>{escapeAngles(doc)}</Markdown>
        </View>
      )}
    </View>
  );
}
