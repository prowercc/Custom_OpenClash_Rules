import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const token = process.env.GITHUB_TOKEN;
const root = path.join(process.cwd(), "github-archive");
const assetsDirectory = path.join(root, "assets");
if (!token) throw new Error("GITHUB_TOKEN is required");

const headers = {
  Accept: "application/vnd.github.html+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "independent-repository-backup",
};
const attachmentPattern = /https:\/\/(?:user-images\.githubusercontent\.com|private-user-images\.githubusercontent\.com|github\.com\/user-attachments\/assets)\/[^\s)<>\"]+/g;

function assetKey(url) {
  const parsed = new URL(url.replaceAll("&amp;", "&"));
  return `${parsed.hostname.replace(/^private-/, "")}${parsed.pathname}`;
}

const manifestPath = path.join(root, "assets-manifest.json");
const assetManifest = JSON.parse(await readFile(manifestPath, "utf8"));
const failed = assetManifest.filter((entry) => entry.error);
const successfulByKey = new Map(assetManifest.filter((entry) => entry.filename).map((entry) => [assetKey(entry.url), entry]));
for (const entry of failed) {
  const existing = successfulByKey.get(assetKey(entry.url));
  if (!existing) continue;
  Object.assign(entry, {
    filename: existing.filename,
    sha256: existing.sha256,
    size: existing.size,
    content_type: existing.content_type,
    recovered_from_url: existing.url,
  });
  delete entry.error;
}
const unresolved = failed.filter((entry) => entry.error);
const failedKeys = new Set(unresolved.map((entry) => assetKey(entry.url)));
const sources = new Map();

for (const directory of ["issues", "pulls"]) {
  for (const filename of await readdir(path.join(root, directory))) {
    if (!filename.endsWith(".json")) continue;
    const record = JSON.parse(await readFile(path.join(root, directory, filename), "utf8"));
    const candidates = [record.issue, ...(record.comments || []), ...(record.reviews || []), ...(record.review_comments || [])];
    for (const candidate of candidates) {
      if (!candidate?.body || !candidate?.url) continue;
      const bodyUrls = candidate.body.match(attachmentPattern) || [];
      for (const url of bodyUrls) {
        const key = assetKey(url.replace(/[.,;:]$/, ""));
        if (failedKeys.has(key)) sources.set(key, candidate.url);
      }
    }
  }
}

const renderedCache = new Map();
async function renderedBody(apiUrl) {
  if (!renderedCache.has(apiUrl)) {
    renderedCache.set(apiUrl, (async () => {
      const response = await fetch(apiUrl, { headers });
      if (!response.ok) throw new Error(`${response.status} ${apiUrl}`);
      const payload = await response.json();
      return payload.body_html || "";
    })());
  }
  return renderedCache.get(apiUrl);
}

const recovered = new Map();
for (const [key, apiUrl] of sources) {
  const html = await renderedBody(apiUrl);
  const freshUrl = (html.match(attachmentPattern) || []).map((url) => url.replaceAll("&amp;", "&")).find((url) => assetKey(url) === key);
  if (!freshUrl) continue;
  const response = await fetch(freshUrl, { redirect: "follow", headers: { "User-Agent": headers["User-Agent"] } });
  if (!response.ok) continue;
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const pathname = new URL(freshUrl).pathname;
  const contentType = response.headers.get("content-type") || "application/octet-stream";
  const extensionByType = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
    "video/mp4": ".mp4", "application/pdf": ".pdf",
  }[contentType.split(";")[0]] || "";
  const extension = path.extname(path.basename(pathname)).slice(0, 12) || extensionByType || ".bin";
  const filename = `${digest.slice(0, 16)}${extension}`;
  await writeFile(path.join(assetsDirectory, filename), bytes);
  recovered.set(key, { filename, sha256: digest, size: bytes.length, content_type: contentType, recovered_from_url: freshUrl });
}

for (const entry of unresolved) {
  const replacement = recovered.get(assetKey(entry.url));
  if (!replacement) continue;
  Object.assign(entry, replacement);
  delete entry.error;
}
await writeFile(manifestPath, `${JSON.stringify(assetManifest, null, 2)}\n`);

for (const directory of ["issues", "pulls", "discussions"]) {
  const directoryPath = path.join(root, directory);
  let files;
  try { files = await readdir(directoryPath); } catch { continue; }
  for (const filename of files.filter((name) => name.endsWith(".md"))) {
    const filePath = path.join(directoryPath, filename);
    const markdown = await readFile(filePath, "utf8");
    const rewritten = markdown.replace(attachmentPattern, (url) => {
      const replacement = recovered.get(assetKey(url.replace(/[.,;:]$/, "")));
      return replacement ? `../assets/${replacement.filename}` : url;
    });
    if (rewritten !== markdown) await writeFile(filePath, rewritten);
  }
}

const summaryPath = path.join(root, "manifest.json");
const summary = JSON.parse(await readFile(summaryPath, "utf8"));
summary.downloaded_attachments = assetManifest.filter((entry) => entry.filename).length;
summary.failed_attachments = assetManifest.filter((entry) => entry.error).length;
summary.recovered_expired_attachments = failed.filter((entry) => entry.filename).length;
await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

const readmePath = path.join(root, "README.md");
let readme = await readFile(readmePath, "utf8");
readme = readme.replace(/- Downloaded attachments: \d+/, `- Downloaded attachments: ${summary.downloaded_attachments}`);
readme = readme.replace(/- Failed attachment downloads: \d+/, `- Failed attachment downloads: ${summary.failed_attachments}`);
await writeFile(readmePath, readme);
await writeFile(path.join(root, "rescue-expired-attachments.mjs"), await readFile(new URL(import.meta.url)));

console.log(JSON.stringify({
  failed_before: failed.length,
  recovered: failed.filter((entry) => entry.filename).length,
  failed_after: summary.failed_attachments,
}, null, 2));
