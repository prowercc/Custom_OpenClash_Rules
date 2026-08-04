import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const owner = "Aethersailor";
const repo = "Custom_OpenClash_Rules";
const token = process.env.GITHUB_TOKEN;
const outputRoot = path.join(process.cwd(), "github-archive");
const discussionsRoot = path.join(outputRoot, "discussions");

if (!token) throw new Error("GITHUB_TOKEN is required");

const headers = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "independent-repository-backup",
};
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function graphql(query, variables, attempts = 6) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    const payload = await response.json();
    if (response.ok && !payload.errors) return payload.data;
    const message = JSON.stringify(payload.errors || payload).slice(0, 1000);
    if (attempt === attempts || (response.status < 500 && response.status !== 403 && response.status !== 429)) {
      throw new Error(`${response.status}: ${message}`);
    }
    await sleep(attempt * attempt * 1000);
  }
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

const listQuery = `
  query($owner: String!, $name: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      discussions(first: 50, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id number title body bodyHTML createdAt updatedAt closedAt url
          author { login }
          category { name slug }
        }
      }
    }
  }
`;

const commentsQuery = `
  query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      discussion(number: $number) {
        comments(first: 50, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id body bodyHTML createdAt updatedAt isAnswer
            author { login }
            replies(first: 50) {
              pageInfo { hasNextPage endCursor }
              nodes { id body bodyHTML createdAt updatedAt author { login } }
            }
          }
        }
      }
    }
  }
`;

const repliesQuery = `
  query($id: ID!, $after: String) {
    node(id: $id) {
      ... on DiscussionComment {
        replies(first: 50, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id body bodyHTML createdAt updatedAt author { login } }
        }
      }
    }
  }
`;

const discussions = [];
let discussionCursor = null;
do {
  const data = await graphql(listQuery, { owner, name: repo, after: discussionCursor });
  const connection = data.repository.discussions;
  discussions.push(...connection.nodes);
  discussionCursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
} while (discussionCursor);

const records = await mapLimit(discussions, 5, async (discussion, index) => {
  const comments = [];
  let commentCursor = null;
  do {
    const data = await graphql(commentsQuery, { owner, name: repo, number: discussion.number, after: commentCursor });
    const connection = data.repository.discussion.comments;
    for (const comment of connection.nodes) {
      const replies = [...comment.replies.nodes];
      let replyCursor = comment.replies.pageInfo.hasNextPage ? comment.replies.pageInfo.endCursor : null;
      while (replyCursor) {
        const replyData = await graphql(repliesQuery, { id: comment.id, after: replyCursor });
        replies.push(...replyData.node.replies.nodes);
        replyCursor = replyData.node.replies.pageInfo.hasNextPage ? replyData.node.replies.pageInfo.endCursor : null;
      }
      comments.push({ ...comment, replies });
      delete comments.at(-1).replies.pageInfo;
      delete comments.at(-1).replies.nodes;
    }
    commentCursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
  } while (commentCursor);
  process.stdout.write(`\rExported discussion ${index + 1}/${discussions.length}`);
  return { discussion, comments };
});
process.stdout.write("\n");

const attachmentPattern = /https:\/\/(?:user-images\.githubusercontent\.com|private-user-images\.githubusercontent\.com|github\.com\/user-attachments\/assets)\/[^\s)<>\"]+/g;
const existingAssets = JSON.parse(await readFile(path.join(outputRoot, "assets-manifest.json"), "utf8"));
const existingUrls = new Set(existingAssets.map((entry) => entry.url));
const newUrls = new Set();
for (const record of records) {
  for (const match of JSON.stringify(record).matchAll(attachmentPattern)) {
    const url = match[0].replace(/[.,;:]$/, "");
    if (!existingUrls.has(url)) newUrls.add(url);
  }
}

const newAssets = await mapLimit([...newUrls], 4, async (url, index) => {
  try {
    const response = await fetch(url, { redirect: "follow", headers: { "User-Agent": headers["User-Agent"] } });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    const pathname = new URL(url).pathname;
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    const extensionByType = {
      "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
      "video/mp4": ".mp4", "application/pdf": ".pdf",
    }[contentType.split(";")[0]] || "";
    const existingExtension = path.extname(path.basename(pathname)).slice(0, 12);
    const filename = `${digest.slice(0, 16)}${existingExtension || extensionByType || ".bin"}`;
    await writeFile(path.join(outputRoot, "assets", filename), bytes);
    process.stdout.write(`\rDownloaded discussion attachment ${index + 1}/${newUrls.size}`);
    return { url, filename, sha256: digest, size: bytes.length, content_type: contentType };
  } catch (error) {
    return { url, error: String(error) };
  }
});
if (newUrls.size) process.stdout.write("\n");

