import { pollNtfyEvents, descriptor, NTFY_MESSAGE_EVENT } from "../src/events";
import { decode, encode, encodeState, scope } from "./cursors";
import { assert, config, message, replay, sinceOf, test, transport } from "./helpers";
import { NtfyRateLimitError } from "../src/ntfy_api";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const TIP = Math.floor(NOW / 1000);

test("the ntfy event descriptor is host-scoped and poll-only", () => {
  assert.equal(descriptor.name, "ntfy.message.received");
  assert.deepEqual(descriptor.delivery, ["poll"]);
  const schema = descriptor.inputSchema as { required?: unknown; additionalProperties?: unknown };
  assert.deepEqual(schema.required, ["topic"]);
  assert.equal(schema.additionalProperties, false);
});

test("a first poll replays the newest cached notifications in order", async () => {
  const fake = transport([
    {
      match: (url) => url.pathname === "/alerts/json" && sinceOf(url) === "all",
      respond: () => replay([message("aa", 100, { message: "one" }), message("bb", 101, { message: "two" }), message("cc", 102, { message: "three" })]),
    },
  ]);
  const outcome = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 2 } }, NOW);
  assert.deepEqual(outcome.events.map((event) => event.data.messageId), ["bb", "cc"]);
  assert.deepEqual(outcome.events.map((event) => event.name), [NTFY_MESSAGE_EVENT, NTFY_MESSAGE_EVENT]);
  assert.equal(outcome.events[0].data.message, "two");
  assert.equal(outcome.nextPollMs, 30_000);
  assert.equal(outcome.hasMore, false);
  const cursor = decode(outcome.cursor);
  assert.deepEqual(cursor.anchor, { id: "cc", time: 102 });
  assert.equal(fake.requests[0].url.searchParams.get("poll"), "1");
});

test("the first poll never exceeds maxEvents, even with a larger initialFetchLimit", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100, { message: "old" }), message("bb", 101, { message: "new" })]),
    },
  ]);
  const outcome = await pollNtfyEvents(
    fake.api,
    config(),
    { arguments: { topic: "alerts", initialFetchLimit: 100 }, maxEvents: 1 },
    NOW,
  );
  assert.deepEqual(outcome.events.map((event) => event.data.messageId), ["bb"]);
  assert.deepEqual(decode(outcome.cursor).anchor, { id: "bb", time: 101 });
});

test("initialFetchLimit 0 starts at the topic tip without replay", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "latest",
      respond: () => replay([message("cc", 102)]),
    },
  ]);
  const outcome = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 0 } }, NOW);
  assert.deepEqual(outcome.events, []);
  const cursor = decode(outcome.cursor);
  assert.deepEqual(cursor.anchor, { id: "cc", time: 102 });
});

test("same-second replays are deduplicated by message id", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100), message("bb", 101)]),
    },
    {
      match: (url) => sinceOf(url) === "bb",
      respond: () => replay([message("bb", 101), message("cc", 101)]),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor }, NOW);
  assert.deepEqual(second.events.map((event) => event.data.messageId), ["cc"]);
  assert.deepEqual(decode(second.cursor).anchor, { id: "cc", time: 101 });
});

test("filters suppress delivery but still advance the cursor", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100)]),
    },
    {
      match: (url) => sinceOf(url) === "aa",
      respond: () => replay([message("bb", 102, { priority: 2 })]),
    },
    {
      match: (url) => sinceOf(url) === "bb",
      respond: () => replay([]),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(
    fake.api,
    config(),
    { arguments: { topic: "alerts", minPriority: 3 }, cursor: first.cursor },
    NOW,
  );
  assert.deepEqual(second.events, []);
  assert.deepEqual(decode(second.cursor).anchor, { id: "bb", time: 102 });
  const third = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", minPriority: 3 }, cursor: second.cursor }, NOW);
  assert.equal(third.cursor, second.cursor);
});

test("a truncated replay reports an advisory gap before the delivered messages", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100)]),
    },
    {
      match: (url) => sinceOf(url) === "aa",
      respond: () => replay([message("bb", 103)], { truncated: true }),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor }, NOW);
  assert.equal(second.events.length, 2);
  assert.equal(second.events[0].data.possibleGap, true);
  assert.equal(second.events[0].data.reason, "replay_truncated");
  assert.equal(second.events[0]._meta?.["io.holon.inbox"]?.wakeClass, "record_only");
  assert.equal(second.events[1].data.messageId, "bb");
});

test("messages older than the anchor mark an expired anchor and are not delivered", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100)]),
    },
    {
      match: (url) => sinceOf(url) === "aa",
      respond: () => replay([message("zz", 90)]),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor }, NOW);
  assert.deepEqual(second.events.map((event) => event.data.reason), ["anchor_expired"]);
  assert.deepEqual(decode(second.cursor).anchor, { id: "aa", time: 100 });
});

test("non-message cache events advance the anchor without waking the agent", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100)]),
    },
    {
      match: (url) => sinceOf(url) === "aa",
      respond: () => replay([{ id: "dd", time: 104, event: "message_delete", topic: "alerts" }]),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor }, NOW);
  assert.deepEqual(second.events, []);
  assert.deepEqual(decode(second.cursor).anchor, { id: "dd", time: 104 });
});

