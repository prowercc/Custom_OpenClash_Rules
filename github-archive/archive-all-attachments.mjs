import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const token = process.env.GITHUB_TOKEN;
const root = path.join(process.cwd(), "github-archive");
const assetsDirectory = path.join(root, "assets");
if (!token) throw new Error("GITHUB_TOKEN is required");

const assetUrlPattern = /https:\/\/(?:user-images\.githubusercontent\.com|private-user-images\.githubusercontent\.com|github\.com\/(?:user-attachments\/assets|[^/\s]+\/[^/\s]+\/assets))\/[^\s)<>\"]+/g;
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function cleanUrl(url) {
  return url.replaceAll("&amp;", "&").replace(/[.,;:]$/, "");
}

function assetKey(url) {
  const cleaned = cleanUrl(url);
  const uuid = cleaned.match(uuidPattern)?.[0];
  if (uuid) return uuid.toLowerCase();
  const parsed = new URL(cleaned);
  return `${parsed.hostname.replace(/^private-/, "")}${parsed.pathname}`;
}

function candidateRank(url) {
  if (/github\.com\/[^/]+\/[^/]+\/assets\//.test(url)) return 0;
  if (/github\.com\/user-attachments\/assets\//.test(url)) return 1;
  if (/private-user-images\.githubusercontent\.com/.test(url)) {
    try {
      const jwt = new URL(cleanUrl(url)).searchParams.get("jwt");
      const payload = jwt ? JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) : {};
      return payload.exp * 1000 > Date.now() + 60_000 ? 2 : 4;
    } catch { return 4; }
  }
  return 3;
}

const manifestPath = path.join(root, "assets-manifest.json");
const assetManifest = JSON.parse(await readFile(manifestPath, "utf8"));
const candidatesByKey = new Map();
for (const directory of ["issues", "pulls", "discussions"]) {
  const directoryPath = path.join(root, directory);
  let filenames;
  try { filenames = await readdir(directoryPath); } catch { continue; }
  for (const filename of filenames.filter((name) => name.endsWith(".json"))) {
    const text = await readFile(path.join(directoryPath, filename), "utf8");
    for (const rawUrl of text.match(assetUrlPattern) || []) {
      const url = cleanUrl(rawUrl);
      const key = assetKey(url);
      if (!candidatesByKey.has(key)) candidatesByKey.set(key, new Set());
      candidatesByKey.get(key).add(url);
    }
  }
}

const successByKey = new Map();
for (const entry of assetManifest.filter((item) => item.filename)) successByKey.set(assetKey(entry.url), entry);

async function download(url) {
  const parsed = new URL(url);
  const headers = { "User-Agent": "independent-repository-backup" };
  if (parsed.hostname === "github.com") headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  const contentType = response.headers.get("content-type") || "application/octet-stream";
  if (contentType.startsWith("text/html")) throw new Error("received HTML instead of an attachment");
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const extensionByType = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
    "video/mp4": ".mp4", "application/pdf": ".pdf", "text/plain": ".txt",
  }[contentType.split(";")[0]] || "";
  const pathnameExtension = path.extname(path.basename(new URL(response.url).pathname)).slice(0, 12);
  const filename = `${digest.slice(0, 16)}${pathnameExtension || extensionByType || ".bin"}`;
  await writeFile(path.join(assetsDirectory, filename), bytes);
  return { url, filename, sha256: digest, size: bytes.length, content_type: contentType };
}

let newlyDownloaded = 0;
for (const [key, candidateSet] of candidatesByKey) {
  if (successByKey.has(key)) continue;
  const candidates = [...candidateSet].sort((left, right) => candidateRank(left) - candidateRank(right));
  for (const url of candidates) {
    try {
      const entry = await download(url);
      assetManifest.push(entry);
      successByKey.set(key, entry);
      newlyDownloaded += 1;
      process.stdout.write(`\rDownloaded missing attachment ${newlyDownloaded}`);
      break;
    } catch {
      // Try the next representation of the same attachment.
    }
  }
}
if (newlyDownloaded) process.stdout.write("\n");

for (const entry of assetManifest.filter((item) => item.error)) {
  const success = successByKey.get(assetKey(entry.url));
  if (!success) continue;
  Object.assign(entry, {
    filename: success.filename,
    sha256: success.sha256,
    size: success.size,
    content_type: success.content_type,
    recovered_from_url: success.url,
  });
  delete entry.error;
}
await writeFile(manifestPath, `${JSON.stringify(assetManifest, null, 2)}\n`);

for (const directory of ["issues", "pulls", "discussions"]) {
  const directoryPath = path.join(root, directory);
  let filenames;
  try { filenames = await readdir(directoryPath); } catch { continue; }
  for (const filename of filenames.filter((name) => name.endsWith(".md"))) {
    const filePath = path.join(directoryPath, filename);
    const markdown = await readFile(filePath, "utf8");
    const rewritten = markdown.replace(assetUrlPattern, (rawUrl) => {
      const success = successByKey.get(assetKey(rawUrl));
      return success ? `../assets/${success.filename}` : rawUrl;
    });
    if (rewritten !== markdown) await writeFile(filePath, rewritten);
  }
}

const unresolvedKeys = new Set(assetManifest.filter((entry) => entry.error && !successByKey.has(assetKey(entry.url))).map((entry) => assetKey(entry.url)));
const summaryPath = path.join(root, "manifest.json");
const summary = JSON.parse(await readFile(summaryPath, "utf8"));
summary.downloaded_attachments = successByKey.size;
summary.failed_attachments = unresolvedKeys.size;
summary.recovered_expired_attachments = assetManifest.filter((entry) => entry.recovered_from_url).length;
await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

const readmePath = path.join(root, "README.md");
let readme = await readFile(readmePath, "utf8");
readme = readme.replace(/- Downloaded attachments: \d+/, `- Downloaded attachments: ${summary.downloaded_attachments}`);
readme = readme.replace(/- Failed attachment downloads: \d+/, `- Failed attachment downloads: ${summary.failed_attachments}`);
await writeFile(readmePath, readme);
await writeFile(path.join(root, "archive-all-attachments.mjs"), await readFile(new URL(import.meta.url)));

console.log(JSON.stringify({
  discovered_attachment_keys: candidatesByKey.size,
  downloaded_attachment_keys: successByKey.size,
  newly_downloaded: newlyDownloaded,
  unresolved_attachment_keys: unresolvedKeys.size,
}, null, 2));