const allAssets = [...existingAssets, ...newAssets];
const assetMap = new Map(allAssets.filter((entry) => entry.filename).map((entry) => [entry.url, entry.filename]));
function assetKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.replace(/^private-/, "")}${parsed.pathname}`;
  } catch {
    return url;
  }
}
const assetPathMap = new Map(allAssets.filter((entry) => entry.filename).map((entry) => [assetKey(entry.url), entry.filename]));
function rewriteUrls(text) {
  let result = text;
  for (const [url, filename] of assetMap) result = result.replaceAll(url, `../assets/${filename}`);
  result = result.replace(attachmentPattern, (url) => {
    const filename = assetPathMap.get(assetKey(url.replace(/[.,;:]$/, "")));
    return filename ? `../assets/${filename}` : url;
  });
  return result;
}
function actor(value) { return value?.login ? `@${value.login}` : "unknown"; }
function body(value) { return value && String(value).trim() ? String(value).trim() : "_(no body)_"; }
function safeTitle(value) { return String(value || "").replaceAll("[", "\\[").replaceAll("]", "\\]").replaceAll("\n", " "); }
function discussionMarkdown(record) {
  const { discussion, comments } = record;
  const lines = [
    `# Discussion #${discussion.number}: ${discussion.title}`,
    "",
    `- Category: ${discussion.category?.name || "unknown"}`,
    `- Author: ${actor(discussion.author)}`,
    `- Created: ${discussion.createdAt}`,
    `- Updated: ${discussion.updatedAt}`,
    `- Closed: ${discussion.closedAt || "not closed"}`,
    `- Original URL: ${discussion.url}`,
    "",
    "## Body",
    "",
    body(discussion.body),
    "",
    `## Comments (${comments.length})`,
    "",
  ];
  for (const comment of comments) {
    lines.push(`### ${actor(comment.author)} — ${comment.createdAt}${comment.isAnswer ? " — chosen answer" : ""}`, "", body(comment.body), "");
    for (const reply of comment.replies) {
      lines.push(`#### Reply by ${actor(reply.author)} — ${reply.createdAt}`, "", body(reply.body), "");
    }
  }
  return rewriteUrls(`${lines.join("\n")}\n`);
}

await mkdir(discussionsRoot, { recursive: true });
for (const record of records) {
  const basename = String(record.discussion.number).padStart(4, "0");
  await writeFile(path.join(discussionsRoot, `${basename}.json`), `${JSON.stringify(record, null, 2)}\n`);
  await writeFile(path.join(discussionsRoot, `${basename}.md`), discussionMarkdown(record));
}
await writeFile(path.join(outputRoot, "assets-manifest.json"), `${JSON.stringify(allAssets, null, 2)}\n`);

const manifestPath = path.join(outputRoot, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.discussions = records.length;
manifest.discussion_top_level_comments = records.reduce((sum, record) => sum + record.comments.length, 0);
manifest.discussion_replies = records.reduce((sum, record) => sum + record.comments.reduce((inner, comment) => inner + comment.replies.length, 0), 0);
manifest.downloaded_attachments = allAssets.filter((entry) => entry.filename).length;
manifest.failed_attachments = allAssets.filter((entry) => entry.error).length;
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const readmePath = path.join(outputRoot, "README.md");
let readme = await readFile(readmePath, "utf8");
readme = readme.replace(
  /(- Failed attachment downloads: \d+)/,
  `$1\n- Discussions: ${manifest.discussions}\n- Discussion comments: ${manifest.discussion_top_level_comments}\n- Discussion replies: ${manifest.discussion_replies}`,
);
readme += [
  "",
  "## Discussions",
  "",
  ...records.map((record) => `- [#${record.discussion.number}: ${safeTitle(record.discussion.title)}](discussions/${String(record.discussion.number).padStart(4, "0")}.md)`),
  "",
].join("\n");
await writeFile(readmePath, readme);
await writeFile(path.join(outputRoot, "export-github-discussions.mjs"), await readFile(new URL(import.meta.url)));

console.log(JSON.stringify({
  discussions: manifest.discussions,
  comments: manifest.discussion_top_level_comments,
  replies: manifest.discussion_replies,
  new_attachments: newAssets.filter((entry) => entry.filename).length,
  failed_new_attachments: newAssets.filter((entry) => entry.error).length,
}, null, 2));
