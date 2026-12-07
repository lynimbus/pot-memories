import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Hot memory layer: two pinned markdown files loaded silently at the start of each page / child conversation:
// - profile.md in POTS_HOME/memory/ (shared across all bots): stable user facts, capped at 2800 chars / 80 lines.
// - rolling-7d.md in <bot>/memory/ (per bot): ## YYYY-MM-DD sections, newest first, 7-day window, 3800 chars / 100 lines.

export const PROFILE_FILE = "profile.md";
export const ROLLING_FILE = "rolling-7d.md";
export const HOT_MEMORY_FILES = new Set([PROFILE_FILE, ROLLING_FILE]);

export const PROFILE_MAX_CHARS = 2800;
export const PROFILE_MAX_LINES = 80;
export const ROLLING_DAYS = 7;
export const ROLLING_MAX_CHARS = 3800;
export const ROLLING_MAX_LINES = 100;

const DAY_MS = 86_400_000;
const DATE_HEADING = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/;

export interface HotMemory {
  profile: string;
  rolling: string;
}

export interface HotMemoryOptions {
  enabled?: boolean;
  profileMaxChars?: number;
  profileMaxLines?: number;
  rollingDays?: number;
  rollingMaxChars?: number;
  rollingMaxLines?: number;
}

export function profilePath(sharedDir: string): string {
  return join(sharedDir, PROFILE_FILE);
}

export function rollingPath(ownDir: string): string {
  return join(ownDir, ROLLING_FILE);
}

/** Trim text to at most `maxChars` characters and `maxLines` lines without leaving broken lines or surrogate pairs. */
export function enforceBudget(text: string, maxChars: number, maxLines: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized || maxChars <= 0 || maxLines <= 0) return "";
  const lines = normalized.split("\n");
  let kept = lines.length > maxLines ? lines.slice(0, maxLines).join("\n") : normalized;
  if (kept.length > maxChars) {
    const cut = kept.lastIndexOf("\n", maxChars);
    if (cut > 0) {
      kept = kept.slice(0, cut);
    } else {
      kept = kept.slice(0, maxChars);
      const last = kept.charCodeAt(kept.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
    }
  }
  return kept.trimEnd();
}

/** Parse `## YYYY-MM-DD` sections from rolling-7d.md into a map from date to trimmed bullet lines. */
export function parseRollingSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string | undefined;
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    const heading = DATE_HEADING.exec(line);
    if (heading) {
      current = heading[1]!;
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (!current || !line) continue;
    const item = line.startsWith("- ") || line.startsWith("* ") ? `- ${line.slice(2).trim()}` : `- ${line}`;
    if (item === "-") continue;
    const list = sections.get(current)!;
    if (!list.includes(item)) list.push(item);
  }
  return sections;
}

