export const followTools = [
  {
    name: "follow_list", description: "List available follow templates without contacting the forge.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "follow_expand", description: "Expand a PR target into a subscription plan without applying it.",
    inputSchema: {
      type: "object", required: ["template", "target"], additionalProperties: false,
      properties: { template: { type: "string", enum: ["pr"] }, target: { type: "string" } },
    },
    annotations: { readOnlyHint: true },
  },
];

export function validRepo(repo: unknown): repo is string {
  return typeof repo === "string" && repo.length <= 512 && /^[\w.-]+\/[\w.-]+$/.test(repo)
    && !repo.split("/").some(part => part === "." || part === "..");
}

export function follow(name: string, args: Record<string, unknown>) {
  if (name === "follow_list" && !Object.keys(args).length) {
    return { version: 1, templates: [{ name: "pr", target: "OWNER/REPO#NUMBER" }] };
  }
  const match = typeof args.target === "string" && /^([^#]+)#([1-9]\d*)$/.exec(args.target);
  if (name !== "follow_expand" || Object.keys(args).length !== 2 || args.template !== "pr"
    || !match || !validRepo(match[1]) || !Number.isSafeInteger(Number(match[2]))) {
    throw new Error("Expected pr OWNER/REPO#NUMBER");
  }
  const common = {
    arguments: { repo: match[1], number: Number(match[2]) },
    delivery: "poll", policy: "coalesced", retire_on_terminal: true,
  };
  return { version: 1, subscriptions: [
    { ...common, event_name: "gitea.pr.activity", quiet_window_ms: 60_000, max_hold_ms: 180_000 },
    { ...common, event_name: "gitea.pr.checks_settled" },
  ] };
}
