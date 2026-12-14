import { pollNtfyEvents, descriptor, NTFY_MESSAGE_EVENT } from "../src/events";
import { decode, encode } from "./cursors";
import { assert, config, message, replay, sinceOf, test, transport } from "./helpers";
import { NtfyRateLimitError } from "../src/ntfy_api";

const NOW = Date.parse("2026-12-14T12:00:00Z");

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
