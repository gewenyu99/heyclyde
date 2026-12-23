import type { PluginServerContext } from "@getpaseo/plugin/server";
import { acceptQuests } from "./server/accept-quest.ts";
import { allowClydeTools } from "./server/allow-clyde-tools.ts";
import { projectRegistry } from "./server/project-registry.ts";
import { residents } from "./server/residents.ts";

export default function contribute(server: PluginServerContext) {
  allowClydeTools(server);
  projectRegistry(server);
  const chats = residents(server);
  acceptQuests(server, chats);
  return () => chats.close();
}
