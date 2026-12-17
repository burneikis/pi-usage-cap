/**
 * pi-usage-cap: stop a pi session once it has used a set amount, and
 * optionally hold requests while a plan window is nearly full.
 *
 *   /cap $5            stop after this session has cost $5 (API-equivalent)
 *   /cap +20%          stop after the 5h plan window has grown 20 points since now
 *   /cap +5%7d         same for the weekly window
 *   /cap 95%5h         ceiling: at 95% of the 5h window, hold until it resets
 *   /cap 95%5h stop    same, but stop instead of holding
 *   /cap $5 +20% 95%5h combine; the first one reached applies
 *   /cap off | /cap    clear | show
 *
 * Budgets ($, +%) stop the run at the next turn boundary, after running tools
 * finish. The next prompt raises the cap by its original amount ($5 -> $10)
 * and continues. Ceilings hold the next request until the window resets
 * (onCeiling: "hold", default) or stop; after a stop, the next prompt lifts
 * that ceiling until the window resets.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---- plan usage from response headers --------------------------------------

interface WindowReading {
  percent: number;
  resetsAt: number; // epoch ms
}
interface Snapshot {
  at: number;
  windows: Record<string, WindowReading>;
}

const HEADER = /^anthropic-ratelimit-unified-(.+)-utilization$/;

function parseHeaders(headers: Record<string, unknown> | undefined): Snapshot | null {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(headers ?? {})) if (typeof v === "string") lower.set(k.toLowerCase(), v);
  const windows: Record<string, WindowReading> = {};
  for (const [key, value] of lower) {
    const id = key.match(HEADER)?.[1];
    if (!id) continue;
    const reset = Number(lower.get(`anthropic-ratelimit-unified-${id}-reset`));
    if (Number.isFinite(Number(value)) && Number.isFinite(reset)) {
      windows[id] = { percent: Number(value) * 100, resetsAt: reset * 1000 };
    }
  }
  return Object.keys(windows).length ? { at: Date.now(), windows } : null;
}

// Written by pi-status from any pi instance; used before this session's first response.
function readSharedSnapshot(): Snapshot | null {
  try {
    const snap = JSON.parse(readFileSync(join(getAgentDir(), "usage-snapshot.json"), "utf8")) as Snapshot;
    return Date.now() - snap.at < 15 * 60_000 ? snap : null;
  } catch {
    return null;
  }
}

/** Current reading of a window; a window past its reset counts as 0%. */
function current(snap: Snapshot | null, id: string): WindowReading | null {
  const w = snap?.windows[id];
  if (!w) return null;
  return w.resetsAt > Date.now() ? w : { percent: 0, resetsAt: 0 };
}

// ---- caps --------------------------------------------------------------------

type Mode = "hold" | "stop";

type Cap =
  | { kind: "cost"; dollars: number; step?: number }
  | { kind: "growth"; window: string; points: number; step?: number }
  | { kind: "ceiling"; window: string; percent: number; mode?: Mode; liftedUntil?: number };

/** Progress of a +% cap across window resets. */
interface Growth {
  window: string;
  start: number | null; // percent when the cap started, null until first reading
  resetsAt: number;
  last: number;
  carried: number; // growth accumulated in earlier windows
}

interface State {
  caps: Cap[];
  growth: Growth[];
}

function parseCaps(spec: string): Cap[] | string {
  const caps: Cap[] = [];
  let mode: Mode | undefined;
  for (const token of spec.trim().split(/\s+/).filter(Boolean)) {
    let m: RegExpMatchArray | null;
    if (token === "stop" || token === "hold") mode = token;
    else if ((m = token.match(/^\$(\d+(?:\.\d+)?)$/)))
      caps.push({ kind: "cost", dollars: Number(m[1]), step: Number(m[1]) });
    else if ((m = token.match(/^\+(\d+(?:\.\d+)?)%(5h|7d)?$/)))
      caps.push({ kind: "growth", points: Number(m[1]), window: m[2] ?? "5h", step: Number(m[1]) });
    else if ((m = token.match(/^(\d+(?:\.\d+)?)%(5h|7d)$/)))
      caps.push({ kind: "ceiling", percent: Number(m[1]), window: m[2] });
    else return `Unknown cap "${token}". Use $5, +20%, +5%7d, 95%5h or 95%5h stop.`;
  }
  if (mode) {
    const ceilings = caps.filter((c) => c.kind === "ceiling");
    if (!ceilings.length) return `"${mode}" applies to ceilings, e.g. /cap 95%5h ${mode}.`;
    for (const c of ceilings) c.mode = mode;
  }
  return caps;
}

