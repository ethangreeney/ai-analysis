/**
 * Fetch model data and write src/data/models.json.
 *
 * Two sources:
 *   1. Artificial Analysis JSON API (free tier) → intelligence index, cost per
 *      Intelligence Index task, end-to-end response time, prices.
 *   2. AA's leaderboard page (HTML) → open weights and short display names.
 *      Optional: a broken scrape costs those extras, not the update.
 *
 * Run with: npm run fetch
 */
import { config } from "dotenv";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import fallbackMetrics from "./fallback-metrics.json";

config();

// The legacy /api/v2/data/llms/models was retired on 4 Nov 2026 (410 Gone).
const API_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
const SCRAPE_URL = "https://artificialanalysis.ai/leaderboards/models";
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_PATH = resolve(__dirname, "..");
const OUT_PATH = resolve(__dirname, "..", "src", "data", "models.json");
const SCREENSHOT_PATH = resolve(ROOT_PATH, "docs", "screenshot.png");
const SCREENSHOT_VIEWPORT = { width: 1600, height: 1000 };
const SCREENSHOT_DEVICE_SCALE = 2;
// Intelligence Index v5 (Oct 2026) launched with ~86 scored models, all
// released since March 2026; v4.3 had ~700. These floors catch a broken
// scrape, not a small index, so they sit well under what v5 started with.
const MIN_MODEL_ROWS = 50;
const MIN_TIMED_ROWS = 30;
// The last snapshot scored on Index v4.3, kept so models v5 never scored
// (everything before March 2026) can still appear on the timelines.
const V4_ARCHIVE_PATH = resolve(ROOT_PATH, "history", "2026-10-27.json");
// The free API allows 100 calls a day and pages at 200 models, so a full read
// costs 4 calls: a refresh every 15 minutes would need 384. Polls (POLL=1)
// read the unmetered leaderboard page first and only call the API when a
// score, price or model changed there, or the data is this old (response
// times drift without the leaderboard changing).
const MAX_POLL_AGE_MS = 6 * 3_600_000;
// Without the leaderboard to compare, poll at most this often.
const MAX_BLIND_POLL_AGE_MS = 2 * 3_600_000;

/** July 2026 per-query timings, for models AA no longer times. */
interface FallbackRow {
  slug: string;
  e2eLatencyTotal?: number;
  e2eReasoningTime?: number;
  pricePerMillion?: number;
}

interface FallbackMetricsSnapshot {
  sourceFetchedAt: string;
  models: {
    slug: string;
    displayName?: string;
    costPerTask?: number | null;
    e2eLatencyTotal?: number | null;
    reasoningTime?: number | null;
    pricePerMillion?: number | null;
    releaseDate?: string | null;
    addedAt?: string | null;
  }[];
}

interface ApiModel {
  id: string;
  name: string;
  slug: string;
  release_date?: string;
  model_creator?: { name?: string };
  evaluations?: {
    artificial_analysis_intelligence_index?: number | null;
    artificial_analysis_coding_index?: number | null;
  };
  artificial_analysis_intelligence_index_cost?: { cost_per_task?: { total_cost?: number | null } | null } | null;
  pricing?: { price_1m_input_tokens?: number | null; price_1m_output_tokens?: number | null };
  /** Retired 2026-12-10: returns nulls from then on. Kept as a fallback only. */
  performance?: {
    median_output_tokens_per_second?: number | null;
    median_time_to_first_token_seconds?: number | null;
    median_end_to_end_response_time_seconds?: number | null;
  } | null;
  /** AA's current speed measurements (means, not medians; no end-to-end time). */
  performance_v3?: {
    mean_output_tokens_per_second?: number | null;
    mean_time_to_first_token_seconds?: number | null;
    mean_time_to_first_answer_token_seconds?: number | null;
  } | null;
}

/**
 * Speed from AA's performance_v3, falling back to the retired fields.
 * v3 has no end-to-end wait, so rebuild it the way AA defined it: time to
 * the first answer token plus streaming a 500-token answer. That formula
 * reproduces AA's old end-to-end numbers to within 1%.
 */
