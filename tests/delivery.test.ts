import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  campaignDelivery,
  deliverPost,
  syncCampaignDelivery,
} from "../src/delivery.js";
import type { CampaignState, DeliveryState } from "../src/types.js";
import type { RecentBufferPost } from "../src/publishers/buffer.js";
import {
  BufferPostRejectedError,
  BufferRateLimitError,
} from "../src/publishers/buffer.js";

const fresh = (): DeliveryState => ({
  status: "pending",
  firstSeenAt: "2026-10-09T00:00:00Z",
});
const text = "無料配布🎁\nhttps://store.steampowered.com/app/100/";

describe("durable Buffer delivery", () => {
  for (const retryExists of [false, true])
    it(`recovers an edited original by receipt when the retry is ${retryExists ? "failed" : "deleted"}`, async () => {
      const record: DeliveryState = {
        ...fresh(),
        status: "failed",
        bufferPostId: "retry",
        failedBufferPostIds: ["original"],
      };
      await deliverPost(
        {
          findPost: async (lookup) => {
            if (lookup.id === "retry")
              return retryExists
                ? { id: "retry", status: "error", text }
                : undefined;
            if (lookup.id === "original")
              return {
                id: "original",
                status: "sent",
                text: "Edited in Buffer",
                sentAt: "2026-10-09T01:00:00Z",
              };
            throw new Error("Known receipt must recover without text matching");
          },
          publishText: async () => {
            throw new Error("Must not send another post");
          },
        },
        record,
        text,
        async () => {},
      );
      assert.equal(record.status, "sent");
      assert.equal(record.bufferPostId, "original");
      assert.equal(record.postedAt, "2026-10-09T01:00:00Z");
    });
  it("recovers a manually sent old copy after the tracked retry was deleted", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "failed",
      bufferPostId: "deleted-retry",
      failedBufferPostIds: ["original"],
    };
    await deliverPost(
      {
        findPost: async (lookup) =>
          lookup.id
            ? undefined
            : {
                id: "original",
                text,
                status: "sent",
                sentAt: "2026-10-09T01:00:00Z",
              },
        publishText: async () => {
          throw new Error("Must not publish again");
        },
      },
      record,
      text,
      async () => {},
    );
    assert.equal(record.status, "sent");
    assert.equal(record.bufferPostId, "original");
    assert.equal(record.postedAt, "2026-10-09T01:00:00Z");
  });
  it("allows a later delivery after an explicitly rate-limited creation", async () => {
    const record = fresh();
    let creates = 0;
    const publisher = {
      findPost: async () => undefined,
      publishText: async () => {
        if (++creates === 1) throw new BufferRateLimitError(Date.now() + 1000);
        return { id: "accepted", status: "sent" };
      },
    };
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      BufferRateLimitError,
    );
    assert.equal(record.status, "pending");
    await deliverPost(publisher, record, text, async () => {});
    assert.equal(record.status, "sent");
    assert.equal(creates, 2);
  });

  it("persists uncertainty before creation and keeps an accepted post unsent", async () => {
    const record = fresh();
    const snapshots: DeliveryState[] = [];
    const result = await deliverPost(
      {
        findPost: async () => undefined,
        publishText: async () => {
          assert.equal(snapshots[0]?.status, "uncertain");
          assert.equal(snapshots[0]?.postText, text);
          return { id: "accepted", status: "pending" };
        },
      },
      record,
      text,
      async () => {
        snapshots.push(structuredClone(record));
      },
    );
    assert.equal(result, "submitted");
    assert.equal(record.bufferPostId, "accepted");
    assert.equal(record.postedAt, undefined);
  });

  it("confirms an accepted post by ID without publishing another copy", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "submitted",
      bufferPostId: "accepted",
      postText: text,
    };
    let creates = 0;
    await deliverPost(
      {
        findPost: async (lookup) => {
          assert.equal(lookup.id, "accepted");
          return {
            id: "accepted",
            status: "sent",
            text,
            sentAt: "2026-10-09T00:05:00Z",
          };
        },
        publishText: async () => {
          creates++;
          return { id: "duplicate", status: "sent" };
        },
      },
      record,
      "A changed title",
      async () => {},
    );
    assert.equal(creates, 0);
    assert.equal(record.status, "sent");
    assert.equal(record.postText, text);
    assert.equal(record.postedAt, "2026-10-09T00:05:00Z");
  });

  it("does not blindly retry an ambiguous creation timeout", async () => {
    const record = fresh();
    let creates = 0;
    const publisher = {
      findPost: async () => undefined,
      publishText: async () => {
        creates++;
        throw new Error("Timeout after submission");
      },
    };
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      /Timeout/u,
    );
    assert.equal(record.status, "uncertain");
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      /duplicate submission is disabled/u,
    );
    assert.equal(creates, 1);
  });

  it("recovers an ambiguous submission from exact current-event history", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "uncertain",
      postText: text,
    };
    const post: RecentBufferPost = {
      id: "recovered",
      status: "sent",
      text,
      sentAt: "2026-10-09T00:05:00Z",
    };
    await deliverPost(
      {
        findPost: async (lookup) => {
          assert.equal(lookup.text, text);
          assert.equal(lookup.notBeforeAt, record.firstSeenAt);
          return post;
        },
        publishText: async () => {
          throw new Error("Must not create");
        },
      },
      record,
      text,
      async () => {},
    );
    assert.equal(record.status, "sent");
    assert.equal(record.bufferPostId, "recovered");
  });

  it("recreates a confirmed failed post once and retains its old receipt", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "submitted",
      bufferPostId: "accepted",
    };
    let creates = 0;
    await deliverPost(
      {
        findPost: async (lookup) =>
          lookup.excludeIds?.includes("accepted")
            ? undefined
            : {
                id: "accepted",
                status: "error",
                text,
                error: { message: "Daily posting limit reached" },
              },
        publishText: async () => {
          creates++;
          return { id: "replacement", status: "sent" };
        },
      },
      record,
      text,
      async () => {},
    );
    assert.equal(record.status, "sent");
    assert.equal(record.bufferPostId, "replacement");
    assert.deepEqual(record.failedBufferPostIds, ["accepted"]);
    assert.equal(record.lastError, undefined);
    assert.equal(creates, 1);
  });

  it("waits until the next batch after creation fails and retries at most once per batch", async () => {
    const record = fresh();
    let creates = 0;
    const publisher = {
      findPost: async (lookup: { id?: string }) =>
        lookup.id
          ? {
              id: lookup.id,
              status: "error",
              text,
            }
          : undefined,
      publishText: async () => ({
        id: `attempt-${++creates}`,
        status: "error",
      }),
    };
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      /next batch/u,
    );
    assert.equal(creates, 1);
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      /next batch/u,
    );
    assert.equal(creates, 2);
    assert.deepEqual(record.failedBufferPostIds, ["attempt-1"]);
    assert.equal(record.bufferPostId, "attempt-2");
  });

  it("recovers a manually sent replacement instead of duplicating a failed post", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "failed",
      bufferPostId: "old",
    };
    await deliverPost(
      {
        findPost: async (lookup) =>
          lookup.id
            ? { id: "old", status: "error", text }
            : { id: "manual", status: "sent", text },
        publishText: async () => {
          throw new Error("Must not duplicate manual recovery");
        },
      },
      record,
      text,
      async () => {},
    );
    assert.equal(record.bufferPostId, "manual");
    assert.equal(record.status, "sent");
  });

  it("preserves uncertainty and excludes the old receipt after a replacement timeout", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "failed",
      bufferPostId: "old",
    };
    let creates = 0;
    const publisher = {
      findPost: async (lookup: {
        id?: string;
        excludeIds?: readonly string[];
      }) => {
        if (lookup.id) return { id: "old", status: "error", text };
        assert.deepEqual(lookup.excludeIds, ["old"]);
        return undefined;
      },
      publishText: async () => {
        creates++;
        throw new Error("Timeout");
      },
    };
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      /Timeout/u,
    );
    assert.equal(record.status, "uncertain");
    assert.equal(record.bufferPostId, undefined);
    await assert.rejects(
      deliverPost(publisher, record, text, async () => {}),
      /duplicate submission/u,
    );
    assert.equal(creates, 1);
  });

  it("does not resend a saved post ID missing from recent history", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "submitted",
      bufferPostId: "old-id",
    };
    await assert.rejects(
      deliverPost(
        {
          findPost: async () => undefined,
          publishText: async () => {
            throw new Error("Must not create");
          },
        },
        record,
        text,
        async () => {},
      ),
      /could not be confirmed/u,
    );
    assert.equal(record.status, "submitted");
  });

  it("keeps a failed receipt intact if the replacement history lookup fails", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "failed",
      bufferPostId: "old",
    };
    await assert.rejects(
      deliverPost(
        {
          findPost: async (lookup) => {
            if (lookup.id) return { id: "old", status: "error", text };
            throw new Error("History unavailable");
          },
          publishText: async () => {
            throw new Error("Must not publish without history");
          },
        },
        record,
        text,
        async () => {},
      ),
      /History unavailable/u,
    );
    assert.equal(record.status, "failed");
    assert.equal(record.bufferPostId, "old");
    assert.equal(record.failedBufferPostIds, undefined);
  });

  it("does not submit if the durable checkpoint fails", async () => {
    let creates = 0;
    await assert.rejects(
      deliverPost(
        {
          findPost: async () => undefined,
          publishText: async () => {
            creates++;
            return { id: "post", status: "sent" };
          },
        },
        fresh(),
        text,
        async () => {
          throw new Error("Disk unavailable");
        },
      ),
      /Disk unavailable/u,
    );
    assert.equal(creates, 0);
  });
  it("migrates legacy sent campaign state without resetting its receipt", () => {
    const campaign: CampaignState = {
      kind: "free_to_keep",
      id: "steam:100:1",
      store: "steam",
      productId: "100",
      generation: 1,
      title: "Game",
      storeUrl: "https://store.steampowered.com/app/100/",
      initialPrice: 120000,
      currency: "JPY",
      discountPercent: 100,
      firstSeenAt: "2026-10-01T00:00:00Z",
      lastSeenAt: "2026-10-01T00:00:00Z",
      active: true,
      consecutiveMisses: 0,
      postStatus: "sent",
      postAttempts: 1,
      bufferPostId: "legacy-id",
      postedAt: "2026-10-01T01:00:00Z",
    };
    const delivery = campaignDelivery(campaign);
    assert.equal(delivery.status, "sent");
    assert.equal(delivery.bufferPostId, "legacy-id");
    syncCampaignDelivery(campaign);
    assert.equal(campaign.postStatus, "sent");
    assert.equal(campaign.postedAt, "2026-10-01T01:00:00Z");
  });
});

