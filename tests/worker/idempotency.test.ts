import { describe, expect, it } from "vitest";
import { okEnvelope } from "../../src/shared/api-envelope.js";
import { parseBoolean, parseRecord, parseString } from "../../src/shared/runtime-guards.js";
import {
  InMemoryIdempotencyStore,
  withIdempotency,
} from "../../src/worker/idempotency.js";

function parseReplyData(value: unknown): { readonly reply: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const reply = parseString(rec["reply"]);
  if (reply === null) return null;
  return { reply };
}

function parseIdData(value: unknown): { readonly id: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  if (id === null) return null;
  return { id };
}

function parseOkData(value: unknown): { readonly ok: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ok = parseBoolean(rec["ok"]);
  if (ok === null) return null;
  return { ok };
}

describe("withIdempotency state machine", () => {
  it("replays exact ApiEnvelope on repeated identical key and request hash", async () => {
    const store = new InMemoryIdempotencyStore();
    let calls = 0;

    const first = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "11111111-1111-4111-8111-111111111111",
        payloadJson: JSON.stringify({ prompt: "hello" }),
        nowMs: 1_000,
      },
      parseReplyData,
      async () => {
        calls += 1;
        return okEnvelope({
          requestId: "req-12345678",
          data: { reply: "hi" },
          message: "Turn completed.",
        });
      },
    );

    const second = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "11111111-1111-4111-8111-111111111111",
        payloadJson: JSON.stringify({ prompt: "hello" }),
        nowMs: 2_000,
      },
      parseReplyData,
      async () => {
        calls += 1;
        return okEnvelope({
          requestId: "req-99999999",
          data: { reply: "should not run" },
          message: "Duplicate.",
        });
      },
    );

    expect(calls).toBe(1);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.envelope.data).toEqual({ reply: "hi" });
    expect(second.envelope.requestId).toBe("req-12345678");
  });

  it("rejects key reuse with different payload hash (422)", async () => {
    const store = new InMemoryIdempotencyStore();
    await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: "22222222-2222-4222-8222-222222222222",
        payloadJson: JSON.stringify({ title: "A" }),
        nowMs: 1_000,
      },
      parseIdData,
      async () =>
        okEnvelope({ requestId: "req-11111111", data: { id: "t1" }, message: "Created." }),
    );

    const conflict = await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: "22222222-2222-4222-8222-222222222222",
        payloadJson: JSON.stringify({ title: "B" }),
        nowMs: 2_000,
      },
      parseIdData,
      async () =>
        okEnvelope({ requestId: "req-22222222", data: { id: "t2" }, message: "Created." }),
    );

    expect(conflict.envelope.success).toBe(false);
    expect(conflict.envelope.statusCode).toBe(422);
    expect(conflict.envelope.responseCode).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("returns 409 REQUEST_IN_PROGRESS when active lease exists", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.tryClaim({
      scope: "thread.turn",
      userId: "usr_1",
      key: "33333333-3333-4333-8333-333333333333",
      requestHash: "samehash",
      nowMs: 1_000,
      leaseMs: 60_000,
    });

    const inFlight = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "33333333-3333-4333-8333-333333333333",
        payloadJson: "ignored",
        nowMs: 5_000,
        requestHashOverride: "samehash",
      },
      parseOkData,
      async () =>
        okEnvelope({ requestId: "req-33333333", data: { ok: true }, message: "OK" }),
    );

    expect(inFlight.envelope.statusCode).toBe(409);
    expect(inFlight.envelope.responseCode).toBe("REQUEST_IN_PROGRESS");
  });

  it("returns 500 IDEMPOTENCY_CACHE_CORRUPTED when replayed envelope fails runtime validation", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.tryClaim({
      scope: "thread.turn",
      userId: "usr_1",
      key: "44444444-4444-4444-8444-444444444444",
      requestHash: "corrupthash",
      nowMs: 1_000,
      leaseMs: 60_000,
    });
    await store.complete(
      "thread.turn",
      "usr_1",
      "44444444-4444-4444-8444-444444444444",
      okEnvelope({
        requestId: "req-44444444",
        data: { reply: 12345 },
        message: "Corrupted payload shape",
      }),
      1_500,
    );

    const replay = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "44444444-4444-4444-8444-444444444444",
        payloadJson: "ignored",
        nowMs: 2_000,
        requestHashOverride: "corrupthash",
      },
      parseReplyData,
      async () =>
        okEnvelope({ requestId: "req-55555555", data: { reply: "fresh" }, message: "OK" }),
    );

    expect(replay.replayed).toBe(false);
    expect(replay.envelope.success).toBe(false);
    expect(replay.envelope.statusCode).toBe(500);
    expect(replay.envelope.responseCode).toBe("IDEMPOTENCY_CACHE_CORRUPTED");
  });
});