function speedOf(api: ApiModel) {
  const v3 = api.performance_v3;
  const tps = firstPositive(v3?.mean_output_tokens_per_second);
  const answerAt = v3?.mean_time_to_first_answer_token_seconds;
  if (tps != null && answerAt != null && Number.isFinite(answerAt) && answerAt >= 0) {
    return {
      e2e: Number((answerAt + 500 / tps).toFixed(2)),
      tps,
      ttft: firstPositive(v3?.mean_time_to_first_token_seconds) ?? 0,
    };
  }
  const legacy = api.performance;
  return {
    e2e: firstPositive(legacy?.median_end_to_end_response_time_seconds),
    tps: firstPositive(legacy?.median_output_tokens_per_second) ?? 0,
    ttft: firstPositive(legacy?.median_time_to_first_token_seconds) ?? 0,
  };
}

interface ApiPage {
  intelligence_index_version?: number | string;
  pagination?: { page: number; total_pages: number; has_more: boolean };
  data?: ApiModel[];
}

async function fetchApiModels(apiKey: string): Promise<{ models: ApiModel[]; version: string | null }> {
  const models: ApiModel[] = [];
  let version: string | null = null;
  for (let page = 1; page <= 50; page++) {
    const res = await fetch(`${API_URL}?page=${page}`, { headers: { "x-api-key": apiKey } });
    if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as ApiPage;
    models.push(...(body.data ?? []));
    if (body.intelligence_index_version != null) version = String(body.intelligence_index_version);
    if (!body.pagination?.has_more) break;
  }
  return { models, version };
}

/**
 * The API's full name in the leaderboard's short style, for variants the
 * leaderboard no longer lists: "Claude Fable 5.1 (Max, Default Fallback)" →
 * "Claude Fable 5.1 (max)".
 */
function shortNameOf(name: string): string {
  return name.replace(
    /\s*\((max|xhigh|high|medium|low|minimal|non-reasoning|reasoning)(?:, default fallback)?\)$/i,
    (_, effort: string) => ` (${effort.toLowerCase()})`,
  );
}

/** AA's usual blend: three input tokens to every output token. */
function blendedPrice(api: ApiModel | undefined): number | undefined {
  const input = api?.pricing?.price_1m_input_tokens;
  const output = api?.pricing?.price_1m_output_tokens;
  return input != null && output != null ? (3 * input + output) / 4 : undefined;
}

export interface Model {
  slug: string;
  name: string;
  displayName: string;
  creator: string;
  intelligence: number;
  // AA Coding Index (LiveCodeBench, SciCode, Terminal-Bench Hard, τ²-bench).
  // From the JSON API only — null when no API entry pairs with the AA slug.
  codingIndex: number | null;
  // Weighted average cost, USD, per AA Intelligence Index task.
  costPerTask: number | null;
  // End-to-end latency for one query, summed across input/reasoning/answer phases (s).
  e2eLatency: number | null;
  reasoningTime: number | null;
  // Per-token price (blended, 3:1) — kept for reference.
  pricePerMillion: number;
  outputTokensPerSecond: number;
  ttft: number;
  releaseDate?: string;
  // Weights published for anyone to download and run; null when AA doesn't say.
  openWeights: boolean | null;
  // Set when the scores are converted from an older index rather than
  // measured on the current one: the version they came from.
  estimatedFrom?: string;
  addedAt?: string;
}

interface ScoreConversion {
  from: string;
  /** current ≈ scale × older^exponent, fitted on models scored on both. */
  scale: number;
  exponent: number;
  /** Typical miss of the fit, in current-index points. */
  rmse: number;
  /** Current task cost ÷ older task cost, the median over models priced on both. */
  costRatio: number;
  overlap: number;
}

/**
 * Bring the models only the old index scored onto the current scale, so the
 * timelines keep their history across AA's re-basing. The two indexes rank
 * models almost identically (r ≈ 0.95) but the new one is harder at the low
 * end, so a power curve fitted on the overlap maps old scores across; task
 * costs move by the median ratio. Wait is per query, not per task, so it
 * carries over as is.
 */
