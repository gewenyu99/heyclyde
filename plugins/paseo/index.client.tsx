import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import {nativeRecall} from "./shared/recall";
import {InlineActivity} from "./client/inline";
import {activitySchema,recallRpc} from "./shared/clyde";
import { scheme, clydeTheme } from "./client/brand";
import {artwork} from "./client/brand.generated";
import {clydeIcon} from "./client/icon";
import { Sidecar } from "./client/sidecar";
import { ClydeScreen, ClydeWorkspacePanel } from "./client/screen";

/** Clyde in the sidebar opens the shared quest board. */
function ClydeItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={artwork[scheme(clydeTheme(theme))].mark}
      label="Clyde"
      active={currentScreen?.screenId === "clyde"}
      onPress={() => openScreen({ screenId: "clyde" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addTimelineTransformer({id:"native-clyde-recall",query:{itemType:"tool_call"},transform:({item})=>{
    if(item.status!=="completed")return;
    const result=item.detail.type==="unknown"?item.detail.output:item.detail.type==="plain_text"?item.detail.text:undefined;
    const packet=nativeRecall(item.name,result);
    if(packet && !packet.items.length)return {items:[]};
    if(packet)return {items:[{type:"plugin",kind:"clyde-activity",version:1,data:{kind:"recall",retrieval:packet.retrieval_id,notes:packet.items,rated:false,native:true,...(packet.badge?{badge:packet.badge}:{}),...(packet.page?{page:packet.page}:{}),...(packet.degraded?{degraded:packet.degraded}:{}),...(packet.query?{query:packet.query}:{}),...(packet.card_receipt?{receipt:packet.card_receipt}:{})}}]};
  }});
  client.addTimelineRenderer({kind:"clyde-activity",version:1,schema:activitySchema,Component:InlineActivity});
  client.addSlashCommand({name:"clyde-recall",context:"agent",description:"Recall Clyde memory in this chat",argumentHint:"what to recall",onSubmit:async ctx=>{await ctx.rpc(recallRpc,{agent:ctx.agent.id,query:ctx.args.trim()||"Recent decisions for this project"});}});
  client.addWorkspacePanel({id:"board",title:"Clyde",icon:clydeIcon,locations:["workspace"],Component:ClydeWorkspacePanel});
  client.addWorkspacePanel({id:"sidecar",title:"Clyde sidecar",icon:clydeIcon,locations:["explorer"],Component:Sidecar});
  client.addAgentPanel({id:"chat-board",title:"Clyde quests",icon:clydeIcon,locations:["explorer"],Component:Sidecar});
  client.addSlashCommand({name:"clyde",context:"workspace",description:"Open Clyde as a workspace tab",argumentHint:"",onSubmit:ctx=>ctx.openPanel("board",{location:"workspace"})});
  client.addCommandCenterItem({id:"beside-chat",icon:clydeIcon,title:"Open Clyde workspace tab",context:"workspace",onSelect:ctx=>ctx.openPanel("board",{location:"workspace"})});
  client.addScreen({ id: "clyde", title: "Clyde", Component: ClydeScreen });
  client.addSidebarHeaderItem({ id: "clyde", title: "Clyde", Component: ClydeItem });
  return () => {};
}