test("maxEvents pages a backlog and asks for an immediate follow-up poll", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100)]),
    },
    {
      match: (url) => sinceOf(url) === "aa",
      respond: () => replay([message("bb", 101), message("cc", 102), message("dd", 103)]),
    },
    {
      match: (url) => sinceOf(url) === "cc",
      respond: () => replay([message("dd", 103)]),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor, maxEvents: 2 }, NOW);
  assert.deepEqual(second.events.map((event) => event.data.messageId), ["bb", "cc"]);
  assert.equal(second.hasMore, true);
  assert.equal(second.nextPollMs, 0);
  const third = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: second.cursor, maxEvents: 2 }, NOW);
  assert.deepEqual(third.events.map((event) => event.data.messageId), ["dd"]);
  assert.equal(third.hasMore, false);
});

test("maxAgeMs drops stale notifications but advances the cursor", async () => {
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all",
      respond: () => replay([message("aa", 100)]),
    },
    {
      match: (url) => sinceOf(url) === "aa",
      respond: () => replay([message("bb", 200)]),
    },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(
    fake.api,
    config(),
    { arguments: { topic: "alerts" }, cursor: first.cursor, maxAgeMs: 1000 },
    NOW,
  );
  assert.deepEqual(second.events, []);
  assert.deepEqual(decode(second.cursor).anchor, { id: "bb", time: 200 });
});

test("topics outside the host allowlist and foreign cursors are rejected", async () => {
  const fake = transport([]);
  await assert.rejects(
    () => pollNtfyEvents(fake.api, config(), { arguments: { topic: "other" } }, NOW),
    /host-configured NTFY_TOPICS/,
  );
  await assert.rejects(
    () => pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: encode("foreign") }, NOW),
    /cursor is invalid/,
  );
});

test("rate limits surface as a typed error with the retry delay", async () => {
  const fake = transport([
    {
      match: () => true,
      respond: () => replay([], { status: 429, retryAfter: "2" }),
    },
  ]);
  await assert.rejects(
    () => pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW),
    (error: unknown) => error instanceof NtfyRateLimitError && error.retryAfterMs === 2_000,
  );
});

test("an empty cache keeps the cursor byte-identical", async () => {
  const fake = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", 100)]) },
    { match: (url) => sinceOf(url) === "aa", respond: () => replay([]) },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor }, NOW);
  assert.equal(second.cursor, first.cursor);
});

test("malformed publisher fields are rejected rather than reflected", async () => {
  const fake = transport([
    { match: () => true, respond: () => replay([{ id: "aa", time: 100, event: "message", topic: "alerts", priority: 99 }]) },
  ]);
  await assert.rejects(
    () => pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW),
    /invalid message record/,
  );
});

test("a same-second backlog larger than the seen ring drains without duplicates", async () => {
  const backlog = Array.from({ length: 301 }, (_, index) => message(`s${String(index + 1).padStart(3, "0")}`, TIP));
  const fake = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([]) },
    { match: () => true, respond: () => replay(backlog) },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  assert.deepEqual(first.events, []);
  assert.deepEqual(decode(first.cursor).anchor, { id: null, time: TIP });

  let cursor = first.cursor;
  const delivered: string[] = [];
  let rounds = 0;
  let last = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor, maxEvents: 100 }, NOW);
  while (true) {
    rounds += 1;
    assert.ok(last.events.length <= 100);
    delivered.push(...last.events.map((event) => event.data.messageId as string));
    cursor = last.cursor;
    if (!last.hasMore || rounds > 10) break;
    last = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor, maxEvents: 100 }, NOW);
  }
  assert.equal(rounds, 4);
  assert.equal(delivered.length, 301);
  assert.equal(new Set(delivered).size, 301);
  assert.deepEqual(delivered, backlog.map((item) => item.id as string));

  const settled = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor, maxEvents: 100 }, NOW);
  assert.deepEqual(settled.events, []);
  assert.equal(settled.cursor, cursor);
});

test("a filtered page advances the cursor even when the seen ring is full", async () => {
  const seen = Array.from({ length: 200 }, (_, index) => [`k${String(index).padStart(3, "0")}`, TIP] as [string, number]);
  const cursor = encodeState(scope(), { id: "k199", time: TIP }, seen);
  const fake = transport([
    { match: () => true, respond: () => replay([{ id: "n1", time: TIP + 1, event: "message", topic: "alerts", priority: 1 }]) },
  ]);
  const outcome = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", minPriority: 4 }, cursor }, NOW);
  assert.deepEqual(outcome.events, []);
  assert.deepEqual(decode(outcome.cursor).anchor, { id: "n1", time: TIP + 1 });
  assert.notEqual(outcome.cursor, cursor);
});