function formatCap(cap: Cap): string {
  if (cap.kind === "cost") return `$${cap.dollars}`;
  if (cap.kind === "growth") return `+${cap.points}%${cap.window}`;
  return `${cap.percent}%${cap.window}${cap.mode ? ` ${cap.mode}` : ""}`;
}

/** Amount a budget cap is raised by when the user continues past it. */
function stepOf(cap: Cap & { kind: "cost" | "growth" }): number {
  return cap.step ?? (cap.kind === "cost" ? cap.dollars : cap.points);
}

function formatStep(cap: Cap & { kind: "cost" | "growth" }): string {
  return cap.kind === "cost" ? `$${stepOf(cap)}` : `${stepOf(cap)} points`;
}

interface Config {
  default: string;
  onCeiling: Mode;
  warnAt: number;
}

function loadConfig(): { config: Config; warning?: string } {
  const config: Config = { default: "", onCeiling: "hold", warnAt: 0.8 };
  try {
    const raw = JSON.parse(readFileSync(join(getAgentDir(), "usage-cap.json"), "utf8"));
    if (typeof raw.default === "string") config.default = raw.default;
    if (raw.onCeiling === "stop" || raw.onCeiling === "hold") config.onCeiling = raw.onCeiling;
    if (typeof raw.warnAt === "number") config.warnAt = raw.warnAt;
  } catch (err: any) {
    if (err?.code !== "ENOENT") return { config, warning: `usage-cap.json: ${err.message}` };
  }
  return { config };
}

function sessionCost(ctx: ExtensionContext): number {
  let total = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      total += (entry.message as any).usage?.cost?.total ?? 0;
    }
  }
  return total;
}

function clock(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return at - Date.now() > 86_400_000 ? `${d.toLocaleDateString([], { weekday: "short" })} ${time}` : time;
}

/** Sleep until `until`, re-reading the clock each minute (timers stall during suspend). */
async function sleepUntil(until: number, signal?: AbortSignal): Promise<boolean> {
  while (Date.now() < until) {
    if (signal?.aborted) return false;
    const ms = Math.min(until - Date.now(), 60_000);
    const done = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (!done) return false;
  }
  return true;
}

// ---- extension -------------------------------------------------------------------

const ENTRY = "usage-cap";
const STATUS = "usage-cap";