describe("manual review isolation", () => {
  it("quarantines after three missing history checks without another mutation", async () => {
    const record = fresh();
    let creates = 0;
    let lookups = 0;
    const publisher = {
      findPost: async () => {
        lookups++;
        return undefined;
      },
      publishText: async () => {
        creates++;
        throw new Error("Timeout");
      },
    };
    const persist = async () => {};
    await assert.rejects(
      deliverPost(publisher, record, text, persist),
      /Timeout/,
    );
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        deliverPost(publisher, record, text, persist),
        /duplicate submission/,
      );
    assert.equal(
      await deliverPost(publisher, record, text, persist),
      "needs_review",
    );
    assert.ok(record.reviewRequiredAt);
    assert.equal(creates, 1);
    const prior = lookups;
    assert.equal(
      await deliverPost(publisher, record, text, persist),
      "needs_review",
    );
    assert.equal(lookups, prior);
    assert.equal(creates, 1);
  });

  it("isolates a legacy unresolved submission after a successful lookup, without inventing a receipt", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "uncertain",
      attemptedAt: "2026-12-31T15:01:58Z",
    };
    record.attemptedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    assert.equal(
      await deliverPost(
        {
          findPost: async () => undefined,
          publishText: async () => {
            throw new Error("must not create");
          },
        },
        record,
        text,
        async () => {},
      ),
      "needs_review",
    );
    assert.equal(record.bufferPostId, undefined);
  });

  it("distinguishes typed mutation rejection from transport uncertainty", async () => {
    const record = fresh();
    await assert.rejects(
      deliverPost(
        {
          findPost: async () => undefined,
          publishText: async () => {
            throw new BufferPostRejectedError(
              "PostPublishingError",
              "Failed to create post",
            );
          },
        },
        record,
        text,
        async () => {},
      ),
      BufferPostRejectedError,
    );
    assert.equal(record.status, "needs_review");
    assert.equal(record.reviewReason, "rejected");
    assert.match(record.lastError!, /Buffer rejected the post/);
    assert.equal(record.bufferPostId, undefined);
  });

  it("does not hide a prior ambiguous delivery behind an unavailable history service", async () => {
    const record: DeliveryState = {
      ...fresh(),
      status: "uncertain",
      attemptedAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
    };
    await assert.rejects(
      deliverPost(
        {
          findPost: async () => {
            throw new Error("History API unavailable");
          },
          publishText: async () => {
            throw new Error("must not create");
          },
        },
        record,
        text,
        async () => {},
      ),
      /History API unavailable/,
    );
    assert.equal(record.status, "uncertain");
    assert.equal(record.unconfirmedChecks, undefined);
  });
});

it("limits repeated server-confirmed failures while retaining the failed receipt", async () => {
  const record: DeliveryState = {
    ...fresh(),
    status: "failed",
    bufferPostId: "third",
    failedBufferPostIds: ["first", "second"],
  };
  let creates = 0;
  assert.equal(
    await deliverPost(
      {
        findPost: async (lookup) =>
          lookup.id ? { id: lookup.id, status: "error", text } : undefined,
        publishText: async () => {
          creates++;
          return { id: "fourth", status: "sent" };
        },
      },
      record,
      text,
      async () => {},
    ),
    "needs_review",
  );
  assert.equal(record.reviewReason, "repeated_failure");
  assert.equal(record.bufferPostId, "third");
  assert.equal(creates, 0);
});