test("an advisory gap shares the maxEvents budget and is reported once", async () => {
  const fake = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", 100)]) },
    { match: () => true, respond: () => replay([message("bb", 101), message("cc", 102)], { truncated: true }) },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const gapPage = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor, maxEvents: 1 }, NOW);
  assert.equal(gapPage.events.length, 1);
  assert.equal(gapPage.events[0].data.possibleGap, true);
  assert.equal(gapPage.hasMore, true);
  assert.equal(gapPage.nextPollMs, 0);

  const messagePage = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: gapPage.cursor, maxEvents: 1 }, NOW);
  assert.deepEqual(messagePage.events.map((event) => event.data.messageId), ["bb"]);
  assert.equal(messagePage.events.some((event) => event.data.possibleGap === true), false);
  assert.equal(messagePage.hasMore, true);

  const lastPage = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: messagePage.cursor, maxEvents: 1 }, NOW);
  assert.deepEqual(lastPage.events.map((event) => event.data.messageId), ["cc"]);
  assert.equal(lastPage.hasMore, false);
});

test("a truncated first poll reports a gap only when the baseline is incomplete", async () => {
  const incomplete = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", 100), message("bb", 101)], { truncated: true }) },
  ]);
  const first = await pollNtfyEvents(incomplete.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 10 } }, NOW);
  assert.equal(first.events.length, 3);
  assert.equal(first.events[0].data.possibleGap, true);
  assert.equal(first.events[0].data.reason, "initial_replay_truncated");
  assert.deepEqual(first.events.slice(1).map((event) => event.data.messageId), ["aa", "bb"]);

  const capped = await pollNtfyEvents(incomplete.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 10 }, maxEvents: 2 }, NOW);
  assert.equal(capped.events.length, 2);
  assert.equal(capped.events.some((event) => event.data.possibleGap === true), false);
  assert.deepEqual(capped.events.map((event) => event.data.messageId), ["aa", "bb"]);
  assert.deepEqual(decode(capped.cursor).anchor, { id: "bb", time: 101 });

  const complete = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", TIP), message("bb", TIP)], { truncated: true }) },
  ]);
  const second = await pollNtfyEvents(complete.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 2 } }, NOW);
  assert.deepEqual(second.events.map((event) => event.data.messageId), ["aa", "bb"]);
});

test("a truncated first poll with maxEvents 1 delivers the newest baseline before any advisory", async () => {
  const fake = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", 100), message("bb", 101)], { truncated: true }) },
    { match: () => true, respond: () => replay([message("aa", 100), message("bb", 101)], { truncated: true }) },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 10 }, maxEvents: 1 }, NOW);
  assert.deepEqual(first.events.map((event) => event.data.messageId), ["bb"]);
  assert.equal(first.events.some((event) => event.data.possibleGap === true), false);
  assert.deepEqual(decode(first.cursor).anchor, { id: "bb", time: 101 });
  assert.equal(first.hasMore, false);

  const second = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 10 }, cursor: first.cursor, maxEvents: 1 }, NOW);
  assert.deepEqual(second.events.map((event) => event.data.reason), ["replay_truncated"]);
  assert.equal(second.events.some((event) => event.data.messageId === "bb"), false);

  const third = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts", initialFetchLimit: 10 }, cursor: second.cursor, maxEvents: 1 }, NOW);
  assert.deepEqual(third.events, []);
  assert.equal(third.cursor, second.cursor);
});

test("the descriptor payload schema validates message and gap payloads exclusively", async () => {
  const schema = descriptor.payloadSchema as JsonSchema;
  const messageFake = transport([{ match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", 100)]) }]);
  const messagePoll = await pollNtfyEvents(messageFake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  assert.ok(validates(schema, messagePoll.events[0].data));

  const gapFake = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", 100)]) },
    { match: () => true, respond: () => replay([message("bb", 101)], { truncated: true }) },
  ]);
  const first = await pollNtfyEvents(gapFake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const second = await pollNtfyEvents(gapFake.api, config(), { arguments: { topic: "alerts" }, cursor: first.cursor }, NOW);
  const gapEvent = second.events.find((event) => event.data.possibleGap === true);
  assert.ok(gapEvent);
  assert.ok(validates(schema, gapEvent.data));

  assert.equal(validates(schema, { topic: "alerts" }), false);
  assert.equal(validates(schema, { topic: "alerts", possibleGap: true }), false);
  assert.equal(validates(schema, { ...messagePoll.events[0].data, possibleGap: true }), false);
});

type JsonSchema = Record<string, unknown>;

function validates(schema: JsonSchema, value: unknown): boolean {
  if (Array.isArray(schema.oneOf)) {
    return (schema.oneOf as JsonSchema[]).filter((candidate) => validates(candidate, value)).length === 1;
  }
  if ("const" in schema && value !== schema.const) return false;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (!(key in record)) return false;
    }
    const properties = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) if (!(key in properties)) return false;
    }
    for (const [key, child] of Object.entries(properties)) {
      if (key in record && !validates(child, record[key])) return false;
    }
    return true;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return false;
    const items = schema.items as JsonSchema | undefined;
    return items === undefined || value.every((item) => validates(items, item));
  }
  if (schema.type === "string") {
    if (typeof value !== "string") return false;
    const minLength = schema.minLength;
    return typeof minLength !== "number" || value.length >= minLength;
  }
  if (schema.type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (schema.type === "boolean") return typeof value === "boolean";
  return true;
}
