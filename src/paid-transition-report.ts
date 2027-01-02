import type { PaidTransition } from "./paid-transition.js";
import type { ReportError } from "./types.js";

export interface PaidTransitionReport {
  schemaVersion: 2;
  run: {
    startedAt: string;
    finishedAt: string;
    timezone: "Asia/Tokyo";
  };
  detection: {
    searchedQueries: number;
    candidates: number;
    detectedAnnouncements: number;
    detectedProducts: number;
  };
  posting: {
    submitted?: number;
    needsReview?: number;
    succeeded: number;
    failed: number;
    skipped: number;
  };
  transitions: PaidTransition[];
  posts: Array<Record<string, string>>;
  errors: ReportError[];
}

function formatJst(value: string): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    dateStyle: "medium",
    timeStyle: "long",
  }).format(new Date(value));
}

function formatDateJst(value: string | undefined): string {
  if (!value) return "未発表";
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    dateStyle: "medium",
  }).format(new Date(value));
}

function timingDescription(item: PaidTransition): string {
  if (item.relativeFreePeriod) {
    const { amount, unit, anchor } = item.relativeFreePeriod;
    const unitText =
      unit === "day" ? "日間" : unit === "week" ? "週間" : "か月間";
    return `無料期間: ${anchor === "release" ? "リリース後" : "告知後"}${amount}${unitText}`;
  }
  return `有料化最短日: ${formatDateJst(item.notBeforeAt)}`;
}

export function renderPaidTransitionMarkdown(
  report: PaidTransitionReport,
): string {
  return [
    "# Steam有料化予定レーダー 実行レポート",
    "",
    `- 実行日時: ${formatJst(report.run.startedAt)}`,
    `- 終了日時: ${formatJst(report.run.finishedAt)}`,
    `- ニュース検索数: ${report.detection.searchedQueries}`,
    `- 候補ゲーム数: ${report.detection.candidates}`,
    `- 検出ゲーム数: ${report.detection.detectedProducts}`,
    `- 投稿成功: ${report.posting.succeeded}`,
    `- 受付済み・送信確認待ち: ${report.posting.submitted ?? 0}`,
    `- 要確認: ${report.posting.needsReview ?? 0}`,
    `- 投稿失敗: ${report.posting.failed}`,
    `- 投稿スキップ: ${report.posting.skipped}`,
    "",
    "## 検出内容",
    "",
    ...(report.transitions.length
      ? report.transitions.map(
          (item) =>
            `- [${item.title}](${item.storeUrl}) — News ID: ${item.announcementId}, ${timingDescription(item)}`,
        )
      : ["検出されませんでした。"]),
    "",
    "## 投稿の要確認",
    "",
    ...report.posts
      .filter((post) => post.status === "needs_review")
      .map(
        (post) =>
          `- ${post.title ?? post.id}: ${post.error ?? "Manual review required"}`,
      ),
    "",
    "## エラー",
    "",
    ...(report.errors.length
      ? report.errors.map(
          (error) => `- ${error.productId ?? "-"}: ${error.message}`,
        )
      : ["エラーはありません。"]),
    "",
  ].join("\n");
}

export function shouldPersistPaidTransitionReport(
  report: PaidTransitionReport,
): boolean {
  return report.posts.length > 0 || report.errors.length > 0;
}
