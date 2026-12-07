import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { int, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { formatTime } from "../core/time.ts";
import type { ColdMemoryStore } from "./cold.ts";

export interface RecallToolOptions {
  /** Checked on each call; defaults to enabled. */
  isEnabled?: () => boolean;
  /** Default result limit when caller omits `limit`. */
  defaultLimit?: () => number;
}

/**
 * Parse a timestamp input from the model: Unix ms number, numeric string, YYYY-MM-DD local date, or ISO datetime.
 * For date-only strings, `bound === "start"` maps to 00:00:00.000 and `bound === "end"` maps to 23:59:59.999 local time.
 */
export function parseTimestampInput(raw: string | number, bound: "start" | "end"): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{10,}$/.test(trimmed)) {
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : undefined;
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const dt =
      bound === "start"
        ? new Date(year, month - 1, day, 0, 0, 0, 0)
        : new Date(year, month - 1, day, 23, 59, 59, 999);
    return Number.isFinite(dt.getTime()) ? dt.getTime() : undefined;
  }
  const parsed = Date.parse(trimmed.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T"));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Native read-only `recall` tool registered into `coding-tools` for both the main agent and child agents. */
export function createRecallTool(store: ColdMemoryStore, options: RecallToolOptions = {}): ToolRegistration {
  return defineTool({
    name: "recall",
    description:
      "Search older message history (read-only) by keyword or phrase. Uses FTS5 trigram full-text search with time-decay ranking " +
      "(and automatic fallback for 1-2 character queries). Optional filters: since/until (YYYY-MM-DD, ISO timestamp, or Unix ms), " +
      "place (place address or name), person (person address or name), and limit (1-50, default 10).",
    parameters: obj(
      {
        query: str(),
        since: opt(union([str(), num()])),
        until: opt(union([str(), num()])),
        place: opt(str()),
        person: opt(str()),
        limit: opt(int()),
      },
      { open: true },
    ),
    replay: "safe",
    execute: async (args) => {
      if (options.isEnabled && !options.isEnabled()) {
        return { output: [{ type: "text", text: "Cold history recall is disabled (settings.memoryCold.enabled = false)." }] };
      }
      const query = args.query.trim();
      if (!query) {
        return { output: [{ type: "text", text: "query must not be empty." }], isError: true };
      }
      let since: number | undefined;
      if (args.since !== undefined) {
        since = parseTimestampInput(args.since, "start");
        if (since === undefined) {
          return { output: [{ type: "text", text: `Invalid since timestamp ${JSON.stringify(args.since)}; use YYYY-MM-DD, ISO datetime, or Unix ms.` }], isError: true };
        }
      }
      let until: number | undefined;
      if (args.until !== undefined) {
        until = parseTimestampInput(args.until, "end");
        if (until === undefined) {
          return { output: [{ type: "text", text: `Invalid until timestamp ${JSON.stringify(args.until)}; use YYYY-MM-DD, ISO datetime, or Unix ms.` }], isError: true };
        }
      }

      const hits = await store.search({
        query,
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(args.place !== undefined ? { place: args.place } : {}),
        ...(args.person !== undefined ? { person: args.person } : {}),
        limit: args.limit ?? options.defaultLimit?.() ?? 10,
      });

      if (hits.length === 0) {
        return { output: [{ type: "text", text: `No matching messages found for ${JSON.stringify(query)}.` }] };
      }

      const lines = hits.map((hit, index) => {
        const who = hit.fromMe ? "you" : hit.personName ? `${hit.personName} (${hit.person ?? "?"})` : (hit.person ?? "?");
        const where = hit.placeName ? `${hit.placeName} (${hit.place ?? "?"})` : (hit.place ?? "?");
        const thread = hit.thread && hit.thread !== hit.address ? `, thread ${hit.thread}` : "";
        const body = hit.text.replace(/\r?\n/g, "\n  ");
        return `[${index + 1}] ${formatTime(hit.at)} | ${where}${thread} | ${who} | ${hit.address}\n  ${body}`;
      });
      return { output: [{ type: "text", text: `Found ${hits.length} message${hits.length === 1 ? "" : "s"}:\n\n${lines.join("\n\n")}` }] };
    },
  });
}
