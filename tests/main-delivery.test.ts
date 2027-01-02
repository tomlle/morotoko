import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  rm,
  readdir,
  mkdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const runner = fileURLToPath(new URL("./helpers/run-main.ts", import.meta.url));
const loader = new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url)
  .href;
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const execute = (root: string, mode: string, paid = false) =>
  spawnSync(process.execPath, ["--import", loader, runner], {
    cwd: root,
    encoding: "utf8",
    timeout: 10000,
    env: {
      ...process.env,
      TEST_MODE: mode,
      TEST_ENTRY: paid ? "paid" : "promotions",
      POST_TO_X: "true",
      BUFFER_API_KEY: "test-only",
      BUFFER_CHANNEL_ID: "test-channel",
      STEAM_COUNTRY: "JP",
      RUN_REPORT_ROOT: join(root, "reports"),
      PERSISTENT_REPORT_ROOT: "",
      GITHUB_RUN_ID: `${mode}-${Date.now()}`,
    },
  });
async function report(root: string) {
  const files = await readdir(join(root, "reports"), { recursive: true });
  const path = files
    .filter((file) => file.endsWith(".json"))
    .sort()
    .at(-1)!;
  return json(join(root, "reports", path));
}

describe("entry-point delivery lifecycle", () => {
  it("does not suppress a new promotion because of an old post with the same URL", async () => {
    const root = await mkdtemp(join(tmpdir(), "radar-main-"));
    try {
      const result = execute(root, "old-url");
      assert.equal(result.status, 0, result.stderr);
      const state = await json(join(root, "data/state.json"));
      assert.equal(state.campaigns["steam:100:1"].bufferPostId, "new-1");
      assert.equal((await json(join(root, "buffer-mutations.json"))).length, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const paid of [false, true]) {
    it(`tracks accepted ${paid ? "paid-transition" : "promotion"} posts until sent, even when detection becomes empty`, async () => {
      const root = await mkdtemp(join(tmpdir(), "radar-queued-"));
      try {
        const first = execute(root, "queued", paid);
        assert.equal(first.status, 0, first.stderr);
        const path = join(
          root,
          paid ? "data/paid-transition-state.json" : "data/state.json",
        );
        const delivery = (state: any) =>
          paid
            ? state.products["steam:100"].event
            : state.campaigns["steam:100:1"].delivery;
        assert.equal(delivery(await json(path)).status, "submitted");
        assert.equal((await report(root)).posting.succeeded, 0);
        assert.equal((await report(root)).posting.submitted, 1);
        const second = execute(root, "confirm", paid);
        assert.equal(second.status, 0, second.stderr);
        assert.equal(delivery(await json(path)).status, "sent");
        assert.equal(
          (await json(join(root, "buffer-mutations.json"))).length,
          1,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  it("persists an ambiguous creation and recovers it without a duplicate submission", async () => {
    const root = await mkdtemp(join(tmpdir(), "radar-uncertain-"));
    try {
      const first = execute(root, "timeout");
      assert.equal(first.status, 1, first.stderr);
      assert.equal(
        (await json(join(root, "data/state.json"))).campaigns["steam:100:1"]
          .postStatus,
        "uncertain",
      );
      const second = execute(root, "unconfirmed");
      assert.equal(second.status, 1, second.stderr);
      assert.equal((await json(join(root, "buffer-mutations.json"))).length, 1);
      const third = execute(root, "recover");
      assert.equal(third.status, 0, third.stderr);
      assert.equal(
        (await json(join(root, "data/state.json"))).campaigns["steam:100:1"]
          .postStatus,
        "sent",
      );
      assert.equal((await json(join(root, "buffer-mutations.json"))).length, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const paid of [false, true])
    it(`automatically recovers a failed ${paid ? "paid transition" : "promotion"} in a later batch`, async () => {
      const root = await mkdtemp(join(tmpdir(), "radar-failed-"));
      try {
        const path = join(
          root,
          paid ? "data/paid-transition-state.json" : "data/state.json",
        );
        const delivery = (state: any) =>
          paid
            ? state.products["steam:100"].event
            : state.campaigns["steam:100:1"].delivery;
        assert.equal(execute(root, "queued", paid).status, 0);
        assert.equal(execute(root, "confirm-failed", paid).status, 0);
        let saved = delivery(await json(path));
        assert.equal(saved.status, "submitted");
        assert.equal(saved.bufferPostId, "new-2");
        assert.deepEqual(saved.failedBufferPostIds, ["new-1"]);
        assert.equal(
          (await json(join(root, "buffer-mutations.json"))).length,
          2,
        );
        assert.equal(execute(root, "confirm", paid).status, 0);
        saved = delivery(await json(path));
        assert.equal(saved.status, "sent");
        assert.equal(saved.bufferPostId, "new-2");
        assert.equal(
          (await json(join(root, "buffer-mutations.json"))).length,
          2,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  it("tracks a queued ending reminder and confirms it without reposting", async () => {
    const root = await mkdtemp(join(tmpdir(), "radar-reminder-"));
    try {
      await mkdir(join(root, "data"));
      const campaign = {
        kind: "free_to_keep",
        id: "steam:100:1",
        store: "steam",
        productId: "100",
        generation: 1,
        title: "Test Game",
        storeUrl: "https://store.steampowered.com/app/100/",
        initialPrice: 120000,
        currency: "JPY",
        discountPercent: 100,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: "2026-01-01T00:00:00Z",
        active: true,
        consecutiveMisses: 0,
        postStatus: "sent",
        postAttempts: 1,
        bufferPostId: "initial-sent",
        postedAt: new Date(Date.now() - 7200000).toISOString(),
        endsAt: new Date(Date.now() + 21600000).toISOString(),
      };
      await writeFile(
        join(root, "data/state.json"),
        JSON.stringify({
          schemaVersion: 1,
          campaigns: { "steam:100:1": campaign },
          products: {
            "steam:100": { generation: 1, activeCampaignId: "steam:100:1" },
          },
        }),
      );
      const first = execute(root, "queued");
      assert.equal(first.status, 0, first.stderr);
      let saved = (await json(join(root, "data/state.json"))).campaigns[
        "steam:100:1"
      ];
      assert.equal(saved.endingReminderDelivery.status, "submitted");
      assert.equal(saved.endingReminderPostedAt, undefined);
      const second = execute(root, "confirm");
      assert.equal(second.status, 0, second.stderr);
      saved = (await json(join(root, "data/state.json"))).campaigns[
        "steam:100:1"
      ];
      assert.equal(saved.endingReminderDelivery.status, "sent");
      assert.ok(saved.endingReminderPostedAt);
      const mutations = await json(join(root, "buffer-mutations.json"));
      assert.equal(mutations.length, 1);
      assert.match(mutations[0].text, /まもなく終了/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("isolated delivery entry point", () => {
  for (const paid of [false, true]) {
    it(
      "quarantines one unresolved delivery without failing subsequent batches (" +
        paid +
        ")",
      async () => {
        const root = await mkdtemp(join(tmpdir(), "radar-review-"));
        try {
          assert.equal(execute(root, "timeout", paid).status, 1);
          const path = join(
            root,
            paid ? "data/paid-transition-state.json" : "data/state.json",
          );
          const record = (state: any) =>
            paid
              ? state.products["steam:100"].event
              : state.campaigns["steam:100:1"].delivery;
          let state = await json(path);
          record(state).attemptedAt = new Date(
            Date.now() - 25 * 3600_000,
          ).toISOString();
          await writeFile(path, JSON.stringify(state));
          const result = execute(root, "unconfirmed", paid);
          assert.equal(result.status, 0, result.stderr);
          const saved = record(await json(path));
          assert.equal(saved.status, "needs_review");
          assert.equal((await report(root)).posting.needsReview, 1);
          const later = execute(root, "unconfirmed", paid);
          assert.equal(later.status, 0, later.stderr);
          assert.equal(record(await json(path)).status, "needs_review");
          assert.equal(
            (await json(join(root, "buffer-mutations.json"))).length,
            1,
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  }
});

it("keeps a new campaign posting while an old quarantined campaign remains visible", async () => {
  const root = await mkdtemp(join(tmpdir(), "radar-isolation-"));
  try {
    assert.equal(execute(root, "timeout").status, 1);
    const path = join(root, "data/state.json");
    const state = await json(path);
    const old = state.campaigns["steam:100:1"];
    delete state.campaigns["steam:100:1"];
    delete state.products["steam:100"];
    old.id = "steam:999:1";
    old.productId = "999";
    old.title = "Old Game";
    old.storeUrl = "https://store.steampowered.com/app/999/";
    old.delivery.postText = "Old Game https://store.steampowered.com/app/999/";
    old.delivery.attemptedAt = new Date(
      Date.now() - 25 * 3600_000,
    ).toISOString();
    state.campaigns["steam:999:1"] = old;
    state.products["steam:999"] = { generation: 1, activeCampaignId: old.id };
    await writeFile(path, JSON.stringify(state));
    const result = execute(root, "old-url");
    assert.equal(result.status, 0, result.stderr);
    const after = await json(path);
    assert.equal(after.campaigns["steam:999:1"].postStatus, "needs_review");
    assert.equal(after.campaigns["steam:100:1"].postStatus, "sent");
    const mutations = await json(join(root, "buffer-mutations.json"));
    assert.equal(mutations.length, 2);
    assert.match(mutations[1].text, /app\/100\//u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
