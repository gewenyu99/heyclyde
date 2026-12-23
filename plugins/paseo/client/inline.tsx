import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { RecallSheet } from "./recall-sheet";
import { clydeTheme } from "./brand";
import { Text, View } from "react-native";
import { type Activity, feedbackRpc, ratingRpc, readNoteRpc } from "../shared/clyde";

export function InlineActivity({ agentId, item, theme }: PluginTimelineItemProps<Activity>) {
  const data = item.data, c = clydeTheme(theme).colors, feedback = useRpc(feedbackRpc);
  const readNote = useRpc(readNoteRpc);
  const rating = useRpc(ratingRpc), cache = useQueryClient();
  const rid = data.kind === "recall" ? data.retrieval : "";
  const key = ["clyde", "rating", agentId, rid];
  const local = useQuery({
    queryKey: key,
    queryFn: () => rating({ agent: agentId, retrieval: rid }),
    enabled: data.kind === "recall" && data.notes.length > 0,
    staleTime: 60000,
    refetchInterval: (q) =>
      q.state.data?.pendingSync ? 60000 : data.kind === "recall" && data.native && !q.state.data?.used ? 15000 : false,
  });
  if (data.kind === "recall" && !data.notes.length && !data.requested) return null;
  if (data.kind === "recall") {
    const canVote = !data.native || Boolean(data.receipt);
    return (
      <RecallSheet
        onOpen={(id) => readNote({ agent: agentId, id }).then((r) => r.text)}
        theme={theme}
        packet={{ ...data, ...(local.data?.choice ? local.data : {}), used: data.used ?? local.data?.used }}
        onVote={canVote ? async (verdict) => {
          const result = await feedback({ agent: agentId, retrieval: rid, verdict, receipt: data.receipt });
          cache.setQueryData(key, (prev: typeof local.data) => ({ ...prev, choice: verdict, pendingSync: result.pendingSync }));
          return result;
        } : undefined}
      />
    );
  }

  return (
    <View
      style={{
        borderLeftWidth: 3,
        borderLeftColor: c.accent,
        paddingLeft: 12,
        paddingVertical: 5,
        gap: 7,
      }}
    >
      <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>
        {data.kind === "notice" ? data.text : "Saved to Clyde · " + data.title}
      </Text>
    </View>
  );
}