export default function (pi: ExtensionAPI) {
  let config: Config = loadConfig().config;
  let state: State = { caps: [], growth: [] };
  let snapshot: Snapshot | null = null;
  let warned = new Set<string>();
  let blocked: string | null = null; // reason the last run was stopped
  let stoppedOn: (Cap & { kind: "ceiling" }) | null = null; // ceiling that stopped the last run

  const growthFor = (window: string) => state.growth.find((g) => g.window === window);

  function initGrowth(): void {
    state.growth = [...new Set(state.caps.filter((c) => c.kind === "growth").map((c) => c.window))].map((window) => {
      const w = current(snapshot, window);
      return { window, start: w?.percent ?? null, resetsAt: w?.resetsAt ?? 0, last: w?.percent ?? 0, carried: 0 };
    });
  }

  /** Fold a new reading into the +% trackers. */
  function observe(snap: Snapshot): void {
    snapshot = snap;
    for (const g of state.growth) {
      const w = current(snap, g.window);
      if (!w) continue;
      if (g.start === null) Object.assign(g, { start: w.percent, resetsAt: w.resetsAt, last: w.percent });
      else if (w.resetsAt !== g.resetsAt) {
        // The window rolled over: bank the growth seen in the old one.
        g.carried += Math.max(0, g.last - g.start);
        Object.assign(g, { start: 0, resetsAt: w.resetsAt, last: w.percent });
      } else g.last = w.percent;
    }
  }

  function grown(g: Growth): number {
    return g.start === null ? 0 : g.carried + Math.max(0, g.last - g.start);
  }

  /** [used, limit] for a budget cap. */
  function progress(cap: Cap, ctx: ExtensionContext): [number, number] {
    if (cap.kind === "cost") return [sessionCost(ctx), cap.dollars];
    if (cap.kind === "growth") return [grown(growthFor(cap.window)!), cap.points];
    return [current(snapshot, cap.window)?.percent ?? 0, cap.percent];
  }

  function describe(cap: Cap, ctx: ExtensionContext): string {
    const [used, limit] = progress(cap, ctx);
    if (cap.kind === "cost") return `$${used.toFixed(limit < 1 ? 4 : 2)}/$${limit}`;
    if (cap.kind === "growth") {
      const pending = growthFor(cap.window)?.start === null ? "?" : "";
      return `+${Math.floor(used)}${pending}/${limit}%${cap.window}`;
    }
    return `${cap.window}:${Math.floor(used)}/${limit}%`;
  }

  function render(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const text = state.caps.length ? `cap ${state.caps.map((c) => describe(c, ctx)).join(" ")}` : undefined;
    ctx.ui.setStatus(STATUS, text && ctx.ui.theme.fg(blocked ? "error" : "dim", text));
  }

  /** Budget caps that have been reached. */
  function reachedBudgets(ctx: ExtensionContext): (Cap & { kind: "cost" | "growth" })[] {
    return state.caps.filter((c): c is Cap & { kind: "cost" | "growth" } => {
      if (c.kind === "ceiling") return false;
      const [used, limit] = progress(c, ctx);
      return used >= limit;
    });
  }

  /** First budget cap that has been reached, as a message. */
  function exceededBudget(ctx: ExtensionContext): string | null {
    for (const cap of state.caps) {
      if (cap.kind === "ceiling") continue;
      const [used, limit] = progress(cap, ctx);
      if (used >= limit) return `${formatCap(cap)} reached (${describe(cap, ctx)})`;
      if (used >= limit * config.warnAt && !warned.has(formatCap(cap))) {
        warned.add(formatCap(cap));
        ctx.ui.notify(`Usage cap ${formatCap(cap)} at ${Math.floor((used / limit) * 100)}% (${describe(cap, ctx)})`, "warning");
      }
    }
    return null;
  }

  function hitCeiling(): { cap: Cap & { kind: "ceiling" }; until: number } | null {
    for (const cap of state.caps) {
      if (cap.kind !== "ceiling") continue;
      const w = current(snapshot, cap.window);
      if (!w || w.percent < cap.percent || w.resetsAt <= Date.now()) continue;
      if (cap.liftedUntil && Date.now() < cap.liftedUntil) continue;
      return { cap, until: w.resetsAt + 60_000 };
    }
    return null;
  }

  function save(): void {
    pi.appendEntry(ENTRY, { caps: state.caps, growth: state.growth });
  }

  function setCaps(caps: Cap[], ctx: ExtensionContext): void {
    state = { caps, growth: [] };
    initGrowth();
    warned = new Set();
    blocked = null;
    stoppedOn = null;
    save();
    render(ctx);
  }

  /** Raise every reached budget cap by its step until it is no longer reached. */
  function bump(ctx: ExtensionContext): string {
    const raised = reachedBudgets(ctx).map((cap) => {
      const [used] = progress(cap, ctx);
      const step = stepOf(cap);
      if (step <= 0) return formatCap(cap);
      cap.step = step;
      if (cap.kind === "cost") while (cap.dollars <= used) cap.dollars = Number((cap.dollars + step).toFixed(4));
      else while (cap.points <= used) cap.points = Number((cap.points + step).toFixed(4));
      warned.delete(formatCap(cap));
      return formatCap(cap);
    });
    save();
    return raised.join(" ");
  }

  function restore(ctx: ExtensionContext): void {
    const entry = ctx.sessionManager
      .getBranch()
      .filter((e: any) => e.type === "custom" && e.customType === ENTRY)
      .at(-1) as any;
    if (entry?.data?.caps) {
      state = structuredClone({ caps: entry.data.caps, growth: entry.data.growth ?? [] });
    } else {
      const parsed = config.default ? parseCaps(config.default) : [];
      state = { caps: typeof parsed === "string" ? [] : parsed, growth: [] };
      initGrowth();
      if (typeof parsed === "string") ctx.ui.notify(`usage-cap default: ${parsed}`, "warning");
    }
    warned = new Set();
    blocked = null;
    stoppedOn = null;
    render(ctx);
  }

  pi.registerCommand("cap", {
    description: "Usage cap for this session: /cap $5 | +20% | +5%7d | 95%5h [stop] | off",
    handler: async (args, ctx) => {
      const spec = (args ?? "").trim();
      if (!spec) {
        const shown = state.caps.length ? state.caps.map((c) => `${formatCap(c)} (${describe(c, ctx)})`).join(", ") : "none";
        ctx.ui.notify(`Usage caps: ${shown}`, "info");
        return;
      }
      if (spec === "off") {
        setCaps([], ctx);
        ctx.ui.notify("Usage caps cleared", "info");
        return;
      }
      const caps = parseCaps(spec);
      if (typeof caps === "string") return ctx.ui.notify(caps, "error");
      setCaps(caps, ctx);
      ctx.ui.notify(`Usage caps: ${caps.map((c) => describe(c, ctx)).join(" ")}`, "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    const loaded = loadConfig();
    config = loaded.config;
    if (loaded.warning) ctx.ui.notify(loaded.warning, "warning");
    snapshot = readSharedSnapshot();
    restore(ctx);
    if (snapshot) observe(snapshot);
  });

  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", (_event, ctx) => ctx.ui.setStatus(STATUS, undefined));

  pi.on("after_provider_response", (event, ctx) => {
    const snap = parseHeaders(event.headers as Record<string, unknown>);
    if (!snap) return;
    const hadPending = state.growth.some((g) => g.start === null);
    observe(snap);
    if (hadPending) save();
    render(ctx);
  });

  // Budgets: stop once the tools of this turn have finished.
  pi.on("turn_end", (_event, ctx) => {
    render(ctx);
    const reason = exceededBudget(ctx);
    if (!reason || blocked) return;
    blocked = reason;
    render(ctx);
    const steps = reachedBudgets(ctx).map(formatStep).join(", ");
    ctx.ui.notify(`Usage cap: ${reason}. Stopped. Send a message to raise it by ${steps} and continue, or use /cap.`, "warning");
    ctx.abort();
  });

  // A prompt after a stop raises the cap by its original amount (or lifts the
  // ceiling until the window resets). Prompts over budget without a stop first
  // are kept in the editor.
  pi.on("input", (event, ctx) => {
    if (event.source === "extension") return;
    const ceiling = stoppedOn;
    stoppedOn = null;
    const w = ceiling && current(snapshot, ceiling.window);
    if (ceiling && w && w.percent >= ceiling.percent && w.resetsAt > Date.now()) {
      ceiling.liftedUntil = w.resetsAt;
      save();
      ctx.ui.notify(`Usage cap: ${formatCap(ceiling)} lifted until ${clock(ceiling.liftedUntil)}.`, "info");
    }
    const reason = exceededBudget(ctx);
    if (!reason) {
      blocked = null;
      render(ctx);
      return;
    }
    if (blocked) {
      const raised = bump(ctx);
      blocked = null;
      render(ctx);
      ctx.ui.notify(`Usage cap raised: ${raised}`, "info");
      return;
    }
    blocked = reason;
    render(ctx);
    const steps = reachedBudgets(ctx).map(formatStep).join(", ");
    ctx.ui.notify(`Usage cap: ${reason}. Send again to raise it by ${steps}, or use /cap.`, "warning");
    if (event.source === "interactive") ctx.ui.setEditorText(event.text);
    return { action: "handled" };
  });

  // Ceilings: checked before every model request.
  pi.on("context", async (_event, ctx) => {
    const hit = hitCeiling();
    if (!hit) return;
    const what = `${hit.cap.window} at ${Math.floor(current(snapshot, hit.cap.window)!.percent)}% (cap ${hit.cap.percent}%)`;
    if ((hit.cap.mode ?? config.onCeiling) === "stop") {
      stoppedOn = hit.cap;
      ctx.ui.notify(`Usage cap: ${what}. Stopped until ${clock(hit.until)}. Send a message to continue anyway.`, "warning");
      ctx.abort();
      return;
    }
    ctx.ui.setStatus(STATUS, ctx.ui.theme.fg("warning", `cap: holding until ${clock(hit.until)}, ${what}. Esc to stop`));
    ctx.ui.notify(`Usage cap: ${what}. Holding until ${clock(hit.until)}.`, "warning");
    await sleepUntil(hit.until, ctx.signal);
    render(ctx);
  });
}