function convertArchive(current: Model[]): { rows: Model[]; conversion: ScoreConversion } | null {
  if (!existsSync(V4_ARCHIVE_PATH)) return null;
  const archive = JSON.parse(readFileSync(V4_ARCHIVE_PATH, "utf8")) as {
    intelligenceIndexVersion: string;
    models: Model[];
  };
  const old = new Map(archive.models.map((m) => [m.slug, m]));
  const pairs = current
    .map((m) => [old.get(m.slug), m] as const)
    .filter((p): p is readonly [Model, Model] => positiveFinite(p[0]?.intelligence) && positiveFinite(p[1].intelligence));
  if (pairs.length < 30) return null;

  const xs = pairs.map(([o]) => Math.log(o.intelligence));
  const ys = pairs.map(([, n]) => Math.log(n.intelligence));
  const mx = xs.reduce((s, x) => s + x, 0) / xs.length;
  const my = ys.reduce((s, y) => s + y, 0) / ys.length;
  const exponent =
    xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const scale = Math.exp(my - exponent * mx);
  const convert = (score: number) => scale * score ** exponent;
  const rmse = Math.sqrt(
    pairs.reduce((s, [o, n]) => s + (n.intelligence - convert(o.intelligence)) ** 2, 0) / pairs.length,
  );
  const ratios = pairs
    .filter(([o, n]) => positiveFinite(o.costPerTask ?? undefined) && positiveFinite(n.costPerTask ?? undefined))
    .map(([o, n]) => n.costPerTask! / o.costPerTask!)
    .sort((a, b) => a - b);
  const costRatio = ratios[Math.floor(ratios.length / 2)] ?? 1;

  const have = new Set(current.map((m) => m.slug));
  const rows = archive.models
    .filter((m) => !have.has(m.slug) && positiveFinite(m.intelligence))
    .map((m) => ({
      ...m,
      intelligence: Number(convert(m.intelligence).toFixed(2)),
      codingIndex: null,
      costPerTask: positiveFinite(m.costPerTask ?? undefined) ? Number((m.costPerTask! * costRatio).toFixed(4)) : null,
      estimatedFrom: archive.intelligenceIndexVersion,
    }));
  const round = (n: number, d: number) => Number(n.toFixed(d));
  return {
    rows,
    conversion: {
      from: archive.intelligenceIndexVersion,
      scale: round(scale, 5),
      exponent: round(exponent, 4),
      rmse: round(rmse, 2),
      costRatio: round(costRatio, 3),
      overlap: pairs.length,
    },
  };
}

function findAllRegex(text: string, re: RegExp): { index: number; match: RegExpExecArray }[] {
  const out: { index: number; match: RegExpExecArray }[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ index: m.index, match: m });
    if (m.index === re.lastIndex) re.lastIndex++; // avoid empty-match infinite loop
  }
  return out;
}

/**
 * The leaderboard page's own model records: open weights and AA's short
 * display name ("Gemini 4 Neon (medium)"), keyed by AA's model id, which the
 * API shares. The page embeds them as escaped JSON in a Next.js stream; each
 * record opens with its UUID and its release, and is read only up to the next
 * record so one model's fields can never leak into another's. The
 * fingerprint (scores, cost, name; not the ever-moving speeds) tells a poll
 * whether anything changed.
 */
function scrapeLeaderboard(html: string): Map<string, { displayName?: string; openWeights?: boolean; fingerprint: string }> {
  const starts = findAllRegex(html, /\{\\"id\\":\\"([0-9a-f-]{36})\\",\\"release\\":\{/g);
  const result = new Map<string, { displayName?: string; openWeights?: boolean; fingerprint: string }>();
  for (let i = 0; i < starts.length; i += 1) {
    const { index, match } = starts[i];
    const entry = html.slice(index, Math.min(starts[i + 1]?.index ?? html.length, index + 4000));
    const shortName = entry.match(/\\"shortName\\":\\"([^\\"]+)\\"/)?.[1];
    const openWeights = entry.match(/\\"isOpenWeights\\":(true|false)/)?.[1];
    if (result.has(match[1])) continue;
    const score = entry.match(/\\"intelligenceIndex\\":([0-9.eE+\-]+|null)/)?.[1];
    const cost = entry.match(/\\"intelligenceIndexCostPerTask\\":([0-9.eE+\-]+|null)/)?.[1];
    result.set(match[1], {
      fingerprint: [match[1], score, cost, openWeights, shortName].join("|"),
      displayName: shortName && decodeHtml(decodeJsonString(shortName)).replace(/\s+/g, " ").trim(),
      openWeights: openWeights == null ? undefined : openWeights === "true",
    });
  }
  return result;
}

/**
 * What the leaderboard says, minus the speeds it refreshes constantly: which
 * models are listed, their scores, task costs, open weights and names.
 */
function leaderboardDigest(site: Map<string, { fingerprint: string }>): string | null {
  if (!site.size) return null;
  const rows = [...site.values()].map((r) => r.fingerprint).sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 16);
}

