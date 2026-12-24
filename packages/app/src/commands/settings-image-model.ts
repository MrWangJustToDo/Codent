import { useConfig } from "../hooks/use-config.js";
import { getActiveSession } from "../utils/session-resolve.js";

import type { CommandContext, CommandOption, CommandResult } from "./utils/types.js";
import type { ImageModelsStatus } from "@codent/core";

function blockedReason() {
  const { remoteSession, remoteProvider, remoteEnv } = useConfig.getReadonlyState().config;
  if (remoteSession) return "Image generation is unavailable in remote-session mode.";
  if (remoteProvider) return "Image generation is unavailable in remote-provider mode.";
  if (remoteEnv) return "Image generation is unavailable with a remote workspace.";
  return undefined;
}

function statusMessage(status: ImageModelsStatus) {
  const current = status.entries.find((entry) => entry.id === status.active);
  const selection = current
    ? `${current.name} (${current.id})`
    : status.active === null
      ? "off"
      : status.active === undefined
        ? "not selected"
        : status.active;
  return `Image model: ${selection}.${status.reason ? ` ${status.reason}` : ""}`;
}

export async function imageModelOptions(ctx?: CommandContext): Promise<CommandOption[]> {
  const info = (description: string) => [{ label: "Status", value: "", description, runOnSelect: true }];
  const blocked = blockedReason();
  if (blocked) return info(blocked);
  const session = ctx ? ctx.getSession() : getActiveSession();
  if (!session) return info("Start a local session to select an image endpoint.");
  const result = await session.dispatch({ type: "imageModels.status" });
  if (!result.ok || !result.data) return info(result.ok ? "Image settings unavailable." : result.error);
  const status = result.data;
  const offOption: CommandOption = {
    label: "Off",
    value: "off",
    description: "Turn image generation off for this workspace",
    defaultSelected: status.active === null,
    runOnSelect: true,
  };
  if (!status.entries.length) return [...info(statusMessage(status)), offOption];
  return [
    ...(status.reason ? info(statusMessage(status)) : []),
    ...status.entries.map(({ id, name, model }) => ({
      label: name,
      value: id,
      description: `${model}${status.active === id ? " · current" : ""}`,
      defaultSelected: status.active === id,
      runOnSelect: true,
    })),
    offOption,
  ];
}

export async function changeImageModel(
  selection: string | null | undefined,
  ctx: CommandContext
): Promise<CommandResult> {
  const blocked = blockedReason();
  if (blocked) return { ok: false, error: blocked };
  const session = ctx.getSession();
  if (!session) return { ok: false, error: "Start a local session to select an image endpoint." };
  const result =
    selection !== undefined
      ? await session.dispatch({ type: "imageModels.select", selection })
      : await session.dispatch({ type: "imageModels.status" });
  if (!result.ok) return result;
  if (!result.data) return { ok: false, error: "Image settings unavailable." };
  return { ok: true, message: statusMessage(result.data) };
}
