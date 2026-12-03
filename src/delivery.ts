import type { BufferPublisher, RecentBufferPost } from "./publishers/buffer.js";
import { BufferRateLimitError } from "./publishers/buffer.js";
import type { CampaignState, DeliveryState } from "./types.js";

export function campaignDelivery(campaign: CampaignState): DeliveryState {
  if (!campaign.delivery) {
    campaign.delivery = {
      status:
        campaign.postStatus === "expired_without_post"
          ? "pending"
          : campaign.postStatus,
      firstSeenAt: campaign.firstSeenAt,
    };
    if (campaign.bufferPostId)
      campaign.delivery.bufferPostId = campaign.bufferPostId;
    if (campaign.postedAt) campaign.delivery.postedAt = campaign.postedAt;
  }
  return campaign.delivery;
}

export function syncCampaignDelivery(campaign: CampaignState): void {
  const delivery = campaign.delivery;
  if (!delivery) return;
  campaign.postStatus = delivery.status;
  if (delivery.bufferPostId) campaign.bufferPostId = delivery.bufferPostId;
  else delete campaign.bufferPostId;
  if (delivery.postedAt) campaign.postedAt = delivery.postedAt;
  if (delivery.lastError) campaign.lastPostError = delivery.lastError;
  else delete campaign.lastPostError;
}

function recordPost(
  record: DeliveryState,
  post: {
    id: string;
    status: string;
    sentAt?: string;
    error?: RecentBufferPost["error"];
  },
): void {
  record.bufferPostId = post.id;
  record.submittedAt ??= new Date().toISOString();
  if (post.status === "sent") {
    record.status = "sent";
    record.postedAt = post.sentAt ?? new Date().toISOString();
  } else if (["failed", "error", "notSent"].includes(post.status)) {
    record.status = "failed";
    throw new Error(
      `Buffer post ${post.id} failed (${post.status})${post.error?.message ? `: ${post.error.message}` : ""}; delivery will be retried on the next batch`,
    );
  } else record.status = "submitted";
}

export async function deliverPost(
  publisher: Pick<BufferPublisher, "findPost" | "publishText">,
  record: DeliveryState,
  text: string,
  persist: () => Promise<void>,
): Promise<DeliveryState["status"]> {
  if (record.status === "sent") return "sent";
  record.postText ??= text;
  try {
    const lookup: {
      id?: string;
      text: string;
      notBeforeAt: string;
      excludeIds?: readonly string[];
    } = {
      text: record.postText,
      notBeforeAt: record.firstSeenAt,
      excludeIds: record.failedBufferPostIds ?? [],
    };
    if (record.bufferPostId) lookup.id = record.bufferPostId;
    let existing: RecentBufferPost | undefined =
      await publisher.findPost(lookup);
    if (!existing || ["failed", "error", "notSent"].includes(existing.status)) {
      // A known receipt remains tied to this delivery even if Buffer's Save
      // changed its text. Prefer a manually sent original over a deleted or
      // failed retry, without relaxing text matching for unrelated posts.
      let accepted: RecentBufferPost | undefined;
      for (const id of record.failedBufferPostIds ?? []) {
        const historical = await publisher.findPost({
          id,
          text: record.postText,
          notBeforeAt: record.firstSeenAt,
        });
        if (historical?.status === "sent") {
          existing = historical;
          break;
        }
        if (
          historical &&
          !["failed", "error", "notSent"].includes(historical.status)
        )
          accepted ??= historical;
      }
      if (existing?.status !== "sent" && accepted) existing = accepted;
    }
    if (!existing && record.bufferPostId) {
      // The tracked retry may have been deleted after an older copy was sent.
      // Recover only an exact current-campaign sent/accepted copy, never create
      // another post just because the tracked receipt disappeared.
      const replacement = await publisher.findPost({
        text: record.postText,
        notBeforeAt: record.firstSeenAt,
        excludeIds: record.failedBufferPostIds ?? [],
      });
      if (
        replacement &&
        !["failed", "error", "notSent"].includes(replacement.status)
      )
        existing = replacement;
    }
    if (existing && ["failed", "error", "notSent"].includes(existing.status)) {
      // A server-confirmed failure can be recreated once in this batch. Keep
      // the old receipt so crash recovery never mistakes it for the new one.
      const failedBufferPostIds = [
        ...new Set([...(record.failedBufferPostIds ?? []), existing.id]),
      ];
      existing = await publisher.findPost({
        text: record.postText,
        notBeforeAt: record.firstSeenAt,
        excludeIds: failedBufferPostIds,
      });
      record.failedBufferPostIds = failedBufferPostIds;
      delete record.bufferPostId;
      delete record.submittedAt;
      record.status = "pending";
    }
    if (existing) recordPost(record, existing);
    else {
      if (
        record.bufferPostId ||
        record.status === "uncertain" ||
        record.status === "submitted" ||
        record.status === "failed"
      ) {
        throw new Error(
          "Buffer delivery could not be confirmed from recent history; automatic duplicate submission is disabled",
        );
      }
      // Commit this checkpoint before the external mutation. A crash or timeout
      // may leave a successfully created post behind, so never blindly resend.
      record.status = "uncertain";
      record.attemptedAt = new Date().toISOString();
      await persist();
      let post;
      try {
        post = await publisher.publishText(record.postText);
      } catch (error) {
        if (error instanceof BufferRateLimitError) record.status = "pending";
        throw error;
      }
      recordPost(record, post);
    }
    delete record.lastError;
    return record.status;
  } catch (error) {
    record.lastError = (
      error instanceof Error ? error.message : String(error)
    ).replace(/((?:token|key|secret|cookie)=)[^\s&]+/giu, "$1[REDACTED]");
    throw error;
  } finally {
    await persist();
  }
}
