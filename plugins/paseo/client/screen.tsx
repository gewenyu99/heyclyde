import type { PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { clydeTheme, Lockup } from "./brand";
import { Quests } from "./quests";

function Board({ theme: hostTheme, layout, navigation, workspaceId }: Pick<PluginScreenProps, "theme" | "layout" | "navigation"> & { workspaceId?: string }) {
  const theme = clydeTheme(hostTheme), c = theme.colors;
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0, padding: layout.compact ? 12 : 20, gap: 12 }}>
      <Lockup theme={theme} width={104} />
      <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: 12, padding: 16 }}>
        <Quests theme={theme} workspaceId={workspaceId} onStarted={(agentId) => navigation?.openAgent({ agentId })} />
      </View>
    </View>
  );
}

export function ClydeScreen(props: PluginScreenProps) {
  return <Board {...props} />;
}

export function ClydeWorkspacePanel(props: PluginWorkspacePanelProps) {
  return <Board {...props} />;
}