/** The snapshot already on disk (the live one, in CI): its age and digest. */
function readPreviousSnapshot(): { fetchedAtMs: number; sourceDigest: string | null } | null {
  if (!existsSync(OUT_PATH)) return null;
  try {
    const prev = JSON.parse(readFileSync(OUT_PATH, "utf8")) as { fetchedAt?: string; sourceDigest?: string };
    const fetchedAtMs = Date.parse(prev.fetchedAt ?? "");
    return Number.isFinite(fetchedAtMs) ? { fetchedAtMs, sourceDigest: prev.sourceDigest ?? null } : null;
  } catch {
    return null;
  }
}

function loadFallbackMetrics(): Map<string, FallbackRow> {
  const snapshot = fallbackMetrics as FallbackMetricsSnapshot;
  // Not cost: the snapshot priced Index v4.3's tasks, and v5's task set costs
  // more to run, so mixing would make old figures look cheap. Latency is per
  // query, so it still holds.
  return new Map(
    snapshot.models.map((row) => [
      row.slug,
      {
        slug: row.slug,
        e2eLatencyTotal: row.e2eLatencyTotal ?? undefined,
        e2eReasoningTime: row.reasoningTime ?? undefined,
        pricePerMillion: row.pricePerMillion ?? undefined,
      },
    ]),
  );
}

/**
 * Open weights as last recorded, for models the leaderboard no longer lists
 * (it hides superseded variants): the previous snapshot, then the v4.3 one.
 */
function loadPriorOpenWeights(): Map<string, boolean> {
  const prior = new Map<string, boolean>();
  for (const path of [V4_ARCHIVE_PATH, OUT_PATH]) {
    if (!existsSync(path)) continue;
    try {
      const snapshot = JSON.parse(readFileSync(path, "utf8")) as { models?: Partial<Model>[] };
      for (const m of snapshot.models ?? []) {
        if (m.slug && typeof m.openWeights === "boolean") prior.set(m.slug, m.openWeights);
      }
    } catch {
      console.warn(`[warn] could not read open weights from ${path}`);
    }
  }
  return prior;
}

function decodeHtml(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function decodeJsonString(text: string): string {
  try {
    return JSON.parse(`"${text}"`);
  } catch {
    return text;
  }
}

function firstPositive(...values: (number | null | undefined)[]): number | null {
  return values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0) ?? null;
}

