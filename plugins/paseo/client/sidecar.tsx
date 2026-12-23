import type { PluginAgentPanelProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { clydeTheme, Lockup } from "./brand";
import { Quests } from "./quests";

/** The quest board in the Explorer, beside a workspace or one of its chats. */
export function Sidecar(props: PluginAgentPanelProps | PluginWorkspacePanelProps) {
  const theme = clydeTheme(props.theme);
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0, padding: 14, gap: 16 }}>
      <Lockup theme={theme} width={88} />
      <Quests
        theme={theme}
        workspaceId={props.workspaceId}
        agent={props.context === "agent" ? props.params.agentId : undefined}
        onStarted={(agentId) => props.navigation?.openAgent({ agentId })}
      />
    </View>
  );
}
