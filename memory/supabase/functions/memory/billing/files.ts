import type { Verdict } from "./entitlement.ts";

export const FILE_BYTES_UNDER = 15_000_000;

export type FileLimits = {
  planId: string | null;
  plan: string;
  total: number | null;
  unlimited: boolean;
  downloads: number | null;
  maxFile: number;
  anyFile: boolean;
};

export const fileLimitsOf = (v: Verdict | null | undefined): FileLimits => ({
  planId: v?.plan.id ?? null,
  plan: v?.plan.name ?? "Owner",
  total: v ? v.plan.blob_bytes_total : null,
  unlimited: v?.plan.unlimited_storage === true,
  downloads: v ? v.plan.egress_bytes_month : null,
  maxFile: v?.plan.max_file_bytes ?? FILE_BYTES_UNDER,
  anyFile: v ? v.plan.allow_binary_blobs : true,
});

const tenths = (n: number) => (Math.floor(n * 10) / 10).toLocaleString("en-US");
export function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${tenths(bytes / 1e9)} GB`;
  if (bytes >= 1e6) return `${tenths(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${tenths(bytes / 1e3)} KB`;
  return `${bytes} bytes`;
}

const ELSEWHERE = "Google Drive, S3 or R2";
export const NO_FILES = (plan: string) => `the ${plan} plan doesn't store files. Put the file in ${ELSEWHERE} and save the link.`;
const PARTNER = "Your Partner pass includes 5 GB by default and can be raised — message us for a custom override, or store files 15 MB and up in Google Drive, S3 or R2 and save the link.";
const named = (l: FileLimits) => l.planId === "partner" ? "Partner pass" : `${l.plan} plan`;

export const tooBig = (name: string, bytes: number, l: FileLimits) =>
  `Not stored: ${name} is ${sizeText(bytes)}, and Clyde takes files under ${sizeText(l.maxFile)}. Put it in ${ELSEWHERE}, then save the link in the note or message. ` +
  "Check that whoever needs it can open the link.";

export const textOnly = (name: string, mediaType: string, l: FileLimits) =>
  `Not stored: ${name} is ${mediaType}, and the ${l.plan} plan stores Markdown and text files only. If it is text, send it with a media_type like text/markdown. ` +
  `If it isn't, put it in ${ELSEWHERE} and save the link.`;

export const notText = (name: string, l: FileLimits) =>
  `Not stored: ${name} isn't plain UTF-8 text, and the ${l.plan} plan stores Markdown and text files only. Put it in ${ELSEWHERE} and save the link.`;

export function storageFull(need: number, used: number, l: FileLimits): string {
  const total = l.total ?? 0, left = Math.max(0, total - used);
  const head = `Not stored: this needs ${sizeText(need)} and your ${named(l)} has ${sizeText(left)} of its ${sizeText(total)} left. `;
  return head + (l.planId === "partner" ? PARTNER
    : `Delete files you no longer need under Files at heyclyde.me/settings, or store this one in ${ELSEWHERE} and save the link.`);
}

export const memoryFull = (need: number, used: number, cap: number) =>
  `Not stored: this needs ${need} bytes, and memory holds ${used} of the ${cap} it may. Delete files you no longer need, then try again.`;

export const downloadsSpent = (need: number, l: FileLimits, resets: string) =>
  `Your ${named(l)} has less than ${sizeText(need)} of its ${sizeText(l.downloads ?? 0)} of downloads left this month. It starts again on ${resets}. ` +
  "Your files are safe, and the person can still export them from Settings." + (l.planId === "partner" ? " Message us to raise it." : "");