function positiveFinite(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function warnList(label: string, rows: string[], limit = 30): void {
  if (!rows.length) return;
  const sample = rows.slice(0, limit).join(", ");
  const suffix = rows.length > limit ? `, ... +${rows.length - limit} more` : "";
  console.warn(`[warn] ${label} (${rows.length}): ${sample}${suffix}`);
}

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: ROOT_PATH, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} ${args.join(" ")} exited with ${code}`));
    });
  });
}

async function ensurePlaywrightChromium(): Promise<void> {
  if (existsSync(chromium.executablePath())) return;
  console.log("installing Playwright Chromium for headless screenshots ...");
  await runCommand("npx", ["playwright", "install", "chromium"]);
}

function builtHtmlForScreenshot(): string {
  let html = readFileSync(resolve(ROOT_PATH, "dist", "index.html"), "utf8");

  html = html.replace(
    /<link[^>]+rel="stylesheet"[^>]+href="\.?\/?([^"]+)"[^>]*>/g,
    (tag, href: string) =>
      /^https?:/.test(href)
        ? tag
        : `<style>${readFileSync(resolve(ROOT_PATH, "dist", href), "utf8")}</style>`,
  );

  html = html.replace(
    /<script[^>]+type="module"[^>]+src="\.?\/?([^"]+)"[^>]*><\/script>/g,
    (tag, src: string) =>
      /^https?:/.test(src)
        ? tag
        : `<script type="module">${readFileSync(resolve(ROOT_PATH, "dist", src), "utf8")}</script>`,
  );

  return html;
}

async function captureScreenshot(outPath: string): Promise<void> {
  mkdirSync(dirname(outPath), { recursive: true });
  await ensurePlaywrightChromium();
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-background-networking",
      "--disable-extensions",
      "--disable-sync",
      "--hide-scrollbars",
      "--no-default-browser-check",
      "--no-first-run",
    ],
  });

  try {
    const page = await browser.newPage({
      viewport: SCREENSHOT_VIEWPORT,
      deviceScaleFactor: SCREENSHOT_DEVICE_SCALE,
    });
    await page.setContent(builtHtmlForScreenshot(), { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForSelector("svg", { timeout: 10_000 });
    await page.screenshot({
      path: outPath,
      fullPage: false,
    });
  } finally {
    await browser.close();
  }
}

function openScreenshot(outPath: string): Promise<void> {
  if (process.env.CI || process.platform !== "darwin") {
    console.log(`open ${outPath} to view the screenshot`);
    return Promise.resolve();
  }

  return new Promise((resolvePromise) => {
    const child = spawn("open", [outPath], { stdio: "ignore" });
    child.on("error", (error) => {
      console.warn("[warn] could not open screenshot:", error);
      resolvePromise();
    });
    child.on("exit", (code) => {
      if (code === 0) console.log("opened screenshot");
      else console.warn(`[warn] could not open screenshot, open exited with ${code}`);
      resolvePromise();
    });
  });
}

async function refreshScreenshot(): Promise<void> {
  console.log("building app for screenshot ...");
  await runCommand("npm", ["run", "build", "--", "--base=./"]);

  console.log(`capturing screenshot ${SCREENSHOT_PATH} ...`);
  await captureScreenshot(SCREENSHOT_PATH);
  console.log(`wrote ${SCREENSHOT_PATH}`);
  await openScreenshot(SCREENSHOT_PATH);
}

async function main() {
  const apiKey = process.env.AA_API_KEY;
  if (!apiKey) throw new Error("AA_API_KEY missing in .env");

  console.log(`scraping ${SCRAPE_URL} for open weights + display names ...`);
  let html = "";
  try {
    const scrapeRes = await fetch(SCRAPE_URL);
    if (!scrapeRes.ok) throw new Error(`HTTP ${scrapeRes.status}`);
    html = await scrapeRes.text();
  } catch (e) {
    console.warn(`[warn] scrape failed (${e}); continuing on the API alone`);
  }
  const site = scrapeLeaderboard(html);
  const sourceDigest = leaderboardDigest(site);
  console.log(`scraped ${site.size} leaderboard records (digest ${sourceDigest ?? "none"})`);

  const prev = readPreviousSnapshot();
  if (process.env.POLL && prev) {
    const age = Date.now() - prev.fetchedAtMs;
    const unchanged = sourceDigest != null && sourceDigest === prev.sourceDigest;
    if ((unchanged && age < MAX_POLL_AGE_MS) || (sourceDigest == null && age < MAX_BLIND_POLL_AGE_MS)) {
      const hours = (age / 3_600_000).toFixed(1);
      console.log(`leaderboard ${unchanged ? "unchanged" : "unreadable"} and data ${hours}h old; keeping it, no API calls`);
      return;
    }
  }

  console.log(`fetching API ${API_URL} ...`);
  const { models: apiModels, version: apiIndexVersion } = await fetchApiModels(apiKey);
  console.log(`got ${apiModels.length} models from API`);
  const fallback = loadFallbackMetrics();
  const priorOpen = loadPriorOpenWeights();

  const scored = apiModels.filter((api) =>
    positiveFinite(api.evaluations?.artificial_analysis_intelligence_index ?? undefined),
  );
  const out: Model[] = [];
  const notOnSite: string[] = [];
  const missingCost: string[] = [];
  const unclassified: string[] = [];
  for (const api of scored) {
    const { slug } = api;
    const listed = site.get(api.id);
    if (!listed) notOnSite.push(slug);
    const old = fallback.get(slug);
    const speed = speedOf(api);
    const costPerTask = firstPositive(api.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost);
    const openWeights = listed?.openWeights ?? priorOpen.get(slug) ?? null;
    if (costPerTask == null) missingCost.push(slug);
    if (openWeights == null) unclassified.push(slug);

    out.push({
      slug,
      name: api.name,
      displayName: listed?.displayName ?? shortNameOf(api.name),
      creator: api.model_creator?.name ?? "Unknown",
      intelligence: api.evaluations!.artificial_analysis_intelligence_index!,
      codingIndex: api.evaluations?.artificial_analysis_coding_index ?? null,
      costPerTask,
      e2eLatency: firstPositive(speed.e2e, old?.e2eLatencyTotal),
      reasoningTime: old?.e2eReasoningTime ?? null,
      pricePerMillion: blendedPrice(api) ?? old?.pricePerMillion ?? 0,
      outputTokensPerSecond: speed.tps,
      ttft: speed.ttft,
      releaseDate: api.release_date,
      openWeights,
    });
  }
  out.sort((a, b) => b.intelligence - a.intelligence || a.slug.localeCompare(b.slug));

  const missingCoding = out.filter((m) => !positiveFinite(m.codingIndex ?? undefined)).map((m) => m.slug);
  const missingLatency = out.filter((m) => !positiveFinite(m.e2eLatency ?? undefined)).map((m) => m.slug);
  if (out.length < MIN_MODEL_ROWS) {
    throw new Error(`refusing to write partial snapshot: only ${out.length} model rows`);
  }
  if (out.length - missingLatency.length < MIN_TIMED_ROWS) {
    throw new Error(`refusing to write partial snapshot: only ${out.length - missingLatency.length} timed rows`);
  }
  warnList("rows without coding index", missingCoding);
  warnList("rows without end-to-end response time", missingLatency);
  warnList("rows the leaderboard page doesn't list", notOnSite);
  warnList("rows without cost per task", missingCost);
  warnList("rows without open-weights status", unclassified);
  console.log(`built ${out.length} model rows`);

  // Only once the measured rows have passed the floors above.
  const archived = convertArchive(out);
  if (archived) {
    const c = archived.conversion;
    console.log(
      `converted ${archived.rows.length} v${c.from} rows (score ≈ ${c.scale} × old^${c.exponent}, ±${c.rmse}; cost ×${c.costRatio}; fitted on ${c.overlap})`,
    );
    out.push(...archived.rows);
  } else {
    console.warn("[warn] no older-index history converted");
  }

  const fetchedAt = new Date().toISOString();
  // AA re-bases the Intelligence Index now and then (v4.1 → v4.2 moved every
  // model by 6–12 points). Record which version a snapshot was scored on so
  // the site can say so and day-to-day history can be read across a change.
  const siteVersion = html.match(/Intelligence Index v(\d+(?:\.\d+)?)/)?.[1] ?? null;
  const intelligenceIndexVersion =
    siteVersion ?? (apiIndexVersion && !apiIndexVersion.includes(".") ? `${apiIndexVersion}.0` : apiIndexVersion);
  console.log(`intelligence index version: ${intelligenceIndexVersion ?? "unknown"}`);

  // First-seen tracking: keep each model's original addedAt, stamp newly seen
  // slugs with this run's timestamp. Drives the "newest model" highlight in the
  // UI — a model is flagged new from the refresh that first introduces it.
  //
  // Prior dates come from two sources: a small committed bootstrap map
  // (first-seen.json) so the highlight works on the very first deploy, and the
  // existing models.json (gitignored, hydrated from the live site in CI) which
  // carries the accumulated history and takes precedence over the bootstrap.
  let prior: Record<string, string> = {};
  const SEED_PATH = resolve(__dirname, "first-seen.json");
  if (existsSync(SEED_PATH)) {
    try {
      Object.assign(prior, JSON.parse(readFileSync(SEED_PATH, "utf8")) as Record<string, string>);
    } catch {
      console.warn("[warn] could not read first-seen.json bootstrap map");
    }
  }
  if (existsSync(OUT_PATH)) {
    try {
      const old = JSON.parse(readFileSync(OUT_PATH, "utf8")) as {
        models?: { slug: string; addedAt?: string }[];
      };
      for (const m of old.models ?? []) if (m.addedAt) prior[m.slug] = m.addedAt;
    } catch {
      console.warn("[warn] could not read prior models.json for addedAt tracking");
    }
  }
  const stamped = out.map((m) => ({ ...m, addedAt: prior[m.slug] ?? m.addedAt ?? m.releaseDate ?? fetchedAt }));
  const fresh = stamped.filter((m) => m.addedAt === fetchedAt).map((m) => m.slug);
  if (fresh.length) console.log(`newly added this run: ${fresh.join(", ")}`);

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        fetchedAt,
        intelligenceIndexVersion,
        sourceDigest,
        scoreConversion: archived?.conversion ?? null,
        models: stamped,
      },
      null,
      2,
    ),
  );
  console.log(`wrote ${OUT_PATH}`);

  if (process.env.SKIP_SCREENSHOT) {
    console.log("SKIP_SCREENSHOT set — skipping screenshot refresh");
    return;
  }
  await refreshScreenshot();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