function formatDay(now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

function cutoffDay(days: number, now: Date): string {
  const windowDays = Math.max(1, Math.floor(days));
  return formatDay(new Date(now.getTime() - (windowDays - 1) * DAY_MS));
}

function formatRollingSections(sections: ReadonlyMap<string, readonly string[]>, days: number, maxChars: number, maxLines: number, now: Date): string {
  const minDay = cutoffDay(days, now);
  const dates = [...sections.keys()]
    .filter((day) => day >= minDay && (sections.get(day)?.length ?? 0) > 0)
    .sort((a, b) => b.localeCompare(a));
  if (dates.length === 0) return "";

  const blocks = dates.map((day) => `## ${day}\n${sections.get(day)!.join("\n")}`);
  while (blocks.length > 1) {
    const joined = blocks.join("\n\n");
    if (joined.length <= maxChars && joined.split("\n").length <= maxLines) return joined;
    blocks.pop();
  }
  return enforceBudget(blocks[0]!, maxChars, maxLines);
}

/**
 * Normalize rolling-7d.md: keep only the recent `rollingDays` window, sort dates descending, and enforce char/line budgets.
 * If the file contains freeform text without `## YYYY-MM-DD` headings, falls back to budget enforcement.
 */
export function pruneRolling(
  text: string,
  options: { rollingDays?: number; maxChars?: number; maxLines?: number; now?: Date } = {},
): string {
  const days = options.rollingDays ?? ROLLING_DAYS;
  const maxChars = options.maxChars ?? ROLLING_MAX_CHARS;
  const maxLines = options.maxLines ?? ROLLING_MAX_LINES;
  const now = options.now ?? new Date();
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const sections = parseRollingSections(normalized);
  if (sections.size === 0) {
    // Only date headings with no bullets, or freeform text without date headings.
    return /^##\s+\d{4}-\d{2}-\d{2}\s*$/m.test(normalized) ? "" : enforceBudget(normalized, maxChars, maxLines);
  }
  return formatRollingSections(sections, days, maxChars, maxLines, now);
}

/** Merge new `YYYY-MM-DD -> items[]` entries into an existing rolling-7d.md, deduplicating, sorting, and pruning. */
export function mergeRolling(
  existingText: string,
  updates: Readonly<Record<string, readonly string[]>>,
  options: { rollingDays?: number; maxChars?: number; maxLines?: number; now?: Date } = {},
): string {
  const days = options.rollingDays ?? ROLLING_DAYS;
  const maxChars = options.maxChars ?? ROLLING_MAX_CHARS;
  const maxLines = options.maxLines ?? ROLLING_MAX_LINES;
  const now = options.now ?? new Date();
  const sections = parseRollingSections(existingText);
  for (const [day, items] of Object.entries(updates)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const list = sections.get(day) ?? [];
    for (const raw of items) {
      const cleaned = raw.replace(/\r?\n/g, " ").trim();
      if (!cleaned) continue;
      const item = cleaned.startsWith("- ") || cleaned.startsWith("* ") ? `- ${cleaned.slice(2).trim()}` : `- ${cleaned}`;
      if (item !== "-" && !list.includes(item)) list.push(item);
    }
    if (list.length > 0) sections.set(day, list);
  }
  return formatRollingSections(sections, days, maxChars, maxLines, now);
}

/** Load both hot memory files from disk with budgets applied; never creates or modifies files on disk. */
export async function loadHotMemory(
  folders: { own: string; shared: string },
  options: HotMemoryOptions = {},
  now = new Date(),
): Promise<HotMemory> {
  if (options.enabled === false) return { profile: "", rolling: "" };
  const [rawProfile, rawRolling] = await Promise.all([
    readFile(profilePath(folders.shared), "utf8").catch(() => ""),
    readFile(rollingPath(folders.own), "utf8").catch(() => ""),
  ]);
  const profile = enforceBudget(rawProfile, options.profileMaxChars ?? PROFILE_MAX_CHARS, options.profileMaxLines ?? PROFILE_MAX_LINES);
  const rolling = pruneRolling(rawRolling, {
    rollingDays: options.rollingDays ?? ROLLING_DAYS,
    maxChars: options.rollingMaxChars ?? ROLLING_MAX_CHARS,
    maxLines: options.rollingMaxLines ?? ROLLING_MAX_LINES,
    now,
  });
  return { profile, rolling };
}

/**
 * Format non-empty hot memory layers to append at the end of `remembered`.
 * Returns "" when both are empty so prompts without hot memory stay byte-for-byte unchanged.
 */
export function renderHotBlocks(hot: HotMemory, folders: { own: string; shared: string }, forChild = false): string {
  const scope = forChild ? "child started" : "page began";
  const blocks: string[] = [];
  if (hot.profile) {
    blocks.push(`Contents of ${profilePath(folders.shared)} (shared user profile, as it was when this ${scope}):\n\n${hot.profile}`);
  }
  if (hot.rolling) {
    blocks.push(`Contents of ${rollingPath(folders.own)} (last 7 days distilled memory, as it was when this ${scope}):\n\n${hot.rolling}`);
  }
  return blocks.join("\n\n");
}

/** Write a file atomically via a temporary sibling file and rename. */
export async function atomicWriteFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temp, content, { encoding: "utf8", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
