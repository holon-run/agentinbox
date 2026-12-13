import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Imap } from "../src/imap";

test("IMAP snapshot + UID scan survive smaller poll limits without losing concurrent arrivals", async () => {
  const ids = [2, 4, 8, 11];
  const selected = { uidValidity: 10n, uidNext: 12 };
  const create = (opts: any) => {
    assert.equal(opts.secure, true);
    assert.equal(opts.logger, false);
    return {
      on() {},
      async connect() {},
      close() {},
      mailbox: selected,
      async getMailboxLock(_name: string, options: { readOnly: boolean }) {
        assert.equal(options.readOnly, true);
        return { release() {} };
      },
      async search(query: { uid: string }) {
        const [start, end] = query.uid.split(":").map(Number);
        return ids.filter(id => id >= start && id <= end);
      },
      async fetchAll(uids: number[]) { return uids.map(uid => ({ uid, envelope: { subject: String(uid) } })); },
      async fetchOne(uid: string, query: { headers?: string[] }) {
        return { uid: Number(uid), bodyStructure: { type: "text/plain", size: 6 },
          headers: query.headers?.includes("References") ? Buffer.from("References: <a@test>\r\n <b@test>\r\n\r\n") : undefined };
      },
      async download() { return { content: Readable.from([Buffer.from("测试")]) }; },
    } as any;
  };
  const api = new Imap({}, "INBOX", create);
  const a = await api.poll(undefined, 2, 1);
  assert.deepEqual(a.messages.map(x => x.messageId), ["10:8"]);
  assert.equal(a.hasMore, true);
  ids.push(12, 14);
  selected.uidNext = 15;
  const b = await new Imap({}, "INBOX", create).poll(a.state, 2, 1);
  const c = await api.poll(b.state, 2, 1);
  const d = await api.poll(c.state, 2, 1);
  assert.deepEqual([b, c, d].flatMap(p => p.messages.map(x => x.messageId)), ["10:11", "10:12", "10:14"]);
  assert.equal(d.hasMore, false);
  assert.equal(await api.body("10:14", "text"), "测试");
  assert.deepEqual((await api.replySource("10:14")).headers, [{ name: "References", value: " <a@test> <b@test>" }]);
  assert.deepEqual((await api.poll(undefined, 0, 1)).messages, []);
  selected.uidValidity = 20n;
  await assert.rejects(api.poll(d.state, 2, 1), /UIDVALIDITY changed/);
  await assert.rejects(api.inspect("10:14"), /earlier mailbox generation/);
  await assert.rejects(api.replySource("10:14"), /earlier mailbox generation/);
});
