import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const owner = "Aethersailor";
const repo = "Custom_OpenClash_Rules";
const token = process.env.GITHUB_TOKEN;
const outputRoot = path.join(process.cwd(), "github-archive");

if (!token) {
  throw new Error("GITHUB_TOKEN is required");
}

const apiHeaders = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "independent-repository-backup",
};

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function fetchResponse(url, { api = true, attempts = 6 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await fetch(url, {
      headers: api ? apiHeaders : { "User-Agent": apiHeaders["User-Agent"] },
      redirect: "follow",
    });
    if (response.ok) return response;
    const retryable = response.status === 403 || response.status === 429 || response.status >= 500;
    if (!retryable || attempt === attempts) {
      const body = await response.text();
      throw new Error(`${response.status} ${url}: ${body.slice(0, 500)}`);
    }
    const reset = Number(response.headers.get("x-ratelimit-reset") || 0) * 1000;
    const resetDelay = reset > Date.now() ? Math.min(reset - Date.now() + 1000, 60_000) : 0;
    await sleep(Math.max(resetDelay, attempt * attempt * 1000));
  }
}

async function fetchJson(url) {
  const response = await fetchResponse(url);
  return response.json();
}

async function paginate(url) {
  const items = [];
  let pageUrl = url;
  while (pageUrl) {
    const response = await fetchResponse(pageUrl);
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error(`Expected an array from ${pageUrl}`);
    items.push(...page);
    const link = response.headers.get("link") || "";
    const next = link.split(",").map((part) => part.trim()).find((part) => part.endsWith('rel="next"'));
    pageUrl = next ? next.match(/^<([^>]+)>/)?.[1] : undefined;
  }
  return items;
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function safeTitle(title) {
  return String(title || "").replaceAll("[", "\\[").replaceAll("]", "\\]").replaceAll("\n", " ");
}

function actor(value) {
  return value?.login ? `@${value.login}` : "unknown";
}

function markdownBody(value) {
  return value && String(value).trim() ? String(value).trim() : "_(no body)_";
}

function formatDiscussion(entry) {
  return [
    `### ${actor(entry.user)} — ${entry.created_at || entry.submitted_at || "unknown time"}`,
    "",
    markdownBody(entry.body),
    "",
  ].join("\n");
}

function issueMarkdown(record, rewriteUrl) {
  const { issue, comments, pull, reviews, review_comments: reviewComments } = record;
  const kind = pull ? "Pull request" : "Issue";
  const lines = [
    `# ${kind} #${issue.number}: ${issue.title}`,
    "",
    `- State: ${issue.state}${pull?.merged ? " (merged)" : ""}`,
    `- Author: ${actor(issue.user)}`,
    `- Created: ${issue.created_at}`,
    `- Updated: ${issue.updated_at}`,
    `- Closed: ${issue.closed_at || "not closed"}`,
    `- Original URL: ${issue.html_url}`,
    "",
    "## Body",
    "",
    markdownBody(issue.body),
    "",
    `## Conversation comments (${comments.length})`,
    "",
    ...comments.flatMap((comment) => [formatDiscussion(comment)]),
  ];
  if (pull) {
    lines.push(
      `## Reviews (${reviews.length})`,
      "",
      ...reviews.flatMap((review) => [
        `### ${actor(review.user)} — ${review.submitted_at || "unknown time"} — ${review.state}`,
        "",
        markdownBody(review.body),
        "",
      ]),
      `## Inline review comments (${reviewComments.length})`,
      "",
      ...reviewComments.flatMap((comment) => [
        `### ${actor(comment.user)} — ${comment.created_at || "unknown time"} — \`${comment.path || "unknown path"}\``,
        "",
        markdownBody(comment.body),
        "",
      ]),
    );
  }
  return rewriteUrl(`${lines.join("\n")}\n`);
}

const repository = await fetchJson(`https://api.github.com/repos/${owner}/${repo}`);
const issues = await paginate(`https://api.github.com/repos/${owner}/${repo}/issues?state=all&sort=created&direction=asc&per_page=100`);
const labels = await paginate(`https://api.github.com/repos/${owner}/${repo}/labels?per_page=100`);
const milestones = await paginate(`https://api.github.com/repos/${owner}/${repo}/milestones?state=all&per_page=100`);
const releases = await paginate(`https://api.github.com/repos/${owner}/${repo}/releases?per_page=100`);

const records = await mapLimit(issues, 6, async (issue, index) => {
  const commentsPromise = paginate(`${issue.comments_url}?per_page=100`);
  if (!issue.pull_request) {
    const comments = await commentsPromise;
    process.stdout.write(`\rExported ${index + 1}/${issues.length}`);
    return { issue, comments };
  }
  const number = issue.number;
  const [comments, pull, reviews, reviewComments, commits, files] = await Promise.all([
    commentsPromise,
    fetchJson(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}`),
    paginate(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`),
    paginate(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/comments?per_page=100`),
    paginate(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`),
    paginate(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`),
  ]);
  process.stdout.write(`\rExported ${index + 1}/${issues.length}`);
  return { issue, comments, pull, reviews, review_comments: reviewComments, commits, files };
});
process.stdout.write("\n");

const attachmentPattern = /https:\/\/(?:user-images\.githubusercontent\.com|private-user-images\.githubusercontent\.com|github\.com\/user-attachments\/assets)\/[^\s)<>\"]+/g;
const attachmentUrls = new Set();
for (const record of records) {
  const text = JSON.stringify(record);
  for (const match of text.matchAll(attachmentPattern)) attachmentUrls.add(match[0].replace(/[.,;:]$/, ""));
}

await mkdir(path.join(outputRoot, "assets"), { recursive: true });
const assetEntries = await mapLimit([...attachmentUrls], 4, async (url, index) => {
  try {
    const response = await fetchResponse(url, { api: false, attempts: 4 });
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    const urlName = path.basename(new URL(url).pathname);
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    const extensionByType = {
      "image/png": ".png",
      "image/jpeg": ".jpg",
      "image/gif": ".gif",
      "image/webp": ".webp",
      "video/mp4": ".mp4",
      "application/pdf": ".pdf",
    }[contentType.split(";")[0]] || "";
    const existingExtension = path.extname(urlName).slice(0, 12);
    const filename = `${digest.slice(0, 16)}${existingExtension || extensionByType || ".bin"}`;
    await writeFile(path.join(outputRoot, "assets", filename), bytes);
    process.stdout.write(`\rDownloaded attachment ${index + 1}/${attachmentUrls.size}`);
    return { url, filename, sha256: digest, size: bytes.length, content_type: contentType };
  } catch (error) {
    return { url, error: String(error) };
  }
});
if (attachmentUrls.size) process.stdout.write("\n");

const assetMap = new Map(assetEntries.filter((entry) => entry.filename).map((entry) => [entry.url, entry.filename]));
const rewriteUrl = (text) => {
  let result = text;
  for (const [url, filename] of assetMap) result = result.replaceAll(url, `../assets/${filename}`);
  return result;
};

await mkdir(path.join(outputRoot, "issues"), { recursive: true });
await mkdir(path.join(outputRoot, "pulls"), { recursive: true });
await writeFile(path.join(outputRoot, "repository.json"), jsonText(repository));
await writeFile(path.join(outputRoot, "labels.json"), jsonText(labels));
await writeFile(path.join(outputRoot, "milestones.json"), jsonText(milestones));
await writeFile(path.join(outputRoot, "releases.json"), jsonText(releases));
await writeFile(path.join(outputRoot, "assets-manifest.json"), jsonText(assetEntries));

for (const record of records) {
  const directory = record.pull ? "pulls" : "issues";
  const basename = String(record.issue.number).padStart(4, "0");
  await writeFile(path.join(outputRoot, directory, `${basename}.json`), jsonText(record));
  await writeFile(path.join(outputRoot, directory, `${basename}.md`), issueMarkdown(record, rewriteUrl));
}

const issueRecords = records.filter((record) => !record.pull);
const pullRecords = records.filter((record) => record.pull);
const manifest = {
  snapshot_generated_at: new Date().toISOString(),
  source_repository: `${owner}/${repo}`,
  source_repository_id: repository.id,
  source_default_branch: repository.default_branch,
  source_pushed_at: repository.pushed_at,
  issues: issueRecords.length,
  pull_requests: pullRecords.length,
  discussion_comments: records.reduce((sum, record) => sum + record.comments.length, 0),
  reviews: pullRecords.reduce((sum, record) => sum + record.reviews.length, 0),
  inline_review_comments: pullRecords.reduce((sum, record) => sum + record.review_comments.length, 0),
  releases: releases.length,
  downloaded_attachments: assetEntries.filter((entry) => entry.filename).length,
  failed_attachments: assetEntries.filter((entry) => entry.error).length,
};
await writeFile(path.join(outputRoot, "manifest.json"), jsonText(manifest));

const indexLines = [
  "# GitHub metadata archive",
  "",
  `Snapshot of [${owner}/${repo}](https://github.com/${owner}/${repo}) generated at ${manifest.snapshot_generated_at}.`,
  "",
  "This branch preserves issue and pull-request text, comments, reviews, inline review comments, file lists, commit metadata, labels, milestones, release metadata, and referenced GitHub-hosted attachments. Raw API payloads are stored beside readable Markdown copies.",
  "",
  `- Issues: ${manifest.issues}`,
  `- Pull requests: ${manifest.pull_requests}`,
  `- Conversation comments: ${manifest.discussion_comments}`,
  `- Reviews: ${manifest.reviews}`,
  `- Inline review comments: ${manifest.inline_review_comments}`,
  `- Downloaded attachments: ${manifest.downloaded_attachments}`,
  `- Failed attachment downloads: ${manifest.failed_attachments}`,
  "",
  "## Issues",
  "",
  ...issueRecords.map((record) => `- [#${record.issue.number}: ${safeTitle(record.issue.title)}](issues/${String(record.issue.number).padStart(4, "0")}.md)`),
  "",
  "## Pull requests",
  "",
  ...pullRecords.map((record) => `- [#${record.issue.number}: ${safeTitle(record.issue.title)}](pulls/${String(record.issue.number).padStart(4, "0")}.md)`),
  "",
];
await writeFile(path.join(outputRoot, "README.md"), indexLines.join("\n"));
await writeFile(path.join(outputRoot, "export-github-metadata.mjs"), await (await import("node:fs/promises")).readFile(new URL(import.meta.url)), { flag: "w" });

console.log(JSON.stringify(manifest, null, 2));
