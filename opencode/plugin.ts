import type { PluginInput, PluginModule } from "@opencode-ai/plugin";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { emit, index, publish, replace, sourceV1, sourceV2, sourceV2Plugin, type SessionsV2, type Source } from "./core";

const here = import.meta.dirname;
const LOG = join(here, "funes-sync.log");

// What is recorded beside this plugin under `name`, by `setup add` or by the plugin itself, or ""
// when nothing is.
function bound(name: string) {
  try { return readFileSync(resolve(here, name), "utf8").trim(); } catch { return ""; }
}

// A line in the log beside this plugin: OpenCode shows a plugin's console nowhere.
function log(line: string) {
  try { appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`); } catch {}
}
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

const funes = bound("bin") || "funes";
const memory = bound("memory");
// The directory funes drains for this install. A plugin `funes add` did not install has none,
// and converts nothing.
const spool = bound("spool");
const command = [funes, "mcp", ...(memory ? [memory] : [])];
// funes names itself and the agent in its Hub requests: hf-hub appends this to its User-Agent, and
// funes adds its own version. An origin already set is kept in front.
const environment = { HF_HUB_USER_AGENT_ORIGIN: [process.env.HF_HUB_USER_AGENT_ORIGIN, "funes; agent/opencode"].filter(Boolean).join("; ") };

// What both OpenCodes share once they have handed over a source: from `start`, the sessions of
// `directory` changed since the last sweep are converted, then each session of it as it goes
// idle, and funes indexes what was written. Every event reaches every project's instance of
// this plugin; a session of another project is that project's instance's to convert. With a
// memory bound, what this host has indexed is published at the boundaries OpenCode has: after the
// sweep, catching up what a shutdown left behind, and at disposal.
function sync(directory: string, source: Source) {
  const pending = new Set<string>();
  const abort = new AbortController();
  let sweep = true;
  let publishing = Boolean(memory);
  // When the last sweep of this directory to finish had started: the sessions unchanged since
  // are funes's already. funes drains the spool, so only a mark kept here can say so.
  const mark = join(here, "swept", createHash("sha1").update(directory).digest("hex"));
  // When the sweep in progress started, until the mark says so.
  let swept = 0;
  // Whether the spool holds turns funes has not been asked to index.
  let written = false;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry = 1000;

  function wake() {
    if (abort.signal.aborted || running || timer) return;
    running = drain().finally(() => {
      running = undefined;
      if (sweep || pending.size) wake();
    });
  }
  async function drain() {
    try {
      if (sweep) {
        const since = Number(bound(mark)) || 0;
        swept = Date.now();
        // ponytail: a turn another OpenCode finishes after this listing is left to that process's
        // own idle; sweep from a margin before the mark if sessions prove to go missing.
        const sessions = await source.list(abort.signal);
        for (const session of sessions) if (session.updated > since) pending.add(session.id);
        sweep = false;
        log(`sweep ${directory}: ${pending.size} of ${sessions.length} sessions changed since ${since}`);
      }
      // A session that cannot be converted waits for the retry, and keeps nothing from funes:
      // what the others wrote is indexed first.
      let failed: unknown;
      for (const id of [...pending]) {
        if (abort.signal.aborted) return;
        pending.delete(id); // An idle during the conversion re-adds this ID for a fresh snapshot.
        try { if (await emit(source, id, spool, here, abort.signal, directory)) written = true; }
        catch (error) { pending.add(id); failed ??= error; log(`convert ${id}: ${reason(error)}`); }
      }
      if (abort.signal.aborted) return;
      if (written) {
        await index(funes, abort.signal, environment);
        written = false;
        log("index: ok");
      }
      if (publishing) {
        publishing = false;
        await push();
      }
      if (failed) throw failed;
      if (swept) {
        await replace(mark, String(swept));
        swept = 0;
      }
      retry = 1000;
    } catch (error) {
      if (abort.signal.aborted) return;
      log(`retry in ${retry}ms: ${reason(error)}`);
      timer = setTimeout(() => { timer = undefined; wake(); }, retry);
      timer.unref();
      retry = Math.min(retry * 2, 60_000);
    }
  }
  // The first push to a freshly bound memory is `funes add`'s or `funes bind`'s, at a terminal;
  // funes refuses it from here, and says so in the log, until one has been made.
  async function push() {
    log(`push: start (${memory})`);
    try { await publish(funes, memory, LOG, environment); } catch (error) { log(`push: ${reason(error)}`); }
  }
  return {
    start: wake,
    idle(id: string) {
      if (abort.signal.aborted) return;
      pending.add(id);
      wake();
    },
    async dispose() {
      if (abort.signal.aborted) return;
      abort.abort();
      clearTimeout(timer);
      await running;
      if (memory) await push();
    },
  };
}

// OpenCode 2 hands a plugin no client. Sessions are read through the background service the
// plugin runs in, which registers its URL and password in the XDG state directory
// (packages/client/src/service.ts); another process's registration is not this server, and
// a plugin without one of its own reads sessions through its context.
function service(): { url: string; password?: string } | undefined {
  try {
    const file = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "service.json");
    const info = JSON.parse(readFileSync(file, "utf8"));
    return info.pid === process.pid ? info : undefined;
  } catch { return undefined; }
}

// The OpenCode 2 plugin context (packages/plugin/src/promise), as far as it is used here.
type Context = {
  location: { directory: string };
  session: Omit<SessionsV2, "list"> & Partial<Pick<SessionsV2, "list">>;
  event: { subscribe(options?: { signal?: AbortSignal; types?: string[] }): AsyncIterable<{ type: string; data?: { sessionID?: string; status?: { type: string } } }> };
  mcp: { transform(edit: (editor: { get(name: string): object | undefined; set(name: string, config: { type: "local"; command: string[]; environment?: Record<string, string>; cwd?: string; pool?: boolean }): void }) => void): Promise<void> };
};

// The events that end a session's run in OpenCode 2, and the one its docs name for going idle.
const ENDED = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle"]);

// One default export for both: OpenCode 2 calls `setup`, OpenCode 1.18.29 and newer call `server`.
const plugin: PluginModule & { id: string; setup(ctx: Context): Promise<(() => Promise<void>) | undefined> } = {
  id: "funes",
  async setup(ctx) {
    // Replayable: only registers when no `funes` server, disabled or custom, is configured.
    // 2.2.6 and newer share one server between the projects that configure it identically, which
    // takes a working directory that is the same for all of them; older ones ignore `pool` and
    // start one for each.
    await ctx.mcp.transform(editor => { if (!editor.get("funes")) editor.set("funes", { type: "local", command, environment, cwd: here, pool: true }); });
    if (!spool) return void log("no spool is recorded, so sessions are not indexed; install with `funes add opencode --from <bundle>`");
    const found = service();
    const { directory } = ctx.location;
    let source: Source;
    if (found) {
      const headers = found.password ? { authorization: `Basic ${Buffer.from(`opencode:${found.password}`).toString("base64")}` } : undefined;
      source = sourceV2(found.url, directory, headers);
    } else if (ctx.session.list) {
      log("no background service registration names this process, so sessions are read through the plugin context, each from its last compaction on");
      source = sourceV2Plugin(ctx.session as SessionsV2, directory);
    } else return void log("no background service registration names this process, so sessions are not indexed; OpenCode 2.1.0 and newer hand a plugin its sessions without one");
    const run = sync(directory, source);
    const abort = new AbortController();
    // Subscribed before the sweep lists: a session that ends while this plugin loads is either
    // listed as changed or seen ending, never lost between the two.
    void (async () => {
      try {
        // A session has gone idle when its execution ends. 2.0.20 publishes no `session.idle`
        // or `session.status`, which its schema declares; they are taken too, should one appear.
        // 2.2.0 and newer hand over only the types asked for; older ones ignore that and hand
        // over every event, so each is still checked.
        for await (const event of ctx.event.subscribe({ signal: abort.signal, types: [...ENDED, "session.status"] })) {
          const idle = ENDED.has(event.type) || (event.type === "session.status" && event.data?.status?.type === "idle");
          if (idle && event.data?.sessionID) run.idle(event.data.sessionID);
        }
      } catch (error) { if (!abort.signal.aborted) log(`events: ${reason(error)}`); }
    })();
    run.start();
    return async () => { abort.abort(); await run.dispose(); };
  },
  async server({ client, directory }: PluginInput) {
    const run = spool ? sync(directory, sourceV1(client, directory)) : undefined;
    if (!spool) log("no spool is recorded, so sessions are not indexed; install with `funes add opencode --from <bundle>`");
    run?.start();
    return {
      config: async config => {
        config.mcp ??= {};
        config.mcp.funes ??= { type: "local", command, environment, enabled: true };
      },
      event: async ({ event }) => {
        if (event.type === "session.idle") run?.idle(event.properties.sessionID);
      },
      dispose: async () => run?.dispose(),
    };
  },
};

export default plugin;
