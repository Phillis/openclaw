import type { z } from "zod";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentSandboxConfig } from "./types.agents-shared.js";
import type { MemorySearchConfig } from "./types.memory.js";
import type { AgentToolsConfig } from "./types.tools.js";
import type { TtsConfig } from "./types.tts.js";
import type { AgentEntrySchema } from "./zod-schema.agent-runtime.js";
import type { BindingsSchema } from "./zod-schema.agents.js";
type SchemaAgentBinding = NonNullable<z.input<typeof BindingsSchema>>[number];

export type AgentBindingMatch = AgentRouteBinding["match"];

export type AgentRouteBinding = Extract<SchemaAgentBinding, { type?: "route" }>;

export type AgentAcpBinding = Extract<SchemaAgentBinding, { type: "acp" }>;

export type AgentBinding = AgentRouteBinding | AgentAcpBinding;

export type AgentConfig = Omit<
  z.input<typeof AgentEntrySchema>,
  "memory" | "tts" | "sandbox" | "tools"
> & {
  /** @deprecated Doctor input only; per-agent checks are ordinary automation jobs. */
  heartbeat?: Omit<NonNullable<AgentDefaultsConfig["heartbeat"]>, "agentId">;
  memory?: {
    search?: MemorySearchConfig;
  };
  tts?: TtsConfig & { prefsPath?: string };
  sandbox?: AgentSandboxConfig;
  tools?: AgentToolsConfig;
};

export type AgentEntryConfig = Omit<AgentConfig, "id">;

export type LoopGovernorAlertChannel = {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string | number;
};

export type LoopGovernorConfig = {
  /** Agent ids governed by the loop budget; only non-interactive turns count. */
  agents: string[];
  /** Max non-interactive admissions per agent per UTC hour before parking. */
  maxTurnsPerHour: number;
  /** Optional per-session-kind hourly budgets overriding maxTurnsPerHour. */
  byKind?: Record<string, number>;
  /** Optional alert delivery target for the once-per-breach-hour notification. */
  alertChannel?: LoopGovernorAlertChannel;
};

export type AgentsConfig = {
  ownership?: "explicit";
  defaults?: AgentDefaultsConfig;
  /**
   * Per-agent non-interactive run governor. When present, non-interactive
   * turns (cron:/subagent:/incognito: shapes) for the listed agents are
   * capped at maxTurnsPerHour per UTC hour. Interactive DM turns are never
   * governed. Absent => feature off.
   */
  loopGovernor?: LoopGovernorConfig;
  entries?: Record<string, AgentEntryConfig>;
};
