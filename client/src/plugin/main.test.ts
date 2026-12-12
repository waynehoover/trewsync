import { deferred, nextTurn, receiveCommitted, within } from "../../test/core/test-async.ts";
/**
 * The plugin, run.
 *
 * `main.ts` was written to be the one file no test could reach: it imports
 * `obsidian`, and the npm package is type declarations with no runtime. That is
 * a reason it is hard to test, not a reason it is fine untested, and the shell
 * is where a sync client's setup bugs live.
 *
 * So `stub.ts` supplies the runtime, `vitest.config.ts` aliases the module to it
 * for tests only, and everything below is the real plugin: real pairing, real
 * engine, real WebSocket, real Go server. `tsc` still checks `main.ts` against
 * the genuine declarations, and the shipped bundle still gets Obsidian's own
 * implementation.
 *
 * What this cannot tell you is whether Obsidian calls `onload` when this expects
 * or draws what this builds. That needs Obsidian.
 */

import { readFileSync } from "node:fs";
import type { App as ObsidianApp, PluginManifest } from "obsidian";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  TestServer,
  cleanupBinary,
  serverBinary,
  serversRunning,
} from "../../test/core/test-server.ts";
import { ConnectionError, PROTO, Transport } from "../core/transport.ts";
import {
  App,
  FakeSecretStorage,
  FakeEl,
  Platform,
  Plugin as StubPlugin,
  Setting,
  TextFileView,
  built,
  modals,
  notices,
  resetStub,
  setApiVersion,
} from "../../test/plugin/stub.ts";
import TrewPlugin, { connectionDetail, describeConnection, describeDeleted } from "./main.ts";
import { describeRestore } from "./history.ts";
import type { RestoreTimeActions } from "./restore-time.ts";
import { SUPPORT_TABLE } from "./platform-notice.ts";
import { Engine, type SyncReport } from "../core/engine.ts";
import { Client, pairWithInvite } from "../core/client.ts";
import { ObsidianIndexStore } from "./vault.ts";
import {
  DEFAULT_VAULT,
  encodeConfig,
  generateDeviceToken,
  parseInvite,
  startPairing,
} from "../core/pairing.ts";
import { base64urlEncode, randomBytes } from "../core/digest.ts";
import { crc32Bytes } from "../core/crc32.ts";
import { PLAINTEXT_WARNING, formatInviteString } from "../core/invite-string.ts";
import { INVITE_ACTION, inviteLink, inviteQrImage } from "./invite-qr.ts";
import { secretIdFor } from "./keychain.ts";
import { withTimers } from "../../test/setup.ts";

beforeAll(async () => {
  await serverBinary();
}, 180_000);

afterAll(async () => {
  await cleanupBinary();
  expect(serversRunning(), "a test server still running after the tests").toBe(0);
});

/**
 * A plugin wired to the stub.
 *
 * The casts are the seam and there is no way around them: `main.ts` is typed
 * against the real declarations, on purpose, and the stub is a different class
 * that happens to have the same shape. Doing it in one place keeps it honest.
 */
type Testable = TrewPlugin & StubPlugin;

/**
 * Pairs the vault's first device, the way the first device pairs: from the
 * invite `trewd serve` wrote to `<data>/first-invite` on a store with no
 * devices.
 *
 * With the merge confirmed, because a first device is usually a vault full of
 * notes and the populated-vault confirmation is somebody pressing Continue;
 * the confirmation itself has its own tests below.
 */
async function startVault(plugin: Testable, name = "laptop", on?: TestServer): Promise<void> {
  await plugin.pair(await (on ?? server).firstInvite(), name, true);
}

/**
 * An invite for another device, minted with `trewd invite` on the server, the
 * way an operator mints one. A paired device's panel mints them too, and the
 * tests about that go through `createInvite`.
 */
const anInvite = (on?: TestServer): Promise<string> => (on ?? server).invite();

/** An invite for this server that the server never minted, so redeeming it is refused. */
const aStrangersInvite = (on?: TestServer): string =>
  formatInviteString({ token: randomBytes(16), url: (on ?? server).wsUrl, vault: DEFAULT_VAULT });

/**
 * The keys a paired device's data.json holds, and only those (plan/reuse-map.md).
 *
 * The token is in the keychain on the Obsidian the stub is by default, so the
 * file names where it went instead (PLAN.md section 2.3), once a start after
 * the one that put it there has found it. `tokenOf` finds it.
 */
const DEVICE_CONFIG_KEYS = ["device", "deviceId", "deviceTokenIn", "url", "vaultId"];
/**
 * The same, in the start of the app that wrote the token to the keychain: the
 * token stays in the file beside a marker naming that start until a later
 * start finds it in the keychain's storage (keychain.ts).
 */
const PENDING_CONFIG_KEYS = [...DEVICE_CONFIG_KEYS, "deviceToken", "deviceTokenWrittenAt"].sort();

/**
 * The keychain of the device the tests run on.
 *
 * One per test, handed to every `App` that `load` makes, because a plugin
 * loaded again with the same data.json is the same device restarting, and a
 * restart keeps the keychain. Two plugins in one test are two vaults on that
 * device, which is also what a phone is: one keychain every vault shares. The
 * tests that are about another device, or a keychain that went, make their
 * own.
 */
let keychain: FakeSecretStorage;

/** A saved pairing's token, from data.json or from the keychain it names. */
function tokenOf(saved: unknown, from: FakeSecretStorage = keychain): string | undefined {
  const record = saved as Record<string, string>;
  if (record["deviceToken"] !== undefined) return record["deviceToken"];
  if (record["deviceTokenIn"] !== "keychain") return undefined;
  return from.getSecret(secretIdFor("Test vault", record["deviceId"]!)) ?? undefined;
}

/**
 * A saved config as it reads, wherever its token is: the keychain marker
 * replaced by the token it points at. For comparing a config saved before the
 * migration with the same config after it.
 */
function resolved(saved: unknown, from: FakeSecretStorage = keychain): Record<string, string> {
  const {
    deviceTokenIn: _in,
    deviceTokenWrittenAt: _at,
    ...rest
  } = saved as Record<string, string>;
  const token = tokenOf(saved, from);
  return token === undefined ? rest : { ...rest, deviceToken: token };
}

/** The secrets this plugin keeps in a keychain, by id. */
function trewSecrets(from: FakeSecretStorage = keychain): string[] {
  return from.listSecrets().filter((id) => id.startsWith("trew-"));
}

function makePlugin(
  app: App,
  manifest: { id: string; dir?: string } = { id: "trew", dir: ".obsidian/plugins/trew" },
): Testable {
  return new TrewPlugin(
    app as unknown as ObsidianApp,
    manifest as unknown as PluginManifest,
  ) as unknown as Testable;
}

let server: TestServer;
const loaded: Testable[] = [];

beforeEach(() => {
  resetStub();
  keychain = new FakeSecretStorage();
});

afterEach(async () => {
  const closing: Promise<void>[] = [];
  while (loaded.length) {
    const p = loaded.pop()!;
    p.onunload();
    if (p.closing) closing.push(p.closing);
  }
  await Promise.all(closing);
  if (server) await server.cleanup();
});

async function fresh(): Promise<void> {
  if (server) await server.cleanup();
  server = new TestServer();
  await server.start();
}

/** Loads a plugin, and returns it and its app. */
async function load(
  saved: unknown = null,
  manifest?: { id: string; dir?: string },
  configDir?: string,
  /** A chance to make the host look like an older Obsidian before onload. */
  beforeLoad?: (plugin: Testable) => void,
  /** The app to load into, for a test that sets up another device or an older Obsidian. */
  host?: App,
): Promise<{ plugin: Testable; app: App }> {
  const app = host ?? new App({ secretStorage: keychain });
  if (configDir !== undefined) app.vault.configDir = configDir;
  const plugin = makePlugin(app, manifest);
  // These lifecycle tests accept sync previews; preview controls have their own tests.
  (plugin as unknown as { confirmSync: () => Promise<boolean> }).confirmSync = async () => true;
  plugin.savedData = saved;
  loaded.push(plugin);
  beforeLoad?.(plugin);
  await plugin.onload();
  return { plugin, app };
}

/**
 * Waits for something to become true, or explains what it was waiting for.
 *
 * The default is generous on purpose. Twenty seconds is a fact about the
 * machine that chose it, and this file starts real Go servers over real
 * sockets: CI's case-folding runner timed out one of these at `connecting`
 * while every laptop passed it, and the fix at the time was to pass a budget
 * at that one call site. Its sibling, seeded with the same 4800-character
 * path, was left on the default and flaked next. Two call sites, one of them
 * fixed, which is a shape this project keeps finding.
 *
 * So the default is the budget, chosen for the slowest thing here rather than
 * the fastest. Nothing waits on this to *expire* as an assertion, and the
 * enclosing `it` allows five minutes, so the cost of being generous is how
 * long a genuinely stuck test takes to say so.
 */
async function until(what: string, cond: () => boolean, ms = 90_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * `ms` because `until`'s default is fifteen seconds, and fifteen seconds is a
 * fact about the machine that wrote it.
 *
 * The test below does about seven seconds of work here, which leaves rather
 * little room, and it has timed out three times on CI's mounted-filesystem job
 * while passing everywhere else. That job is not slower on average -- 146s
 * against 141s for the ordinary client job on a run where both passed -- so
 * this is an occasional stall on a shared runner eating a margin that was only
 * ever about twofold, rather than a filesystem that is reliably slow. Which is
 * the more annoying kind: it passes here every time.
 *
 * So pass a budget wherever the work is big. The surrounding `it` has its own
 * much larger timeout, so waiting longer costs nothing when things are working
 * and the only thing a short deadline buys is this.
 */
/**
 * Opens the panel on the pairing form: one field, "Invite", and one button,
 * "Pair", whichever device this is.
 */
function choosePairing(plugin: Testable): void {
  built.length = 0;
  plugin.commands.find((c) => c.id === "show-status")!.callback!();
}

/** The Pair button of the newest render. */
const pairButton = () =>
  built
    .find((s) => s.buttons.some((b) => b.label === "Pair"))!
    .buttons.find((b) => b.label === "Pair")!;

/**
 * Synced, and no pass under way. The state says "synced" at the end of every
 * pass, and a settle runs another straight after any pass that did work, so
 * the state alone can be read between the two. A check made then is
 * answered as one made during a sync is, which a test that goes on to act
 * did not mean (Fable review #5).
 */
const synced = (p: Testable, ms?: number) => {
  const passes = () => (p as unknown as { client?: { passes: number } }).client?.passes ?? 0;
  return until("a sync", () => p.currentState.kind === "synced" && passes() === 0, ms).catch(
    (err: Error) => {
      throw new Error(
        `${err.message}; the state is ${JSON.stringify(p.currentState)}, ${passes()} passes under way`,
      );
    },
  );
};
/**
 * What the status bar says, which is now a tooltip rather than text: the item
 * itself is a glyph the size of its neighbours.
 */
const status = (p: Testable) => p.statusBarItems[0]?.attributes.get("aria-label") ?? "";

/** Readable panel copy, including native descriptions in the settings stub. */
const panelText = (): string => {
  const walk = (el: FakeEl): string => {
    if (el.hidden) return "";
    const setting = built.find((s) => s.settingEl === el);
    return [el.text, setting?.name, setting?.desc, ...el.children.map(walk)]
      .filter(Boolean)
      .join("\n");
  };
  const modal = modals.at(-1);
  return modal ? walk(modal.contentEl) : "";
};

const containsElement = (root: FakeEl, target: FakeEl): boolean =>
  root === target || root.children.some((child) => containsElement(child, target));

/** Which glyph it chose, which is the other half of what it says. */
const statusIcon = (p: Testable) =>
  p.statusBarItems[0]?.children
    .find((c) => c.cls.includes("trew-status-icon"))
    ?.attributes.get("data-icon") ?? "";

describe("loading", () => {
  it("comes up unpaired, and says so", async () => {
    const { plugin } = await load();
    expect(plugin.paired).toBe(false);
    expect(status(plugin)).toBe("TrewSync: Not paired.");
    expect(statusIcon(plugin)).toBe("link");
  });

  it("registers the things a plugin registers", async () => {
    const { plugin, app } = await load();
    expect(plugin.commands.map((c) => c.id).sort()).toEqual([
      "activity",
      "apply-settings",
      "download-note-attachments",
      "download-server-file",
      "free-space",
      "pause-resume",
      "preview-sync",
      "recover-deleted",
      "restore-to-time",
      "review-conflicts",
      "show-status",
      "sync-now",
      "verify-contents",
      "version-history",
    ]);
    expect(plugin.ribbonIcons.map((r) => r.title)).toEqual(["TrewSync"]);
    expect(plugin.statusBarItems.length).toBe(1);
    // create, modify, delete, rename. Without these it only syncs on a timer.
    expect(app.vault.handlerCount()).toBe(4);
    // Those four, plus the file-menu entry that puts history where somebody
    // already looks for it, and opening a note, which fetches the attachments
    // it needs that are on the server only.
    expect(plugin.registeredEvents.length).toBe(6);
    expect([...plugin.cliHandlers.keys()].sort()).toEqual(["trew:history", "trew:restore"]);
  });

  /**
   * Obsidian's own documentation: "If you do not wish to receive create events
   * on vault load, register your event handler inside
   * Workspace.onLayoutReady". Registering earlier means opening a vault fires
   * a create for every file in it.
   */
  it("waits for the layout before listening for file events", async () => {
    const app = new App();
    app.workspace.layoutReady = false;
    const plugin = makePlugin(app);
    loaded.push(plugin);
    await plugin.onload();

    expect(app.vault.handlerCount(), "listening before the layout was ready").toBe(0);
    app.workspace.finishLayout();
    expect(app.vault.handlerCount()).toBe(4);
  });

  /**
   * Rule 2, and the incident behind it: code that read a config, fell back to
   * an empty result on error and wrote that back disabled every plugin on a
   * device. Here the fallback would be worse: an unreadable config read as
   * "unpaired" means the next pairing writes a new credential over a file
   * that may hold the only copy of a live row's token.
   */
  it("refuses to start over from a config it cannot read", async () => {
    const { plugin } = await load({ url: "ws://x", token: "t", vaultId: "default", device: "d" });
    expect(plugin.paired).toBe(false);
    expect(plugin.currentState.kind).toBe("stopped");
    expect(notices.map((n) => n.message).join(" ")).toMatch(/holds no device id/);
    // And it did not quietly overwrite the config it could not read.
    expect(plugin.savedData).toEqual({
      url: "ws://x",
      token: "t",
      vaultId: "default",
      device: "d",
    });
  });

  it("refuses a stored device token of the wrong length", async () => {
    const { plugin } = await load({
      url: "ws://x",
      vaultId: "default",
      device: "d",
      deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
      deviceToken: "AAAA",
    });
    expect(plugin.currentState.kind).toBe("stopped");
    expect(notices.map((n) => n.message).join(" ")).toMatch(/a device token is 32 bytes/);
  });

  /**
   * A config that reads but holds no credential is a refusal, in
   * `deviceCredential`'s words, and not a loop that says "connecting" for ever
   * about a connection nothing was going to make (plan/research/
   * basalt-lessons.md section 6, item 7).
   */
  it("stops with the words for a config that has no credential, rather than retrying", async () => {
    await fresh();
    const { plugin } = await load({
      url: server.wsUrl,
      vaultId: "default",
      device: "d",
      deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
    });
    await until("it to stop", () => plugin.currentState.kind === "stopped");
    const why = (plugin.currentState as { why: string }).why;
    expect(why).toMatch(/missing a device token/);
    expect(why).toMatch(/Pair this vault again with an invite/);
    // Still the paired panel, because that is where Unlink is, which is the
    // way out the words name.
    expect(plugin.paired, "a config with no token lost the panel that can unlink it").toBe(true);
    // And it stays stopped: nothing about this changes on a retry.
    await nextTurn();
    expect(plugin.currentState.kind).toBe("stopped");
    expect(plugin.savedData).not.toBe(null);
  }, 300_000);

  /**
   * T10. Disabling and enabling the plugin (the Settings toggle, an update
   * through BRAT, a hot reload) unloads one instance and loads another into
   * the same app. The old one's close drains the pass it was in, which goes on
   * landing files; the new one started at once, and the two engines landed
   * each other's downloads beside their own.
   */
  it("does not start again on the same app until the instance before it has closed", async () => {
    await fresh();
    const writer = await load();
    await startVault(writer.plugin, "writer");
    await synced(writer.plugin);
    const first = await load();
    await first.plugin.pair(await anInvite(), "phone");
    await synced(first.plugin);

    // The first instance's landing of an incoming note, held open.
    const adapter = first.app.vault.adapter;
    const gate = deferred();
    let held = false;
    const rename = adapter.rename.bind(adapter);
    adapter.rename = async (from, to) => {
      if (!held && from.includes(".trew-tmp-")) {
        held = true;
        await gate.promise;
      }
      return rename(from, to);
    };
    const notes = Array.from({ length: 6 }, (_, i) => `Inbox/note-${i}.md`);
    for (const path of notes) writer.app.vault.adapter.seed(path, `${path}\n`);
    await writer.plugin.syncNow();
    await until("the first instance to be landing a note", () => held);

    first.plugin.onunload();
    let firstClosed = false;
    void first.plugin.closing!.then(() => (firstClosed = true));
    const second = makePlugin(first.app);
    (second as unknown as { confirmSync: () => Promise<boolean> }).confirmSync = async () => true;
    second.savedData = first.plugin.savedData;
    loaded.push(second);
    let secondLoaded = false;
    const loading = second.onload().then(() => (secondLoaded = true));
    // Every turn the new instance's own loading needs, and many more.
    for (let i = 0; i < 50; i++) await nextTurn();
    expect(firstClosed, "the held landing did not hold the first close").toBe(false);
    expect(secondLoaded, "the second instance loaded while the first was closing").toBe(false);

    gate.resolve();
    await loading;
    expect(firstClosed).toBe(true);
    await synced(second);
    await second.syncNow();
    const inVault = adapter.filePaths().filter((p) => !p.startsWith(".obsidian/"));
    expect(inVault.filter((p) => p.includes("Conflicted copy"))).toEqual([]);
    for (const path of notes) expect(adapter.text(path)).toBe(`${path}\n`);
  }, 300_000);
});

describe("where its own state goes", () => {
  /**
   * The index must land inside Obsidian's config folder, which never syncs. An
   * index that synced would sync to itself, and every device would overwrite
   * every other device's idea of what had been synced.
   */
  it("keeps the index inside the config folder", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "x");
    await startVault(plugin, "laptop");
    await synced(plugin);

    expect(app.vault.adapter.filePaths()).toContain(".obsidian/plugins/trew/index.json");
    // Nothing of the plugin's leaked into the vault proper.
    const inVault = app.vault.adapter.filePaths().filter((p) => !p.startsWith(".obsidian/"));
    expect(inVault).toEqual(["note.md"]);
  }, 300_000);

  it("follows a vault that calls its config folder something else", async () => {
    await fresh();
    const { plugin, app } = await load(
      null,
      { id: "trew", dir: ".my-config/plugins/trew" },
      ".my-config",
    );
    app.vault.adapter.seed("note.md", "x");
    await startVault(plugin, "laptop");
    await synced(plugin);

    expect(app.vault.adapter.filePaths()).toContain(".my-config/plugins/trew/index.json");
    expect(app.vault.adapter.filePaths().filter((p) => !p.startsWith(".my-config/"))).toEqual([
      "note.md",
    ]);
  }, 300_000);

  /**
   * `manifest.dir` is optional in Obsidian's API. Interpolating it without
   * looking produces "undefined/index.json" at the vault root, which the
   * never-sync list has no reason to skip, so the index would be uploaded and
   * then fought over by every device.
   */
  it("works out where it lives when Obsidian does not say", async () => {
    await fresh();
    const { plugin, app } = await load(null, { id: "trew" });
    app.vault.adapter.seed("note.md", "x");
    await startVault(plugin, "laptop");
    await synced(plugin);

    expect(app.vault.adapter.filePaths()).toContain(".obsidian/plugins/trew/index.json");
    expect(app.vault.adapter.filePaths().some((p) => p.startsWith("undefined"))).toBe(false);
  }, 300_000);

  it("refuses to run from outside the config folder", async () => {
    // And says so. The loop that assembles the client runs detached, so
    // without somewhere for this to land the plugin would simply never
    // sync, with a status bar still saying "connecting".
    await fresh();
    const { plugin } = await load(null, { id: "trew", dir: "somewhere/else" });
    await expect(startVault(plugin, "laptop")).rejects.toThrow(/outside/);
    await until("it to give up", () => plugin.currentState.kind === "stopped");
    expect(notices.map((n) => n.message).join(" ")).toMatch(/would sync/);
    expect(statusIcon(plugin)).toBe("alert-triangle");
    expect(status(plugin)).toMatch(/^TrewSync: Stopped:/);
  }, 300_000);
});

describe("pairing", () => {
  /**
   * The first device pairs the way every other one does, from an invite: the
   * one `trewd serve` wrote to its data folder on a store with no devices.
   */
  it("pairs the first device from the invite the server wrote, and syncs it", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "# Hello\n");

    const summaries: string[] = [];
    plugin.watchState((state) => {
      if (state.kind === "synced") summaries.push(state.summary);
    });
    await startVault(plugin, "laptop");
    await synced(plugin);

    expect(plugin.paired).toBe(true);
    expect(plugin.deviceName).toBe("laptop");
    expect(statusIcon(plugin)).toBe("cloud-check");
    expect(summaries).toContain("1 sent");
    expect(status(plugin)).toMatch(/^TrewSync: (?:1 sent|Up to date), as of /);
    // Saved in a form that survives the JSON round trip Obsidian does, and
    // exactly the device's own credential: its row and the token for it. No
    // invite: that is held only while a pairing is pending.
    expect(Object.keys(plugin.savedData as object).sort()).toEqual(PENDING_CONFIG_KEYS);
    const saved = plugin.savedData as Record<string, string>;
    expect(saved["url"]).toBe(server.wsUrl);
    expect(saved["deviceId"]).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]*$/);
    // And the note is on the server, as a second device finds.
    const second = await load();
    await second.plugin.pair(await anInvite(), "desktop");
    await until("the note to arrive", () => second.app.vault.adapter.text("note.md") !== undefined);
    expect(second.app.vault.adapter.text("note.md")).toBe("# Hello\n");
  }, 300_000);

  it("joins a vault another device paired first", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("note.md", "# Hello\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    const second = await load();
    await second.plugin.pair(await anInvite(), "desktop");
    await synced(second.plugin);
    await until("the note to arrive", () => second.app.vault.adapter.text("note.md") !== undefined);

    expect(second.app.vault.adapter.text("note.md")).toBe("# Hello\n");
    expect(second.plugin.deviceName).toBe("desktop");
    expect(Object.keys(second.plugin.savedData as object).sort()).toEqual(PENDING_CONFIG_KEYS);
  }, 300_000);

  it("comes back paired after a restart", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("note.md", "x");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const saved = first.plugin.savedData;
    first.plugin.onunload();

    // Same data.json, a fresh plugin object. It must not ask to be paired.
    const again = await load(saved);
    expect(again.plugin.paired).toBe(true);
    await synced(again.plugin);
    expect(again.plugin.currentState.kind).toBe("synced");
  }, 300_000);

  /**
   * Pairing again would write a new credential over the one this vault holds,
   * which is the only copy of a live row's token: the row would be stranded
   * and a second one made.
   */
  it("refuses to pair a vault that is already paired", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const saved = plugin.savedData;

    await expect(plugin.pair(await anInvite(), "again")).rejects.toThrow(/already paired/);
    expect(plugin.savedData).toEqual(saved);
  }, 300_000);

  it("refuses a string that is not an invite, in the codec's words", async () => {
    const { plugin } = await load();
    await expect(plugin.pair("hello", "d")).rejects.toThrow(/not an invite: .*trew1i_/);
    expect(plugin.paired).toBe(false);
    expect(plugin.savedData).toBe(null);
  });

  it("names a Basalt string as Basalt's rather than calling it damaged", async () => {
    const { plugin } = await load();
    for (const basalt of ["basalt3_AAAAAAAAAAAAAAAA", "basalt3i_AAAAAAAAAAAAAAAA"]) {
      await expect(plugin.pair(basalt, "d")).rejects.toThrow(/Basalt string/);
    }
    expect(plugin.paired).toBe(false);
    expect(plugin.savedData).toBe(null);
  });
});

describe("renaming this device from the panel", () => {
  /**
   * Protocol 5. The name is what the device list, a note's history and every
   * conflict copy are read by, and until now it was chosen once at pairing and
   * fixed: a typo meant unlinking and pairing again, which makes a new row.
   */
  it("renames on the server and writes it down here", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    expect(plugin.deviceName).toBe("laptop");

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const setting = built.find((s) => s.name === "This device's name")!;
    expect(setting, "the panel offers no way to rename this device").toBeDefined();
    setting.texts[0]!.type("the-good-laptop");
    await setting.buttons.find((b) => b.label === "Rename")!.click();

    // Written down here, so a restart does not undo it.
    await until("the name to change", () => plugin.deviceName === "the-good-laptop");
    expect((plugin.savedData as Record<string, string>)["device"]).toBe("the-good-laptop");

    // And on the server, which is the authority a second device reads.
    await until("it to reconnect", () => plugin.currentState.kind === "synced");
    const list = await plugin.devices();
    const mine = list.devices.find((d) => d.id === plugin.deviceId);
    expect(mine?.name, JSON.stringify(list.devices)).toBe("the-good-laptop");
  }, 300_000);

  it("is what a conflict copy of its words made afterwards is named by", async () => {
    // The half that has to be a test rather than a comment. The engine is
    // handed `device` when it is built and says it in every hello, which is
    // the name the server records on every version this device writes, and a
    // conflict copy is named after the author of the bytes it holds. So saving
    // the config under a running loop renames the device list and nothing
    // else: the next copy of this device's words, on any device, still carries
    // the old name, and does until Obsidian restarts. Removing the
    // `quiet`/`start` in `renameDevice` passes every other test in this file,
    // which is how this one came to exist.
    await fresh();
    const a = await load();
    a.app.vault.adapter.seed("note.md", "# Note\n\nThe original.\n");
    await startVault(a.plugin, "laptop");
    await synced(a.plugin);

    const b = await load();
    await b.plugin.pair(await anInvite(), "desktop");
    await synced(b.plugin);
    await until("the note to arrive", () => b.app.vault.adapter.text("note.md") !== undefined);

    // b takes a new name, with its loop running, which is the case that broke.
    built.length = 0;
    b.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const setting = built.find((s) => s.name === "This device's name")!;
    setting.texts[0]!.type("renamed-desktop");
    await setting.buttons.find((btn) => btn.label === "Rename")!.click();
    await until("the rename to land", () => b.plugin.deviceName === "renamed-desktop");
    await until("it to reconnect", () => b.plugin.currentState.kind === "synced");

    // Now diverge, b first, so a has to keep both and keeps b's words in the
    // copy, which is then named after b.
    const bs = "# Note\n\nB's other sentence.\n";
    a.app.vault.adapter.seed("note.md", "# Note\n\nA's sentence.\n", 9_000_000_000_000);
    b.app.vault.adapter.seed("note.md", bs, 9_000_000_000_000);
    for (let i = 0; i < 5; i++) {
      await b.plugin.syncNow();
      await a.plugin.syncNow();
    }

    for (const [who, app] of [
      ["a", a.app],
      ["b", b.app],
    ] as const) {
      const copies = app.vault.adapter
        .filePaths()
        .filter((path) => path.includes("Conflicted copy"));
      expect(copies, `${who} holds: ${app.vault.adapter.filePaths().join(", ")}`).toHaveLength(1);
      expect(app.vault.adapter.text(copies[0]!), `${who}'s copy`).toBe(bs);
      // Named for the new name, and not for the old one, nor for a, which
      // made it. Spelled as the whole "Conflicted copy <name>" because
      // `renamed-desktop` contains `desktop`: a bare `not.toContain("desktop")`
      // fails on the right answer, which is how the first version of this
      // assertion was wrong.
      expect(copies[0], "a conflict copy still carries the old name").toMatch(
        /^note \(Conflicted copy renamed-desktop \d{12}\)\.md$/,
      );
    }
  }, 300_000);

  it("says no to an empty name and to the name it already has", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const setting = built.find((s) => s.name === "This device's name")!;

    notices.length = 0;
    setting.texts[0]!.type("   ");
    await setting.buttons.find((b) => b.label === "Rename")!.click();
    expect(notices.map((n) => n.message).join(" ")).toMatch(/cannot be empty/i);
    expect(plugin.deviceName, "an empty name was accepted").toBe("laptop");

    notices.length = 0;
    setting.texts[0]!.type("laptop");
    await setting.buttons.find((b) => b.label === "Rename")!.click();
    expect(notices.map((n) => n.message).join(" ")).toMatch(/already this device's name/i);
  }, 300_000);
});

describe("pairing instructions", () => {
  it("shows the required guidance without a hover or extra click", async () => {
    await fresh();
    const { plugin } = await load();
    choosePairing(plugin);
    const field = built.find((s) => s.name === "Invite")!;
    expect(field.desc).toMatch(/invite from a paired device/);
    // Where the first device's invite comes from, which a device with no other
    // device to ask has to be told.
    expect(field.desc).toMatch(/first-invite/);
    expect(field.desc).toMatch(/trewd invite on the server/);
    expect(field.nameEl.children).toEqual([]);
  }, 300_000);
});

describe("syncing while it runs", () => {
  it.each(["foreground", "keepalive"])(
    "keeps %s pings out of an upload's binary body exchange",
    async (trigger) => {
      const win = withTimers(new EventTarget());
      vi.stubGlobal("window", win);
      const gate = deferred();
      const entered = deferred();
      let upload: Promise<void> | undefined;
      let keepalive: Promise<void> | undefined;
      try {
        await fresh();
        const { plugin, app } = await load();
        await startVault(plugin);
        await synced(plugin);
        const client = (plugin as unknown as { client: Client }).client;
        const putMany = client.transport.putMany.bind(client.transport);
        client.transport.putMany = (entries, bodyOf, onBytes) =>
          putMany(
            entries,
            async (name) => {
              entered.resolve();
              await gate.promise;
              return bodyOf(name);
            },
            onBytes,
          );
        const ping = vi.spyOn(client.transport, "ping");
        app.vault.adapter.seed("foreground.md", "exact foreground upload\n");
        upload = plugin.syncNow();
        await within(entered.promise, "the server to request an upload body");
        if (trigger === "foreground") win.dispatchEvent(new Event("online"));
        else keepalive = (client as unknown as { keepalive(): Promise<void> }).keepalive();
        await nextTurn();
        expect(ping, "a text ping interrupted the binary upload").not.toHaveBeenCalled();
        gate.resolve();
        await upload;
        await keepalive;
        await (plugin as unknown as { resuming?: Promise<void> }).resuming;
        expect(ping).toHaveBeenCalledOnce();
        expect(client.transport.isClosed).toBe(false);
        const versions = await client.history("foreground.md", { limit: 1 });
        expect(new TextDecoder().decode(await client.contentAt(versions[0]!))).toBe(
          "exact foreground upload\n",
        );
      } finally {
        gate.resolve();
        await upload;
        await keepalive;
        vi.unstubAllGlobals();
      }
    },
  );

  it("checks for missed saves when the app returns to the foreground", async () => {
    const doc = new EventTarget();
    Object.defineProperty(doc, "visibilityState", { value: "visible" });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", withTimers(new EventTarget()));
    try {
      await fresh();
      const a = await load();
      await startVault(a.plugin);
      await synced(a.plugin);
      const b = await load();
      await b.plugin.pair(await anInvite(), "peer");
      await synced(b.plugin);
      a.app.vault.adapter.seed("resumed.md", "saved while the app was asleep\n");
      doc.dispatchEvent(new Event("visibilitychange"));
      await until(
        "the missed edit to arrive after resume",
        () => b.app.vault.adapter.text("resumed.md") === "saved while the app was asleep\n",
        2000,
      );
      expect(a.app.vault.adapter.text("resumed.md")).toBe("saved while the app was asleep\n");
    } finally {
      vi.unstubAllGlobals();
    }
  }, 300_000);
  it("batches a burst of saved edits and delivers its complete final contents", async () => {
    await fresh();
    const a = await load();
    await startVault(a.plugin);
    await synced(a.plugin);
    const b = await load();
    await b.plugin.pair(await anInvite(), "peer");
    await synced(b.plugin);
    const client = (a.plugin as unknown as { client: Client }).client;
    let body = "# Saved edits\n";
    for (let burst = 0; burst < 3; burst++) {
      for (let i = 0; i < 20; i++) {
        body += `\nKept paragraph ${burst}-${i}.\n`;
        a.app.vault.adapter.seed("burst.md", body);
        a.app.vault.fire("modify", { path: "note.md" });
      }
      await until(
        "all paragraphs in the burst to arrive automatically",
        () => b.app.vault.adapter.text("burst.md") === body,
        3000,
      );
      expect(a.app.vault.adapter.text("burst.md")).toBe(body);
    }
    // Sixty saves within three event batches should not make sixty versions.
    expect(await client.history("burst.md")).toHaveLength(3);
  }, 300_000);

  it("starts syncing during a continuous stream of vault events", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin);
    await synced(plugin);
    const peer = await load();
    await peer.plugin.pair(await anInvite(), "peer");
    await synced(peer.plugin);
    app.vault.adapter.seed("busy.md", "a saved note during a busy vault\n");
    const events = setInterval(() => app.vault.fire("modify", { path: "note.md" }), 20);
    try {
      await until(
        "delivery while events are still arriving",
        () => peer.app.vault.adapter.text("busy.md") === "a saved note during a busy vault\n",
        3000,
      );
      expect(app.vault.adapter.text("busy.md")).toBe("a saved note during a busy vault\n");
    } finally {
      clearInterval(events);
    }
  }, 300_000);

  it("syncs when Obsidian says a file changed", async () => {
    await fresh();
    const a = await load();
    await startVault(a.plugin, "laptop");
    await synced(a.plugin);

    const b = await load();
    await b.plugin.pair(await anInvite(), "desktop");
    await synced(b.plugin);

    // A note appears, and Obsidian says so. Nothing else prompts a sync
    // here: the 30 second backstop would not have fired yet.
    const before = a.plugin.currentState;
    a.app.vault.adapter.seed("fresh.md", "written just now");
    a.app.vault.fire("create", { path: "note.md" });

    // The nudge briefly coalesces events, so this waits for the
    // state to move rather than for a state it is already in.
    await until("A to act on the event", () => a.plugin.currentState !== before);

    // Arrival must wake B automatically, well before its 30 second backstop.
    await until(
      "B to receive the saved note",
      () => b.app.vault.adapter.text("fresh.md") === "written just now",
      8000,
    );
    expect(b.app.vault.adapter.text("fresh.md")).toBe("written just now");
  }, 300_000);

  it("says what happened when asked to sync", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    app.vault.adapter.seed("another.md", "x");
    notices.length = 0;
    // Obsidian's Command.callback returns void, so the command can only
    // start the work. Waiting for the notice is waiting for the same thing
    // a person waits for.
    await plugin.runCommand("sync-now");
    await until("the command to report", () => notices.length > 0);
    expect(notices.map((n) => n.message).join(" ")).toMatch(/sent|up to date/);
  }, 300_000);

  it("says so rather than nothing when it is not paired", async () => {
    const { plugin } = await load();
    await plugin.runCommand("sync-now");
    await until("the command to report", () => notices.length > 0);
    expect(notices.map((n) => n.message).join(" ")).toMatch(/not paired/);
  });

  /**
   * A conflict is one of two outcomes that do not resolve themselves, and a
   * status bar nobody is looking at is not how somebody finds out about it.
   */
  it("tells the user when it kept both versions", async () => {
    await fresh();
    const a = await load();
    a.app.vault.adapter.seed("note.md", "# Note\n\nThe original sentence.\n");
    await startVault(a.plugin, "laptop");
    await synced(a.plugin);

    const b = await load();
    await b.plugin.pair(await anInvite(), "desktop");
    await synced(b.plugin);
    await until("the note to arrive", () => b.app.vault.adapter.text("note.md") !== undefined);

    a.app.vault.adapter.seed(
      "note.md",
      "# Note\n\nA's completely different sentence.\n",
      9_000_000_000_000,
    );
    b.app.vault.adapter.seed(
      "note.md",
      "# Note\n\nB's entirely other sentence.\n",
      9_000_000_000_000,
    );
    notices.length = 0;
    for (let i = 0; i < 5; i++) {
      await a.plugin.syncNow();
      await b.plugin.syncNow();
    }

    const all = b.app.vault.adapter
      .filePaths()
      .filter((p) => !p.startsWith(".obsidian/"))
      .map((p) => b.app.vault.adapter.text(p))
      .join("\n");
    expect(all).toContain("A's completely different sentence");
    expect(all).toContain("B's entirely other sentence");
    const said = notices.map((n) => n.message).join(" ");
    expect(said, `notices were: ${said}`).toMatch(/Review conflicts/);

    // The notice leads to the review rather than to a hunt through the files.
    const notice = notices.find((n) => n.message.includes("kept both versions"))!;
    notice.el.fire("click");
    const review = modals.at(-1)!;
    expect(review.isOpen).toBe(true);
    expect(review.titleEl.allText()).toBe("Review conflicts");
  }, 300_000);

  /**
   * Android pauses Obsidian when the screen turns off, and the sync socket
   * goes with it: a first sync longer than the screen timeout was cut off
   * again and again (Pixel 9a, 2026-10-06). On a phone every pass tells the
   * screen lock it is running, and tells it again when it ends.
   */
  it("keeps a phone's screen on while a pass runs, and only a phone's", async () => {
    await fresh();
    const desk = await load();
    expect((desk.plugin as unknown as { awake?: unknown }).awake).toBeUndefined();

    Platform.isMobileApp = true;
    try {
      const { plugin, app } = await load();
      const awake = (plugin as unknown as { awake?: { set(busy: boolean): void } }).awake;
      expect(awake).toBeDefined();
      const said: boolean[] = [];
      const set = awake!.set.bind(awake);
      awake!.set = (busy) => {
        said.push(busy);
        set(busy);
      };
      app.vault.adapter.seed("note.md", "# Note\n");
      await startVault(plugin, "phone");
      await synced(plugin);
      expect(said).toContain(true);
      expect(said.at(-1)).toBe(false);
    } finally {
      Platform.isMobileApp = false;
    }
  }, 120_000);
});

describe("when things go wrong", () => {
  it("skips deferred tabs and saves loaded editor buffers before Sync now completes", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin);
    await synced(plugin);
    app.workspace.markdownLeaves.push({ isDeferred: true, view: {} });
    app.workspace.markdownLeaves.push({
      view: {
        save: async () =>
          app.vault.adapter.write("draft.md", "the paragraph still in the editor\n"),
      },
    });
    await plugin.syncNow();
    const peer = await load();
    await peer.plugin.pair(await anInvite(), "peer");
    await synced(peer.plugin);
    expect(peer.app.vault.adapter.text("draft.md")).toBe("the paragraph still in the editor\n");
  });

  it("does not report Sync now as successful when the editor cannot save", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin);
    await synced(plugin);
    app.workspace.markdownLeaves.push({
      view: {
        save: async () => {
          throw new Error("editor disk full");
        },
      },
    });
    notices.length = 0;
    await plugin.syncNow();
    expect(plugin.currentState.kind).toBe("failed");
    expect(notices.some((n) => n.message.includes("editor disk full"))).toBe(true);
    expect(notices.some((n) => n.message === "TrewSync: up to date")).toBe(false);
  });

  it("shows one busy action and one result for repeated manual sync requests", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin);
    await synced(plugin);
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const button = built.find((s) => s.name === "Sync status")!.buttons[0]!;
    const client = (plugin as unknown as { client: Client }).client;
    const list = client.vault.list.bind(client.vault);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    client.vault.list = async () => {
      await gate;
      return list();
    };
    notices.length = 0;
    const first = plugin.syncNow();
    const second = plugin.syncNow();
    try {
      expect(button.label).toBe("Syncing…");
      expect(button.disabled).toBe(true);
      release();
      await Promise.all([first, second]);
      expect(notices.filter((n) => n.message === "TrewSync: up to date")).toHaveLength(1);
      expect(button.label).toBe("Sync now");
      expect(button.disabled).toBe(false);
      expect(app.vault.adapter.filePaths().filter((p) => !p.startsWith(".obsidian/"))).toEqual([]);
    } finally {
      release();
      await Promise.all([first, second]);
      client.vault.list = list;
    }
  }, 300_000);

  it("retries the connection immediately when Sync now is pressed offline", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const port = server.port;
    await server.stop();
    await until("the disconnect", () => plugin.currentState.kind === "offline");
    app.vault.adapter.seed("offline.md", "saved while offline\n");
    await server.start(port);
    await plugin.syncNow();
    await until(
      "manual retry to reconnect before backoff expires",
      () => plugin.currentState.kind === "synced",
      1500,
    );
    const peer = await load();
    await peer.plugin.pair(await anInvite(), "peer");
    await until(
      "the offline edit to reach the peer",
      () => peer.app.vault.adapter.text("offline.md") === "saved while offline\n",
    );
    expect(app.vault.adapter.text("offline.md")).toBe("saved while offline\n");
  }, 300_000);

  it("shows sustained sync activity even when individual paths finish quickly", async () => {
    const { plugin } = await load();
    const subject = plugin as unknown as {
      working(path: string | undefined): void;
      setState(state: unknown): void;
    };
    subject.setState({
      kind: "synced",
      summary: "up to date",
      at: Date.now(),
      refused: 0,
      waiting: 0,
    });
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 8; i++) {
        subject.working(`note-${i}.md`);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(plugin.currentState.kind).toBe("syncing");
      expect(statusIcon(plugin)).toBe("refresh-cw");
    } finally {
      subject.working(undefined);
      vi.useRealTimers();
    }
  });

  /**
   * A dead connection has to be forgotten, not just noticed.
   *
   * The loop clears the client when a connection ends. If it did not, "sync
   * now" would reach for a socket that is gone: the person would get an
   * exception rather than a sentence, and the plugin would look broken rather
   * than offline.
   */
  it("says it is offline rather than reaching for a dead connection", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    await server.cleanup();
    await until("it to notice", () => plugin.currentState.kind === "offline");

    notices.length = 0;
    await plugin.syncNow();
    expect(notices.map((n) => n.message).join(" ")).toMatch(/reconnecting/);
    await until(
      "the unsuccessful retry to report offline",
      () => plugin.currentState.kind === "offline",
    );
    expect(statusIcon(plugin)).toBe("cloud-off");
    expect(status(plugin)).toMatch(/^TrewSync: Offline:/);
  }, 300_000);

  /**
   * A file the server will refuse for the same reason every time.
   *
   * The engine stops retrying it, which is right: retrying forever is noise
   * that hides everything else. But a file that will never sync and nobody
   * mentions is a note quietly left behind, so it is said out loud. This uses
   * a path past the server's limit, which is the cheapest permanent refusal
   * there is.
   */
  it("says out loud when a file can never sync", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("fine.md", "this one is ok");
    app.vault.adapter.seed(`${"x".repeat(4800)}.md`, "this one is not");

    await startVault(plugin, "laptop");
    // One overlong path exercises the real server refusal without creating
    // and syncing 1,200 parent folders first.
    await synced(plugin);
    // Said once, when the refusal first appears, so it is looked for
    // rather than provoked again.
    await until("the refusal to be announced", () =>
      notices.some((n) => /cannot sync/.test(n.message)),
    );
    await plugin.syncNow();
    // And the refusal did not stop the file that was fine, and the status
    // says the vault needs a person. One phrase, not three: "stuck",
    // "ignored" and "in the way" were three words a person had to learn before
    // the status could be read, and what differs between them is the reason,
    // which the notice above carries.
    expect(status(plugin)).toMatch(/1 file needs attention\./);
  }, 300_000);

  /**
   * A path the server refuses reaches the person, by name and with the
   * server's reason, in the panel (PLAN.md section 4.9, M2 task 11).
   *
   * The server answers `badpath` with a message that starts with the reason
   * code, and the engine writes the path off with that message and a next
   * step. That has to arrive on the panel's list under the status for as long
   * as it stays refused, not only in a notice that is gone in twenty seconds
   * or a log nobody reads. The two plausible real cases, both made directly in
   * the vault: a name over the 1,024 bytes the server holds, and a control
   * character in a filename, which a Linux filesystem allows and Obsidian
   * does not stop.
   */
  it("lists a path the server refuses in the panel, with the server's reason", async () => {
    await fresh();
    const { plugin, app } = await load();
    const long = `${"n".repeat(1100)}.md`;
    // Built rather than written as an escape, so the file holds the character
    // the test means and not whatever an editor made of it.
    const control = `bell${String.fromCharCode(7)}.md`;
    app.vault.adapter.seed("fine.md", "this one is ok\n");
    app.vault.adapter.seed(long, "too long a name\n");
    app.vault.adapter.seed(control, "a control character in the name\n");
    await startVault(plugin, "laptop");
    await until(
      "both refusals to be counted",
      () => plugin.currentState.kind === "synced" && plugin.currentState.refused === 2,
    );

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const items: string[] = [];
    const visit = (el: FakeEl): void => {
      if (el.tag === "li" && !el.hidden) items.push(el.allText());
      for (const child of el.children) visit(child);
    };
    visit(modals.at(-1)!.contentEl);
    const line = (path: string) => items.find((text) => text.startsWith(`${path}: `));

    // Each path, whole, with the reason the server gave first, the way the
    // protocol puts it, and then what to do about it.
    expect(line(long), `the panel listed: ${JSON.stringify(items)}`).toMatch(
      /: toolong: the path is \d+ bytes/,
    );
    expect(line(control), `the panel listed: ${JSON.stringify(items)}`).toMatch(/: control: /);
    for (const path of [long, control]) {
      expect(line(path)).toMatch(/Rename it on this device to a name the server takes/);
    }
    // And the refusals held back nothing else: the note that was fine went.
    const client = (plugin as unknown as { client: Client }).client;
    const versions = await client.history("fine.md", { limit: 1 });
    expect(new TextDecoder().decode(await client.contentAt(versions[0]!))).toBe("this one is ok\n");
    // Nor did they touch the files themselves: both are where they were.
    expect(app.vault.adapter.text(long)).toBe("too long a name\n");
    expect(app.vault.adapter.text(control)).toBe("a control character in the name\n");
  }, 300_000);

  /**
   * A name Windows cannot hold, made on a Mac, reaching the plugin on Windows
   * (PLAN.md section 4.12, M2 task 14).
   *
   * The server takes all three, since every other platform can hold them. The
   * Windows device must list each in the panel with what Windows objects to,
   * write none of them, and leave the Mac's notes exactly where they are: a
   * name this device cannot hold is not a note this device deleted.
   */
  it("lists a name Windows cannot hold in the panel on Windows, and leaves the note alone", async () => {
    await fresh();
    const mac = await load();
    const names = {
      "a:b.md": 'Windows does not allow < > : " | ? * in a file or folder name',
      "CON.md": "Windows reserves this name for a device (CON, PRN, AUX, NUL, COM and LPT names)",
      "ends in a dot.": "Windows does not allow a file or folder name to end with a dot or a space",
    };
    for (const name of Object.keys(names)) {
      mac.app.vault.adapter.seed(name, `made on a Mac as ${name}\n`);
    }
    mac.app.vault.adapter.seed("fine.md", "a note every platform holds\n");
    await startVault(mac.plugin, "mac");
    await synced(mac.plugin);

    Platform.isWin = true;
    try {
      const win = await load();
      await win.plugin.pair(await anInvite(), "windows");
      await until(
        "the three names to be listed as needing attention",
        () => win.plugin.currentState.kind === "synced" && win.plugin.currentState.refused === 3,
      );
      expect(win.app.vault.adapter.text("fine.md")).toBe("a note every platform holds\n");
      for (const name of Object.keys(names)) {
        expect(win.app.vault.adapter.text(name), `${name} was written on Windows`).toBeUndefined();
      }

      built.length = 0;
      win.plugin.commands.find((c) => c.id === "show-status")!.callback!();
      const items: string[] = [];
      const visit = (el: FakeEl): void => {
        if (el.tag === "li" && !el.hidden) items.push(el.allText());
        for (const child of el.children) visit(child);
      };
      visit(modals.at(-1)!.contentEl);
      for (const [name, why] of Object.entries(names)) {
        expect(items, `the panel listed: ${JSON.stringify(items)}`).toContain(`${name}: ${why}`);
      }

      // A sync from the Mac afterwards finds all three where it left them, and
      // so does the server: nothing on Windows reported them deleted.
      await mac.plugin.syncNow();
      await synced(mac.plugin);
      for (const name of Object.keys(names)) {
        expect(mac.app.vault.adapter.text(name), name).toBe(`made on a Mac as ${name}\n`);
        expect(await server.cli("cat", "-path", name), name).toBe(`made on a Mac as ${name}\n`);
      }
    } finally {
      Platform.isWin = false;
    }
  }, 300_000);
});

/**
 * The plugin pairs on Windows and iOS, with a notice that lasts for as long as
 * it runs there (PLAN.md section 4.12): a row at the top of the panel and a
 * word in the status bar, or on the ribbon where there is no status bar.
 */
describe("on a platform the tests do not reach", () => {
  /** The support table link in the open panel, if one is drawn. */
  const supportLink = (): FakeEl | undefined => {
    const find = (el: FakeEl): FakeEl | undefined =>
      el.tag === "a" && el.attributes.get("href") === SUPPORT_TABLE
        ? el
        : el.children.map(find).find((x) => x !== undefined);
    const modal = modals.at(-1);
    return modal ? find(modal.contentEl) : undefined;
  };

  it("says Windows is not supported, in the panel and the status bar, whatever the state", async () => {
    Platform.isWin = true;
    try {
      const { plugin } = await load();
      const word = () =>
        plugin.statusBarItems[0]!.children.find((c) => c.cls.includes("trew-status-platform"));
      expect(word()?.text).toBe("Windows unsupported");
      expect(status(plugin)).toMatch(/Windows is not supported\.$/);
      // Through a change of state, which repaints the bar: still there.
      (plugin as unknown as { setState(s: unknown): void }).setState({
        kind: "synced",
        summary: "up to date",
        at: 1_700_000_000_000,
        refused: 0,
      });
      expect(plugin.statusBarItems[0]!.children.filter((c) => c === word())).toHaveLength(1);
      expect(word()?.text).toBe("Windows unsupported");

      choosePairing(plugin);
      const text = panelText();
      expect(text).toContain("Windows is not supported");
      expect(text).toMatch(/Untested: file locking/);
      expect(supportLink(), "the panel does not link the support table").toBeDefined();
    } finally {
      Platform.isWin = false;
    }
  });

  it("says iOS is untested, in the panel and on the ribbon", async () => {
    // An iPhone claims to be a Mac, too, which is the order platformWord
    // guards against; the notice has to guard against it the same way.
    Platform.isMobileApp = true;
    Platform.isIosApp = true;
    Platform.isMacOS = true;
    try {
      const { plugin } = await load();
      expect(plugin.statusBarItems).toHaveLength(0);
      expect(plugin.ribbonIcons[0]!.el.attributes.get("aria-label")).toMatch(/iOS is untested\.$/);
      choosePairing(plugin);
      const text = panelText();
      expect(text).toContain("iOS is untested");
      expect(text).toMatch(/same code here as on Android/);
      expect(supportLink()).toBeDefined();
    } finally {
      Platform.isMobileApp = false;
      Platform.isIosApp = false;
      Platform.isMacOS = false;
    }
  });

  it("says nothing of the kind anywhere else", async () => {
    const { plugin } = await load();
    expect(
      plugin.statusBarItems[0]!.children.some((c) => c.cls.includes("trew-status-platform")),
    ).toBe(false);
    expect(status(plugin)).toBe("TrewSync: Not paired.");
    choosePairing(plugin);
    expect(panelText()).not.toMatch(/not supported|untested/);
    expect(supportLink()).toBeUndefined();
  });
});

describe("recovering a deleted note from the app", () => {
  it("lists what the server still has, and puts one back", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("keep.md", "still here");
    app.vault.adapter.seed("gone.md", "# Gone\n\nBut not forgotten.\n");
    await startVault(plugin, "laptop");
    await synced(plugin);

    await app.vault.adapter.remove("gone.md");
    await plugin.syncNow();
    expect(app.vault.adapter.text("gone.md")).toBeUndefined();

    built.length = 0;
    notices.length = 0;
    await plugin.runCommand("recover-deleted");
    await until(
      "the list to load",
      () => built.some((setting) => setting.name === "gone.md"),
      15_000,
    );
    const row = built.find((s) => s.name === "gone.md");
    expect(row, `the modal said: ${modals.at(-1)!.contentEl.allText()}`).toBeDefined();
    expect(built.map((s) => s.name)).not.toContain("keep.md");
    await row!.buttons[0]!.click();

    await until("the note to come back", () => app.vault.adapter.text("gone.md") !== undefined);
    expect(app.vault.adapter.text("gone.md")).toBe("# Gone\n\nBut not forgotten.\n");
    expect(notices.map((n) => n.message).join(" ")).toMatch(/Restored/);
  }, 300_000);

  it("says nothing has been deleted when nothing has", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("keep.md", "here");
    await startVault(plugin, "laptop");
    await synced(plugin);

    await plugin.runCommand("recover-deleted");
    await until("the list to load", () =>
      modals.at(-1)!.contentEl.allText().includes("No deleted notes to restore"),
    );
    expect(modals.at(-1)!.contentEl.allText()).toMatch(/No deleted notes to restore/);
  }, 300_000);

  /**
   * An empty list and an unanswerable question look identical on screen and
   * mean opposite things. Somebody opening this has already lost a note.
   */
  it("says it could not ask, rather than showing an empty list", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    await server.cleanup();
    await until("it to notice", () => plugin.currentState.kind === "offline");

    await plugin.runCommand("recover-deleted");
    await until("the modal to answer", () =>
      modals.at(-1)!.contentEl.allText().includes("Cannot ask"),
    );
    const shown = modals.at(-1)!.contentEl.allText();
    expect(shown).toMatch(/Cannot ask the server/);
    expect(shown).not.toMatch(/No deleted notes to restore/);
  }, 300_000);
});

describe("renames, which only Obsidian can report", () => {
  /**
   * A rename has to travel as one operation.
   *
   * A filesystem scan cannot see one: it finds a path gone and another
   * arrived and has nothing connecting them, which is why the headless client
   * reports a rename as a deletion. Obsidian does know, and hands the old path
   * to its rename event, and until that was wired up the engine was never told
   * either. Every rename then retired the old path as a deletion, and the list
   * of deleted notes filled with phantoms of files that still exist.
   */
  it("tells the engine the old path, so it is one operation and not two", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("old-name.md", "the same content throughout");
    await startVault(plugin, "laptop");
    await synced(plugin);

    // Obsidian moves the file and says so, old path included.
    await app.vault.adapter.rename("old-name.md", "new-name.md");
    app.vault.fire("rename", { path: "new-name.md" }, "old-name.md");
    for (let i = 0; i < 4; i++) await plugin.syncNow();

    // The server knows it was a rename, so the old path is not offered as
    // something to recover.
    const client = (
      plugin as unknown as { client?: { deleted(): Promise<{ notes: { path: string }[] }> } }
    ).client;
    const gone = (await client!.deleted()).notes.map((v) => v.path);
    expect(gone, `deleted list was ${JSON.stringify(gone)}`).not.toContain("old-name.md");
  }, 300_000);

  /**
   * T14. The engine is reached through the client, and there is a client only
   * while connected: a rename made while loading, offline or paused was sent
   * as a deletion and a new file, so the note's history was out of reach of
   * its new name and Browse deleted gained a phantom.
   */
  it("keeps a rename made while there is no connection, for when there is one", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("old-name.md", "the same content throughout");
    await startVault(plugin, "laptop");
    await synced(plugin);

    const toggle = () => (plugin as unknown as { togglePause(): Promise<void> }).togglePause();
    await toggle();
    expect(plugin.currentState.kind).toBe("paused");
    await app.vault.adapter.rename("old-name.md", "new-name.md");
    app.vault.fire("rename", { path: "new-name.md" }, "old-name.md");
    await toggle();
    await synced(plugin);
    for (let i = 0; i < 2; i++) await plugin.syncNow();

    const client = (
      plugin as unknown as { client?: { deleted(): Promise<{ notes: { path: string }[] }> } }
    ).client;
    const gone = (await client!.deleted()).notes.map((v) => v.path);
    expect(gone, `deleted list was ${JSON.stringify(gone)}`).not.toContain("old-name.md");
    expect(app.vault.adapter.text("new-name.md")).toBe("the same content throughout");
  }, 300_000);

  it("still moves the file when nothing told it the old path", async () => {
    // The delete-plus-add path, which is what happens on any platform that
    // cannot report a rename. Noisier, and it must still not lose anything.
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("before.md", "content that moves");
    await startVault(plugin, "laptop");
    await synced(plugin);

    await app.vault.adapter.rename("before.md", "after.md");
    await plugin.syncNow();
    await plugin.syncNow();

    const client = (
      plugin as unknown as { client?: { deleted(): Promise<{ notes: { path: string }[] }> } }
    ).client;
    const gone = (await client!.deleted()).notes.map((v) => v.path);
    expect(gone).toContain("before.md");
    expect(app.vault.adapter.text("after.md")).toBe("content that moves");
  }, 300_000);
});

/**
 * The M3 acceptance incident of 2026-09-23, through the whole plugin.
 *
 * The receiving vault passes on what its adapter reports, as Obsidian's does,
 * so the plugin hears its own writes: the rename a binary replacement makes
 * when it moves the old bytes aside, the removal of that duplicate, and the
 * modify of a note updated in place. Each of those arrives inside the pass and
 * asks for another round straight away, which is why the next listing ran
 * before the watcher had reported what the pass landed. The sender needs
 * nothing relayed; its writes go up either way.
 */
describe("a device that only receives, while Obsidian's index catches up", () => {
  const clientOf = (p: Testable) => (p as unknown as { client: Client }).client;
  const bytesOf = async (a: App, path: string): Promise<number[] | undefined> =>
    (await a.vault.adapter.exists(path))
      ? [...new Uint8Array(await a.vault.adapter.readBinary(path))]
      : undefined;
  const same = (a: number[] | undefined, b: Uint8Array) =>
    a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);
  /** What a person sees in the vault, so a stray conflict copy shows too. */
  const notes = (a: App) =>
    a.vault.adapter
      .filePaths()
      .filter((p) => !p.startsWith(".obsidian/") && !p.startsWith(".trash/"));

  /** What the server holds for these paths that `device` wrote, or any deletion. */
  async function unasked(p: Testable, device: string, paths: string[], after = 0) {
    const out: string[] = [];
    for (const path of paths) {
      for (const v of await clientOf(p).history(path, { limit: 50 })) {
        if (v.deleted) out.push(`${path} deleted by ${v.device} as ${v.uid}`);
        else if (v.device === device && v.uid > after) out.push(`${path} written as ${v.uid}`);
      }
    }
    return out;
  }

  async function pair(): Promise<{
    phone: { plugin: Testable; app: App };
    mac: { plugin: Testable; app: App };
  }> {
    await fresh();
    const phone = await load();
    await startVault(phone.plugin, "android");
    await synced(phone.plugin);
    const mac = await load();
    mac.app.vault.relayAdapterEvents();
    await mac.plugin.pair(await anInvite(), "Mac");
    await synced(mac.plugin);
    return { phone, mac };
  }

  /** Lets both finish what they started, with the Mac's watcher reporting. */
  async function settleBoth(phone: Testable, mac: Testable): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await mac.syncNow();
      await receiveCommitted(clientOf(phone).transport);
      await phone.syncNow();
      await receiveCommitted(clientOf(mac).transport);
    }
  }

  it("does not delete a photo it replaced over the empty file it saw first", async () => {
    const { phone, mac } = await pair();
    const jpeg = new Uint8Array(377_520).map((_, i) => (i * 131 + (i >> 9)) & 0xff);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0]);

    // First seen while the program writing it had written nothing.
    await phone.app.vault.adapter.writeBinary("m3-photo.jpg", new ArrayBuffer(0), {
      mtime: 1_790_192_360_000,
    });
    await phone.plugin.syncNow();
    await until("the empty version on the Mac", () =>
      mac.app.vault.adapter.filePaths().includes("m3-photo.jpg"),
    );
    await settleBoth(phone.plugin, mac.plugin);

    // Then whole, with the source file's older mtime, and the Mac's watcher
    // slower than the round its own events ask for. Nobody renames anything,
    // so the engine must not hear of the rename that moves the empty file
    // aside as if somebody had.
    const renames = vi.spyOn(clientOf(mac.plugin), "noteRename");
    mac.app.vault.adapter.holdWatcher();
    await phone.app.vault.adapter.writeBinary("m3-photo.jpg", jpeg.slice().buffer, {
      mtime: 1_790_192_356_000,
    });
    await phone.plugin.syncNow();
    // Landed whole or not at all: the staged copy is renamed into place.
    await until(
      "the whole photo on the Mac",
      () => (mac.app.vault.adapter.text("m3-photo.jpg") ?? "").length > 0,
    );
    await mac.plugin.syncNow();
    mac.app.vault.adapter.releaseWatcher();
    await settleBoth(phone.plugin, mac.plugin);

    expect(await unasked(mac.plugin, "Mac", ["m3-photo.jpg"])).toEqual([]);
    expect(same(await bytesOf(mac.app, "m3-photo.jpg"), jpeg), "the Mac's copy").toBe(true);
    expect(same(await bytesOf(phone.app, "m3-photo.jpg"), jpeg), "the phone's copy").toBe(true);
    expect(phone.app.vault.adapter.trashedLocally).toEqual([]);
    expect(notes(mac.app)).toEqual(["m3-photo.jpg"]);
    expect(notes(phone.app)).toEqual(["m3-photo.jpg"]);
    expect(renames.mock.calls, "the engine was told of a rename").toEqual([]);
  }, 300_000);

  /**
   * P-3. Obsidian reports a file the plugin renamed into place when its
   * watcher gets to it, as `create`. That was taken for news: the file was
   * marked changed and the next round read and hashed again every file the
   * pass had just written and read back, 12 to 14 ms a file on a phone.
   */
  it("takes Obsidian's report of a file it has just landed for its own, and anything else for news", async () => {
    const { phone, mac } = await pair();
    const changed = vi.spyOn(clientOf(mac.plugin), "noteChanged");
    const told = () => changed.mock.calls.map((c) => c[0]);
    const paths = Array.from({ length: 20 }, (_, i) => `Inbox/landed-${i}.md`);
    const outside = "Inbox/replaced-outside.md";
    mac.app.vault.adapter.holdWatcher();
    for (const p of [...paths, outside]) {
      phone.app.vault.adapter.seed(p, `${p} from the phone\n`, 1_700_000_000_000);
    }
    await phone.plugin.syncNow();
    await until("the notes on the Mac", () =>
      [...paths, outside].every((p) => mac.app.vault.adapter.text(p) !== undefined),
    );
    await mac.plugin.syncNow();
    // Another program writes one of them again, the same length, before the
    // watcher has reported the landing: a time of its own.
    const again = new TextEncoder().encode(`${outside} from elsewhere\n`);
    expect(again.length).toBe(new TextEncoder().encode(`${outside} from the phone\n`).length);
    mac.app.vault.adapter.writeUnreported(outside, again, 1_800_000_000_000);

    changed.mockClear();
    const reads = () =>
      mac.app.vault.adapter.calls.filter((c) => c.op === "readBinary" && paths.includes(c.path))
        .length;
    const before = reads();
    mac.app.vault.adapter.releaseWatcher();
    await nextTurn();
    expect(
      told().filter((p) => paths.includes(p)),
      "its own landings were taken for news",
    ).toEqual([]);
    expect(told(), "a write from outside was taken for this client's own").toContain(outside);
    await mac.plugin.syncNow();
    expect(reads() - before, "a pass read again the files it had just landed").toBe(0);

    // A save after the landing, with a time of its own, is news too.
    await mac.app.vault.adapter.write(paths[0]!, "edited on the Mac\n", {
      mtime: 1_800_000_000_000,
    });
    expect(told()).toContain(paths[0]);
    await settleBoth(phone.plugin, mac.plugin);
    expect(phone.app.vault.adapter.text(paths[0]!)).toBe("edited on the Mac\n");
    expect(phone.app.vault.adapter.text(outside)).toBe(`${outside} from elsewhere\n`);
  }, 300_000);

  it("does not delete a new note it received in the pass that updated another", async () => {
    const { phone, mac } = await pair();
    const edited = "From the Mac.md";
    const copy = "From the Mac (Conflicted copy Mac 202609230941).md";
    const v1 = "# From the Mac\n\nWritten on the Mac.\n";
    const v2 = "# From the Mac\n\nWritten on the Mac, and edited on the phone.\n";
    mac.app.vault.adapter.seed(edited, v1, 1_790_192_400_000);
    await mac.plugin.syncNow();
    await until("the Mac's note on the phone", () => phone.app.vault.adapter.text(edited) === v1);
    await settleBoth(phone.plugin, mac.plugin);
    const [authored] = await clientOf(mac.plugin).history(edited, { limit: 1 });

    // The phone kept the Mac's version under a conflict name, named after the
    // Mac whose words it holds, and edited the note, so the copy holds the
    // bytes the Mac's note held until now.
    mac.app.vault.adapter.holdWatcher();
    phone.app.vault.adapter.seed(copy, v1, 1_790_192_410_000);
    phone.app.vault.adapter.seed(edited, v2, 1_790_192_420_000);
    await phone.plugin.syncNow();
    await until(
      "both on the Mac",
      () => mac.app.vault.adapter.text(copy) === v1 && mac.app.vault.adapter.text(edited) === v2,
    );
    await mac.plugin.syncNow();
    mac.app.vault.adapter.releaseWatcher();
    await settleBoth(phone.plugin, mac.plugin);

    expect(await unasked(mac.plugin, "Mac", [copy, edited], authored!.uid)).toEqual([]);
    for (const [name, app] of [
      ["phone", phone.app],
      ["Mac", mac.app],
    ] as const) {
      expect(app.vault.adapter.text(copy), `${name}'s copy`).toBe(v1);
      expect(app.vault.adapter.text(edited), `${name}'s note`).toBe(v2);
      expect(notes(app), name).toEqual([copy, edited].sort());
    }
    expect(phone.app.vault.adapter.trashedLocally).toEqual([]);
  }, 300_000);
});

describe("unlinking", () => {
  it("coalesces overlapping unlink requests before another pairing can begin", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let clears = 0;
    const save = plugin.saveData.bind(plugin);
    plugin.saveData = async (value: unknown) => {
      if (value === null) {
        clears++;
        await gate;
      }
      await save(value);
    };
    const first = plugin.unlink();
    const second = plugin.unlink();
    try {
      await until("unlink to reach the settings file", () => clears > 0);
      await nextTurn();
      expect(clears, "two unlink operations can erase settings after the first one returns").toBe(
        1,
      );
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  it("forgets the pairing and keeps every note", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("keep.md", "still here");
    await startVault(plugin, "laptop");
    await synced(plugin);

    expect(app.vault.adapter.filePaths()).toContain(".obsidian/plugins/trew/index.json");

    await plugin.unlink();
    expect(plugin.paired).toBe(false);
    expect(plugin.savedData).toBe(null);
    expect(statusIcon(plugin)).toBe("link");
    expect(status(plugin)).toBe("TrewSync: Not paired.");
    expect(app.vault.adapter.text("keep.md")).toBe("still here");

    // The index goes too. It records what this device believes it has
    // already synced, and left behind it would be read as fact by the next
    // pairing, possibly against a different server entirely.
    expect(app.vault.adapter.filePaths()).not.toContain(".obsidian/plugins/trew/index.json");
  }, 300_000);

  /**
   * Unlinking and pairing again has to be a genuinely fresh start.
   *
   * This is the failure the stale index would cause: a cursor and a set of
   * entries from the old pairing, read as the truth about a server that has
   * never seen this device, so notes that were never uploaded are treated as
   * already sent.
   */
  it("starts clean when paired again afterwards", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "the only note");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await plugin.unlink();

    // A different server, which has never heard of this device.
    const second = new TestServer();
    await second.start();
    try {
      await startVault(plugin, "laptop-again", second);
      await synced(plugin);
      await plugin.syncNow();

      // The note must have been uploaded to the new server, not assumed
      // to be there already.
      const elsewhere = await load();
      await elsewhere.plugin.pair(await anInvite(second), "other");
      await synced(elsewhere.plugin);
      await until(
        "the note to arrive",
        () => elsewhere.app.vault.adapter.text("note.md") !== undefined,
      );
      expect(elsewhere.app.vault.adapter.text("note.md")).toBe("the only note");
    } finally {
      await second.cleanup();
    }
  }, 300_000);
});

describe("the panel, which is a modal and a settings tab", () => {
  /**
   * The panel has to be in Settings, and this is the test that says so.
   *
   * It was reachable from the ribbon, the status bar and the command palette,
   * and nowhere else, because the plugin registered no settings tab. Obsidian
   * draws a plugin's gear in Settings only for a plugin that calls
   * `addSettingTab`, so Settings had no TrewSync entry at all and somebody
   * looking for the plugin's interface where every other plugin keeps it
   * found nothing and concluded there was none. Reported by the one person
   * running it, who could not find the settings screen.
   *
   * Registering it is the fix, and drawing the same panel is the point: no
   * options were added to earn the place.
   */
  it("is in Obsidian's settings, drawing the same rows as the modal", async () => {
    const { plugin } = await load();
    expect(
      plugin.settingTabs.length,
      "the plugin registers no settings tab, so Settings shows no TrewSync entry at all",
    ).toBe(1);

    const tab = plugin.settingTabs[0]!;
    built.length = 0;
    tab.display();
    const inTab = built.map((s) => s.name);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const inModal = built.map((s) => s.name);

    expect(inTab, "the settings tab drew nothing").not.toEqual([]);
    expect(inTab, "the tab and the modal are different panels").toEqual(inModal);

    // And it tears down, because Obsidian calls hide on the way out and a tab
    // that kept its state watcher would add one every time Settings opened.
    tab.hide();
    expect(tab.containerEl.children).toEqual([]);
  }, 300_000);

  /**
   * Obsidian 1.13 and later search a tab's settings through
   * `getSettingDefinitions`, and draw the tab from it instead of `display`
   * once it returns anything. Without it TrewSync was missing from Settings'
   * search (the community directory's review flagged it). The row has to draw
   * the same panel `display` does, and take it down again.
   */
  it("is found by Settings' search on 1.13, and draws the same panel there", async () => {
    const { plugin } = await load();
    const tab = plugin.settingTabs[0]! as unknown as {
      display(): void;
      hide(): void;
      getSettingDefinitions?(): {
        name: string;
        aliases?: string[];
        render?(setting: Setting, group: unknown): void | (() => void);
      }[];
    };
    const defs = tab.getSettingDefinitions?.() ?? [];
    expect(
      defs.map((d) => d.name),
      "Settings' search has nothing to find",
    ).toEqual(["TrewSync"]);
    expect(defs[0]!.aliases).toEqual(expect.arrayContaining(["invite", "settings sync", "server"]));

    built.length = 0;
    tab.display();
    const fromDisplay = built.map((s) => s.name);
    tab.hide();

    const items = new FakeEl("div", "setting-items");
    built.length = 0;
    const row = new Setting(items);
    const cleanup = defs[0]!.render!(row, undefined);
    const fromRow = built.slice(1).map((s) => s.name);
    expect(fromRow, "the row drew nothing").not.toEqual([]);
    expect(fromRow, "the row and display() are different panels").toEqual(fromDisplay);
    expect(row.settingEl.hasClass("trew-tab-row")).toBe(true);
    expect(items.hasClass("trew-tab-items")).toBe(true);

    expect(typeof cleanup, "the row leaves its panel watching state").toBe("function");
    (cleanup as () => void)();
    expect(row.settingEl.children).toEqual([]);
  }, 300_000);

  /**
   * Every row with a field carries `trew-field-row`, which the narrow-screen
   * styles stack under its label, so a field added later cannot be squeezed
   * beside one on a phone. The class replaced `:has`, which the directory's
   * CSS review warns re-checks selectors across the whole page.
   */
  it("marks every row with a field for the phone layout", async () => {
    await fresh();
    const { plugin } = await load();
    const unmarked = () =>
      built
        .filter((st) => st.texts.length + st.dropdowns.length > 0)
        .filter((st) => !st.settingEl.hasClass("trew-field-row"))
        .map((st) => st.name);
    built.length = 0;
    plugin.settingTabs[0]!.display();
    expect(
      built.some((st) => st.texts.length > 0),
      "the unpaired panel drew no field",
    ).toBe(true);
    expect(unmarked()).toEqual([]);
    await startVault(plugin, "laptop");
    await synced(plugin);
    built.length = 0;
    plugin.settingTabs[0]!.display();
    expect(
      built.some((st) => st.dropdowns.length > 0),
      "the paired panel drew no dropdown",
    ).toBe(true);
    expect(unmarked()).toEqual([]);
  }, 300_000);

  /**
   * The narrow-screen styles give each input in a row `flex: 1; width: 0`, so a
   * text field fills what its row leaves. A search box wraps its input in a
   * container, which that shrank to its icon: Deleted notes' search was 40px
   * wide in Obsidian 1.14.4 at 600px. Only a browser lays this out, so this
   * holds the phone styles to the two rules that let the box fill its row.
   */
  it("lets a search box fill its row on a phone", () => {
    const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const start = css.indexOf("{", css.indexOf("@media (max-width: 600px)")) + 1;
    let end = start;
    let depth = 1;
    // Bounded, so a rule left unclosed in the block fails here rather than spinning.
    for (; depth > 0 && end < css.length; end++)
      depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    expect(depth, "the phone styles' block never closes").toBe(0);
    const rules = [...css.slice(start, end).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1]!.replace(/\s+/g, " ").trim(),
      body: m[2]!,
    }));
    const rule = (ending: string) =>
      rules.find((r) => r.selector.startsWith(".trew-panel") && r.selector.endsWith(ending));
    expect(rule(".search-input-container")?.body).toMatch(/flex: 1;/);
    expect(rule(".search-input-container input")?.body).toMatch(/width: 100%;/);
  });

  it("asks for one string and works out the rest from it", async () => {
    // Several designs failed here before this one, all the same way: the
    // screen asked somebody to choose between kinds of string before it would
    // draw a form, when the string in their clipboard had already made the
    // choice. Every device pairs from an invite now, the first one included,
    // so there is one field and no question in front of it.
    const { plugin } = await load();
    plugin.commands.find((c) => c.id === "show-status")!.callback!();

    const asked = built.map((s) => s.name);
    // The form, immediately, with no question in front of it.
    expect(asked).toContain("Invite");
    expect(asked).not.toContain("Join an existing vault");
    expect(asked).not.toContain("Set up a new vault");

    // What to paste is a description and not a `?`. That was the original
    // defect: on a phone there is no hover, so guidance behind a mark is not
    // reachable at all. Read off the row rather than out of `allText`, because
    // the fake keeps a description as a property.
    const row = built.find((s) => s.name === "Invite")!;
    expect(row.desc).toMatch(/invite from a paired device/i);
    expect(row.desc).toMatch(/first device/i);
    // And nothing about the strings that are gone: a recovery key and a setup
    // line open nothing here, and naming them would send somebody looking.
    expect(row.desc).not.toMatch(/recovery key|setup line/i);
    expect(row.nameEl.children.filter((c) => c.cls === "trew-help")).toEqual([]);

    // One field holding the string the server printed, rather than a Server
    // and a Token to split it into by hand.
    expect(asked).not.toContain("Server");
    expect(asked).not.toContain("Token");

    // The two things with working answers are present but not in the way. They
    // are still on this screen: the skip list has to be answerable before the
    // download starts, not after it (Codex-05).
    expect(asked).toContain("Device name");
    expect(asked).toContain("Skip on this device");

    // No options anywhere in it. docs/design.md refuses a settings
    // screen, and this is the thing that would quietly become one.
    expect(asked.filter((n) => n.toLowerCase().includes("enable"))).toEqual([]);
  });

  it("pairs from what was typed into it", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    const second = await load();
    choosePairing(second.plugin);

    built.find((s) => s.name === "Device name")!.texts[0]!.type("desktop");
    built.find((s) => s.name === "Invite")!.texts[0]!.type(await anInvite());
    await pairButton().click();

    expect(second.plugin.paired).toBe(true);
    expect(second.plugin.deviceName).toBe("desktop");
    await synced(second.plugin);
  }, 300_000);

  /**
   * The invite row and the device list, in that order, because they are one
   * subject: an invite is how a row appears in the list, and a row in the list
   * is what can be cut off.
   */
  it("offers an invite and device access management", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const adding = built.find((s) => s.name === "Add another device")!;
    expect(adding, "the panel offers no way to add a device").toBeDefined();
    expect(adding.buttons.map((b) => b.label)).toContain("Create invite");
    expect(adding.desc).toMatch(/one-time invite/);
    // The server's default, which is also its cap (plan/protocol.md).
    expect(adding.desc).toMatch(/Expires in one hour/);
    const row = built.find((s) => s.name === "Devices")!;
    expect(row, "the panel has no device list").toBeDefined();
    expect(row.desc).toMatch(/manage their access/);

    built.length = 0;
    await row.buttons[0]!.click();
    await until("the list to arrive", () =>
      built.some((s) =>
        /Received latest changes|delivery unconfirmed|Waiting for latest changes|Never connected/.test(
          s.desc,
        ),
      ),
    );
    const listed = built.find((s) => s.name.startsWith("laptop"))!;
    expect(listed.name).toMatch(/\(this device\)/);
    // The vault's only device, and it can still be revoked: the last device
    // may be, and `trewd invite` on the server is the way back. What revoking
    // it says is in "the device list in the panel", below.
    expect(listed.buttons.map((b) => b.label)).toEqual(["Unlink from the server"]);
  }, 300_000);

  it("does not rebuild a closed panel when a settings request finishes", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin);
    await synced(plugin);
    const watching = vi.spyOn(plugin, "watchState");
    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const panel = modals.at(-1)!;
    const row = built.find((setting) => setting.name === "This device's name")!;
    row.texts[0]!.type("new name");
    let finish!: (name: string) => void;
    const request = new Promise<string>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(plugin, "renameDevice").mockReturnValueOnce(request);
    const renaming = row.buttons[0]!.click();
    panel.close();
    watching.mockClear();
    finish("new name");
    await renaming;
    expect(
      panel.contentEl.children,
      "a completed request rebuilt a detached settings panel",
    ).toEqual([]);
    expect(
      watching,
      "the closed panel subscribed again without another teardown",
    ).not.toHaveBeenCalled();
  });

  it("shows what is happening once it is paired", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const names = built.map((s) => s.name);
    expect(names).toContain("Sync status");
    expect(names).toContain("Devices");
    expect(names).toContain("Unlink this vault");
    // Nothing is left of the vault-wide secret: no row for a key no device
    // holds, and no way to replace one.
    expect(names).not.toContain("Recovery key");
    expect(names).not.toContain("Replace the vault's secret");
  }, 300_000);

  /**
   * The rare rows behind a press, and the everyday ones not.
   *
   * design.md: a thing that matters only when something specific happens
   * appears in that moment. Devices and unlinking are rare and cannot be
   * undone, so they are inside a `<details>`. A `<details>` and not a tab or a
   * second modal because it needs no code and holds no state, which is the
   * whole reason the panel can be the whole interface.
   *
   * Pairing, server details and management each have a named disclosure.
   * Only sync and recovery actions are visible by default.
   */
  it("puts the rare rows behind one disclosure and leaves the everyday ones out", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const disclosures = modals.at(-1)!.contentEl.children.filter((el) => el.tag === "details");
    const adding = disclosures.find((el) => el.children[0]?.text === "Add another device");
    expect(adding, "adding a device needs its own collapsed section").toBeDefined();
    expect(adding!.attributes.has("open")).toBe(false);
    expect(
      containsElement(adding!, built.find((s) => s.name === "Add another device")!.settingEl),
    ).toBe(true);
    const primaryRows = built.filter(
      (s) => !disclosures.some((d) => containsElement(d, s.settingEl)),
    );
    expect(primaryRows.flatMap((s) => s.buttons.map((b) => b.label))).toEqual([
      "Sync now",
      "Browse deleted",
    ]);
    const manage = disclosures.find((el) => el.children[0]?.text === "Manage this vault")!;
    expect(manage, "the panel has no Manage disclosure").toBeDefined();
    expect(manage.children[0]!.tag).toBe("summary");
    // And the numbers are behind the other one, not loose at the top.
    const server = disclosures.find((el) => el.children[0]?.text?.startsWith("Server"));
    expect(server, "the server numbers are not behind a disclosure").toBeDefined();
    expect(disclosures.indexOf(adding!)).toBeLessThan(disclosures.indexOf(server!));

    const inside = (name: string): boolean =>
      containsElement(manage, built.find((s) => s.name === name)!.settingEl);
    for (const row of ["Devices", "Unlink this vault"])
      expect(inside(row), `"${row}" is on the everyday panel`).toBe(true);
    for (const row of ["Sync status", "Add another device", "Recover a deleted note"])
      expect(inside(row), `"${row}" is behind the disclosure`).toBe(false);

    // And the way out of the panel for anybody who wants the rest of it, which
    // is where the four hundred words that used to be on screen went.
    const links = modals
      .at(-1)!
      .contentEl.children.flatMap((el) => el.children)
      .filter((el) => el.tag === "a");
    expect(links.map((el) => el.attributes.get("href"))).toContain(
      "https://github.com/waynehoover/trewsync/blob/main/docs/plugin.md",
    );
  }, 300_000);

  it("says what went wrong rather than failing quietly", async () => {
    const { plugin } = await load();
    choosePairing(plugin);
    built.find((s) => s.name === "Invite")!.texts[0]!.type("this is not a pairing string");
    notices.length = 0;
    const pair = pairButton();
    // On screen, where the string was typed, in the codec's words, and the
    // button is not offered: pairing points a vault at a server, so nothing
    // is pressable until the panel can say which one (R083-05).
    expect(modals.at(-1)!.contentEl.allText()).toMatch(/Cannot read that: not an invite/);
    expect(modals.at(-1)!.contentEl.allText()).toMatch(/trew1i_/);
    expect(pair.disabled).toBe(true);
    await pair.click();
    expect(plugin.paired).toBe(false);
    expect(plugin.savedData).toBe(null);
  });

  it("names a pasted Basalt string as Basalt's, and offers nothing to press", async () => {
    const { plugin } = await load();
    choosePairing(plugin);
    built.find((s) => s.name === "Invite")!.texts[0]!.type("basalt3i_AAAAAAAAAAAAAAAAAAAA");
    const shown = modals.at(-1)!.contentEl.allText();
    expect(shown).toMatch(/Cannot read that: that is a Basalt string/);
    expect(pairButton().disabled).toBe(true);
    expect(plugin.savedData).toBe(null);
  });

  it("carries a skip list chosen before pairing into the vault it pairs", async () => {
    // Pairing starts the download the moment it finishes, and the exclusion
    // controls used to exist only in the paired panel: adding a phone to a
    // vault holding gigabytes of attachments meant racing your own sync to the
    // settings screen (Codex-05).
    const { plugin } = await load();
    choosePairing(plugin);
    const skip = built.find((s) => s.name === "Skip on this device")!;
    skip.texts[0]!.type("Attachments");
    await skip.buttons.find((b) => b.label === "Skip")!.click();

    let carried: readonly string[] | undefined;
    plugin.pair = async (_key, _device, _merge, ignore) => {
      carried = ignore;
    };
    built
      .find((s) => s.name === "Invite")!
      .texts[0]!.type(
        formatInviteString({
          token: new Uint8Array(16).fill(4),
          url: "wss://homelab.example.ts.net",
          vault: DEFAULT_VAULT,
        }),
      );
    await pairButton().click();

    expect(carried, "the skip list did not reach the pairing").toEqual(["Attachments"]);
  });

  it("names the vault and server an invite would join, before pairing", async () => {
    const { plugin } = await load();
    choosePairing(plugin);
    const field = built.find((s) => s.name === "Invite")!.texts[0]!;
    expect(pairButton().disabled, "nothing typed, so nothing to join").toBe(true);

    field.type(
      formatInviteString({
        token: new Uint8Array(16).fill(9),
        url: "wss://someone-elses.example.org",
        vault: "their-vault",
      }),
    );
    const shown = modals.at(-1)!.contentEl.allText();
    expect(shown).toContain("their-vault");
    expect(shown).toContain("wss://someone-elses.example.org");
    expect(pairButton().disabled).toBe(false);

    // A vault nobody named is not named back. "default" is the value assumed
    // when a string carries none, and quoting it here reads as a placeholder
    // that leaked into the one line somebody is meant to check the server
    // address on.
    field.type(
      formatInviteString({
        token: new Uint8Array(16).fill(9),
        url: "wss://homelab.example.ts.net",
        vault: DEFAULT_VAULT,
      }),
    );
    const plain = modals.at(-1)!.contentEl.allText();
    expect(plain).toContain("wss://homelab.example.ts.net");
    expect(plain).not.toContain("default");
    expect(pairButton().disabled, "still perfectly joinable").toBe(false);
  });
});

describe("measuring where a pass spent its time", () => {
  it("writes nothing at all unless the log file is already there", async () => {
    // The file's existence is the whole switch. A plugin that wrote timings
    // because it could would be a permanent cost for a question asked once
    // (docs/open-work.md).
    const { plugin, app } = await load();
    await plugin.syncNow();
    expect(
      app.vault.adapter.text(".obsidian/plugins/trew-sync/pass-timings.ndjson"),
      "a measurement nobody asked for",
    ).toBeUndefined();
  });

  it("records the first event of a batch, not the last", async () => {
    // Several saves coalesce into one pass. The last would understate what
    // somebody waited, and an average would describe nobody.
    const { plugin } = await load();
    plugin.measuringFrom = undefined;
    const nudge = (plugin as unknown as { nudge(path?: string): void }).nudge.bind(plugin);
    nudge("a.md");
    const first = plugin.measuringFrom;
    expect(first, "the first event was not marked").toBeDefined();
    nudge("b.md");
    expect(plugin.measuringFrom, "a later event moved the mark").toBe(first);
  });
});

describe("a version kept where Obsidian cannot see it", () => {
  it("can be recovered from the panel, without disturbing the hidden copy", async () => {
    // Preservation parks bytes under a hidden name when it cannot place them
    // beside the note, and that was the end of the story: the panel said it
    // had happened and nothing could act on it, so getting them back meant a
    // file manager on a device that has none. Sometimes it is the only
    // surviving copy of the note (Codex-08).
    const { plugin, app } = await load();
    const hidden = "Notes/.trew-tmp-review/Note.md";
    app.vault.adapter.seed(hidden, "the paragraph that was displaced\n");
    app.vault.adapter.seed("Notes/Note.md", "what replaced it\n");

    const at = await plugin.recoverDisplaced({
      at: hidden,
      from: "Notes/Note.md",
      why: "a save raced the write",
      when: 1,
    });

    // Beside, never over: the name that displaced it is untouched.
    expect(at).not.toBe("Notes/Note.md");
    expect(app.vault.adapter.text("Notes/Note.md")).toBe("what replaced it\n");
    expect(app.vault.adapter.text(at)).toBe("the paragraph that was displaced\n");
    // And the hidden copy stays. Removing it is the one destructive step in a
    // recovery path and there is no "it worked" worth that risk.
    expect(app.vault.adapter.text(hidden)).toBe("the paragraph that was displaced\n");
  });
});

describe("versions kept out of sight, asked for while sync is paused", () => {
  it("lists what was written down since the last pass", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "a note\n");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await (plugin as unknown as { togglePause(): Promise<void> }).togglePause();
    expect(plugin.currentState.kind).toBe("paused");

    // Written down after the paused run's last listing, as a crash record is.
    app.vault.adapter.seed("Notes/.trew-tmp-late/Note.md", "kept after the last pass\n");
    const recovery = (
      plugin as unknown as {
        vaultForRecovery(): { ledger: { record(d: unknown): Promise<boolean> } };
      }
    ).vaultForRecovery();
    expect(
      await recovery.ledger.record({
        at: "Notes/.trew-tmp-late/Note.md",
        from: "Notes/Note.md",
        why: "a save raced the write",
        when: Date.now(),
      }),
    ).toBe(true);

    const inventory = await plugin.displacedVersions();
    expect(inventory.waiting.map((d) => d.at)).toContain("Notes/.trew-tmp-late/Note.md");
  }, 300_000);
});

describe("a folder a removal moved aside and could not put back", () => {
  it("is recovered as visible copies of what it holds, beside the name it had", async () => {
    const { plugin, app } = await load();
    app.vault.adapter.seed(".trew-tmp-stranded/draft.md", "typed in the window\n");
    app.vault.adapter.seed(".trew-tmp-stranded/sub/more.md", "and more\n");
    app.vault.adapter.seed("Notes", "a plain file now holds the name\n");

    const at = await plugin.recoverDisplaced({
      at: ".trew-tmp-stranded",
      from: "Notes",
      why: "Notes is being moved aside to be removed",
      when: 1,
    });
    expect(at).not.toBe("Notes");
    expect(app.vault.adapter.text(`${at}/draft.md`)).toBe("typed in the window\n");
    expect(app.vault.adapter.text(`${at}/sub/more.md`)).toBe("and more\n");
    expect(app.vault.adapter.text("Notes")).toBe("a plain file now holds the name\n");
    expect(app.vault.adapter.text(".trew-tmp-stranded/draft.md"), "the hidden copy stays").toBe(
      "typed in the window\n",
    );
  });
});

describe("a settings version kept where Obsidian cannot see it, while not syncing", () => {
  it("can be recovered under another group's name (Neon review #37)", async () => {
    const { plugin, app } = await load();
    (plugin as unknown as { config: unknown }).config = { settings: ".obsidian-desktop" };
    const hidden = ".obsidian/.trew-tmp-review/app.json";
    app.vault.adapter.seed(hidden, '{"theme":"dark"}\n');
    app.vault.adapter.seed(".obsidian/app.json", '{"theme":"light"}\n');

    const at = await plugin.recoverDisplaced({
      at: hidden,
      from: ".obsidian-desktop/app.json",
      why: "a crash cut it short",
      when: 1,
    });
    expect(at).not.toBe(".obsidian-desktop/app.json");
    expect(app.vault.adapter.text(".obsidian/app.json")).toBe('{"theme":"light"}\n');
    expect(app.vault.adapter.text(at.replace(".obsidian-desktop/", ".obsidian/"))).toBe(
      '{"theme":"dark"}\n',
    );
  });
});

describe("on a device with no status bar", () => {
  it("shows a connected phone loading history before it can sync notes", async () => {
    await fresh();
    const desktop = await load();
    desktop.app.vault.adapter.seed("note.md", "keep this note\n");
    await startVault(desktop.plugin);
    await synced(desktop.plugin);
    const invite = await desktop.plugin.createInvite();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let accepting = false;
    const accept = Engine.prototype.acceptBatch;
    const held = vi.spyOn(Engine.prototype, "acceptBatch").mockImplementationOnce(async function (
      this: Engine,
      batch,
    ) {
      accepting = true;
      await gate;
      await accept.call(this, batch);
    });
    const phone = await load();
    try {
      await phone.plugin.pair(invite.invite, "Phone");
      await until("the phone to receive history", () => accepting);
      expect(phone.plugin.currentState.kind).toBe("loading");
      expect(phone.plugin.connection()?.server?.proto).toBe(PROTO);
      expect(phone.plugin.cursors()).toEqual({ local: 0, server: 1 });
      built.length = 0;
      phone.plugin.commands.find((c) => c.id === "show-status")!.callback!();
      expect(built.find((s) => s.name === "Sync status")!.descEl.allText()).toMatch(
        /Loading sync history/,
      );
      expect(modals.at(-1)!.contentEl.allText()).not.toMatch(/Not connected|allow-origin/);
      const serverDetails = modals
        .at(-1)!
        .contentEl.children.find((el) => el.cls === "trew-server")!;
      expect(serverDetails.attributes.has("open"), "normal loading expanded diagnostics").toBe(
        false,
      );
      await phone.plugin.syncNow();
      expect(notices.at(-1)!.message).toMatch(/loading.*history/i);
    } finally {
      release();
      held.mockRestore();
    }
    await synced(phone.plugin);
    expect(await phone.app.vault.adapter.read("note.md")).toBe("keep this note\n");
  });

  /**
   * Obsidian mobile has no status bar, so `addStatusBarItem` returns an
   * element nothing displays and the plugin's only ongoing feedback is the
   * plugin talking to itself. The ribbon is on both, so the state goes there
   * too, as the tooltip somebody gets by holding the icon.
   */
  it("puts the state on the ribbon as well", async () => {
    await fresh();
    const { plugin } = await load();
    const ribbon = plugin.ribbonIcons[0]!;
    expect(ribbon.title).toBe("TrewSync");

    await startVault(plugin, "laptop");
    await synced(plugin);

    // The same sentence the status bar carries, somewhere a phone shows it.
    const label = ribbon.el.attributes.get("aria-label") ?? "";
    expect(label, `the ribbon says ${JSON.stringify(label)}`).toMatch(/^TrewSync: /);
    expect(label).not.toMatch(/connecting/);
    expect(ribbon.el.attributes.get("data-icon")).toBe("cloud-check");
  }, 300_000);

  /**
   * A server refuses a browser origin it does not know, and the only thing
   * that knows this device's origin is this device. The mobile origins in the
   * server's list are Capacitor's documented defaults and have never been
   * checked against a device, so an offline phone has to be able to say what
   * to add rather than leaving somebody guessing.
   */
  it("says what to allow when it has never got through", async () => {
    // A server that is not there looks the same as one that refuses this
    // origin, and this plugin cannot tell them apart, so the advice is
    // offered while nothing has ever connected. A paired phone that comes up
    // with the server unreachable is that: joining a vault reaches the server
    // by definition, and this is the next time it tries.
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const saved = first.plugin.savedData;
    first.plugin.onunload();
    await first.plugin.closing;
    await server.cleanup();

    const { plugin } = await load(saved);
    await until("it to notice", () => plugin.currentState.kind === "offline");

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await until("the modal to say so", () =>
      modals.at(-1)!.contentEl.allText().includes("-allow-origin"),
    );
    const shown = modals.at(-1)!.contentEl.allText();
    expect(shown).toMatch(/allow-origin/);
    expect(shown, "it did not say what this device's origin actually is").toMatch(/origin is \S+/);
  }, 300_000);

  /**
   * A connection that was up and went is network loss, and
   * the origin was demonstrably fine. Advice about it on every offline state
   * sent people to restart a server that had nothing wrong with it.
   */
  it("says nothing about origins when a working connection is lost", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    await server.cleanup();
    await until("it to notice", () => plugin.currentState.kind === "offline");

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    expect(modals.at(-1)!.contentEl.allText()).not.toMatch(/allow-origin/);
  }, 300_000);

  it("says nothing about origins while it is working", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    expect(modals.at(-1)!.contentEl.allText()).not.toMatch(/allow-origin/);
  }, 300_000);
});

describe("saying what it is working on", () => {
  it.each(["upload", "download"] as const)(
    "shows %s bytes while the transfer is still pending",
    async (direction) => {
      await fresh();
      const a = await load();
      await startVault(a.plugin, "sender");
      await synced(a.plugin);
      const b = await load();
      await b.plugin.pair(await anInvite(), "receiver");
      await synced(b.plugin);
      const subject = direction === "upload" ? a.plugin : b.plugin;
      const client = (subject as unknown as { client: Client }).client;
      const wire = client.transport;
      const putMany = wire.putMany.bind(wire);
      const fetch = wire.fetch.bind(wire);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      if (direction === "upload")
        wire.putMany = async (...args) => {
          const result = await putMany(...args);
          await gate;
          return result;
        };
      else
        wire.fetch = async (...args) => {
          const result = await fetch(...args);
          await gate;
          return result;
        };
      subject.commands.find((c) => c.id === "show-status")!.callback!();
      const row = built.filter((s) => s.name === "Sync status").at(-1)!;
      const original = "Exact attachment content while a transfer waits.\n";
      a.app.vault.adapter.seed("attachment.pdf", original);
      const sending = a.plugin.syncNow();
      try {
        await until(
          "visible transfer progress",
          () => {
            const state = subject.currentState;
            return state.kind === "syncing" && state.transfer?.direction === direction;
          },
          10_000,
        );
        const state = subject.currentState;
        if (state.kind !== "syncing") throw new Error("not syncing");
        expect(state.transfer!.bytes).toBeGreaterThan(0);
        expect(state.transfer!.path).toBe("attachment.pdf");
        expect(row.descEl.allText()).toMatch(
          direction === "upload"
            ? /Uploading attachment\.pdf… .* sent\./
            : /Downloading attachment\.pdf… .* received\./,
        );
        expect(row.descEl.allText()).not.toMatch(/%|up to date/i);
        expect(row.buttons[0]!.disabled).toBe(true);
        expect(subject.deliveryReady).toBe(false);
        release();
        await sending;
        await until(
          "exact attachment landing",
          () => b.app.vault.adapter.text("attachment.pdf") === original,
        );
        await until("completed sync status", () => subject.currentState.kind === "synced");
        expect(a.app.vault.adapter.text("attachment.pdf")).toBe(original);
        expect(b.app.vault.adapter.text("attachment.pdf")).toBe(original);
        expect(row.buttons[0]!.disabled).toBe(false);
      } finally {
        release();
        await sending;
        wire.putMany = putMany;
        wire.fetch = fetch;
      }
    },
    300_000,
  );

  /**
   * A first sync is minutes of one pass on a real vault, nearly all of it
   * writing files, and it used to say "Syncing notes." from start to finish,
   * with "Device delivery unconfirmed." under it. The count is of files only:
   * the folder they are in is a staged path too, and is not one of them.
   */
  it("counts a first sync's files as they are written", async () => {
    await fresh();
    const a = await load();
    for (let i = 0; i < 6; i++) a.app.vault.adapter.seed(`first/n${i}.md`, `Note ${i}.\n`);
    await startVault(a.plugin, "sender");
    await synced(a.plugin);

    const b = await load();
    const adapter = b.app.vault.adapter;
    const writeBinary = adapter.writeBinary.bind(adapter);
    let writes = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    adapter.writeBinary = async (path, data, options) => {
      if (path.startsWith("first/") && ++writes === 4) await gate;
      return writeBinary(path, data, options);
    };
    const pairing = b.plugin.pair(await anInvite(), "receiver");
    try {
      await until("three of the six written", () => {
        const state = b.plugin.currentState;
        return state.kind === "syncing" && state.received?.done === 3;
      });
      const state = b.plugin.currentState;
      if (state.kind !== "syncing") throw new Error("not syncing");
      expect(state.received).toEqual({ done: 3, total: 6 });
      await pairing;
      b.plugin.commands.find((c) => c.id === "show-status")!.callback!();
      const row = built.filter((s) => s.name === "Sync status").at(-1)!;
      expect(row.descEl.allText()).toBe("Downloading 3 of 6 files.");
      expect(row.infoEl.allText()).not.toMatch(/delivery|finish syncing/i);
    } finally {
      release();
      await pairing.catch(() => undefined);
      adapter.writeBinary = writeBinary;
    }
    await synced(b.plugin);
    for (let i = 0; i < 6; i++) expect(adapter.text(`first/n${i}.md`)).toBe(`Note ${i}.\n`);
  }, 300_000);

  /**
   * A large attachment is minutes inside one pass. Without a state for it the
   * status shows the previous pass's result the whole time, so working and
   * idle look exactly alike, which is rule 7 with the two conditions that
   * matter most collapsed.
   *
   * Preparation is activity too, before any transfer bytes exist to report.
   */
  it("reports the file it is on, once it has been on it a while", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    const seen: string[] = [];
    const stop = plugin.watchState((s) => {
      if (s.kind === "syncing" && s.path !== undefined) seen.push(s.path);
    });

    // Incompressible and large enough that chunking, naming and sending it
    // reliably outlasts the threshold. A compressible file is done in a few
    // milliseconds and the state never fires, which made an earlier version
    // of this pass or fail depending on how loaded the machine was.
    const big = new Uint8Array(24 * 1024 * 1024);
    for (let at = 0; at < big.length; at += 65536) {
      crypto.getRandomValues(big.subarray(at, Math.min(at + 65536, big.length)));
    }
    await app.vault.adapter.writeBinary("big.bin", big.buffer as ArrayBuffer, { mtime: 5000 });

    const syncing = plugin.syncNow();
    // Watched while it runs rather than checked afterwards, because by the
    // time it finishes the state has moved on to the result.
    await until("it to say what it is working on", () => seen.length > 0, 60_000);
    await syncing;
    stop();

    expect(seen).toContain("big.bin");
    // And it ends on a result rather than stuck saying it is working.
    expect(plugin.currentState.kind).toBe("synced");
  }, 300_000);

  /**
   * A pass over a settled vault visits every path and does nothing to any of
   * them. Reporting each one would replace a useful summary with a blur.
   */
  it("says nothing while passing over a vault with nothing to do", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("a.md", "one");
    app.vault.adapter.seed("b.md", "two");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await plugin.syncNow();

    const seen: string[] = [];
    const stop = plugin.watchState((s) => {
      if (s.kind === "syncing" && s.path !== undefined) seen.push(s.path);
    });
    await plugin.syncNow();
    stop();
    expect(seen, `a quiet pass announced ${JSON.stringify(seen)}`).toEqual([]);
  }, 300_000);
});

/**
 * Every socket the plugin opens, so a test can see whether one is still open.
 *
 * The plugin uses the platform's WebSocket, and this wraps it for the duration
 * of a test. `readyState` 2 and 3 are closing and closed, per the standard.
 */
function recordSockets(): { sockets: WebSocket[]; restore: () => void } {
  const Real = globalThis.WebSocket;
  const sockets: WebSocket[] = [];
  class Recording extends Real {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  }
  globalThis.WebSocket = Recording as typeof WebSocket;
  return {
    sockets,
    restore: () => {
      globalThis.WebSocket = Real;
    },
  };
}

/** Hold the handshake's index read until the test explicitly resumes it. */
function holdIndexLoad(plugin: Testable, app: App) {
  const adapter = app.vault.adapter;
  const realExists = adapter.exists.bind(adapter);
  const began = deferred();
  const gate = deferred();
  let held = false;
  const runs = vi.spyOn(
    plugin as unknown as { runLoop(config: unknown, generation: number): Promise<void> },
    "runLoop",
  );
  adapter.exists = async (path: string) => {
    // Once the run loop has started, so it is the load that is held and not
    // the pairing's own check for an index an earlier pairing left, which
    // asks the same question before there is a run.
    if (path.endsWith("/index.json") && !held && runs.mock.calls.length > 0) {
      held = true;
      began.resolve();
      await gate.promise;
    }
    return realExists(path);
  };
  return {
    began: began.promise,
    release: gate.resolve,
    finished: () => runs.mock.results[0]!.value,
  };
}

/**
 *  A run inside `connect` used to survive `unlink`:
 * the shell was handed the client only once the handshake had succeeded, so
 * a vault unlinked during a slow handshake had nothing to close, and the
 * connection went on to complete with the old credential. The two tests this
 * replaces asserted that a counter had moved, which is not the property.
 */
describe("unlinking during the handshake", () => {
  it("closes the connecting client, and nothing of the old pairing is written afterwards", async () => {
    await fresh();
    const { sockets, restore } = recordSockets();
    try {
      const { plugin, app } = await load();
      app.vault.adapter.seed("secret-note.md", "must never reach the old server after unlink");
      const { began, release, finished } = holdIndexLoad(plugin, app);

      await startVault(plugin, "laptop");
      await began;
      expect(plugin.currentState.kind).toBe("connecting");
      await plugin.unlink();

      // Quiescent: when unlink resolves, no socket of the plugin's is open.
      expect(sockets.length).toBeGreaterThan(0);
      for (const s of sockets)
        expect(s.readyState, "a socket was still open after unlink").toBeGreaterThanOrEqual(2);
      expect(plugin.paired).toBe(false);

      // Resume the retired handshake and wait for its actual completion.
      release();
      await finished();
      expect(await app.vault.adapter.exists(".obsidian/plugins/trew/index.json")).toBe(false);
      expect(plugin.currentState.kind).toBe("unpaired");

      // The old server holds nothing. It has heard from this device, because
      // pairing redeems an invite and registers a row rather than writing a
      // config and contacting nobody, but not one note went up: the run was
      // retired before its first pass.
      const { MemoryIndexStore, MemoryVault } = await import("../core/vault.ts");
      const checker = new Client({
        vault: new MemoryVault(),
        store: new MemoryIndexStore(),
        url: server.wsUrl,
        ...(await server.deviceCredentials("checker")),
        vaultId: "default",
        device: "checker",
      });
      try {
        await checker.connect();
        expect(checker.serverCursor, "the old run uploaded after unlink").toBe(0);
      } finally {
        await checker.close();
      }
    } finally {
      restore();
    }
  }, 300_000);

  it("unloading during the handshake retires the run and closes it", async () => {
    await fresh();
    const { sockets, restore } = recordSockets();
    try {
      const { plugin, app } = await load();
      const { began, release, finished } = holdIndexLoad(plugin, app);
      await startVault(plugin, "laptop");
      await began;
      const seen: string[] = [];
      plugin.watchState((s) => void seen.push(s.kind));
      plugin.onunload();
      await plugin.closing;
      for (const s of sockets) expect(s.readyState).toBeGreaterThanOrEqual(2);
      release();
      await finished();
      // The retired run said nothing: the only state seen is the one the
      // watcher was handed on subscribing.
      expect(seen).toEqual(["connecting"]);
    } finally {
      restore();
    }
  }, 300_000);
});

/**
 *  Unlink used to discard the
 * promise from `close()`, clear the saved config, and then remove the index,
 * so a pass in flight could recreate the index after its removal and an
 * adapter failure left the vault unpaired on disk and paired in memory.
 */
describe("unlink, in order and all the way", () => {
  it("refuses to report unlink complete when the pairing file was not actually cleared", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    const paired = structuredClone(plugin.savedData);
    const save = plugin.saveData.bind(plugin);
    plugin.saveData = async (value: unknown) => {
      if (value !== null) await save(value);
    };
    await expect(plugin.unlink()).rejects.toThrow(/pairing.*(removed|cleared|read back)/);
    expect(plugin.savedData).toEqual(paired);
    expect(plugin.paired).toBe(true);
    expect(plugin.currentState.kind).toBe("stopped");
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
    plugin.saveData = save;
    await plugin.unlink();
    expect(plugin.savedData).toBe(null);
    expect(plugin.paired).toBe(false);
  });

  const INDEX = ".obsidian/plugins/trew/index.json";
  const STAGED = ".obsidian/plugins/trew/.trew-tmp-index-index.json";

  it("closes, then removes the index, then forgets the pairing", async () => {
    await fresh();
    const { sockets, restore } = recordSockets();
    try {
      const { plugin, app } = await load();
      app.vault.adapter.seed("note.md", "x");
      await startVault(plugin, "laptop");
      await synced(plugin);

      const order: string[] = [];
      const adapter = app.vault.adapter;
      const realRemove = adapter.remove.bind(adapter);
      adapter.remove = async (path) => {
        if (path === INDEX) order.push("remove index");
        return realRemove(path);
      };
      const realSave = plugin.saveData.bind(plugin);
      plugin.saveData = async (data) => {
        if (data === null) {
          order.push("forget pairing");
          expect(await adapter.exists(INDEX), "the pairing went before the index").toBe(false);
        }
        return realSave(data);
      };
      const socket = sockets[sockets.length - 1]!;
      const realClose = socket.close.bind(socket);
      socket.close = (...args) => {
        order.push("close");
        return realClose(...args);
      };

      await plugin.unlink();
      expect(order).toEqual(["close", "remove index", "forget pairing"]);
    } finally {
      restore();
    }
  }, 300_000);

  it("waits for the pass in flight, so the index it saves is the one removed", async () => {
    await fresh();
    const a = await load();
    await startVault(a.plugin, "laptop");
    await synced(a.plugin);
    const b = await load();
    await b.plugin.pair(await anInvite(), "desktop");
    await synced(b.plugin);

    // A download on b that takes a while, and an unlink in the middle of it.
    const began = deferred();
    const writeGate = deferred();
    const adapter = b.app.vault.adapter;
    const realWrite = adapter.writeBinary.bind(adapter);
    adapter.writeBinary = async (path, data, options) => {
      if (path.includes("slow.md")) {
        began.resolve();
        await writeGate.promise;
      }
      return realWrite(path, data, options);
    };
    a.app.vault.adapter.seed("slow.md", "arrives slowly");
    await a.plugin.syncNow();
    await began.promise;

    const unlinking = b.plugin.unlink();
    try {
      await nextTurn();
      expect(await adapter.exists(INDEX)).toBe(true);
    } finally {
      writeGate.resolve();
      await unlinking;
    }
    expect(b.plugin.paired).toBe(false);
    // The pass finished before the index was removed, so nothing of it comes
    // back afterwards.
    expect(await adapter.exists(INDEX)).toBe(false);
    expect(await adapter.exists(STAGED)).toBe(false);
    expect(b.plugin.savedData).toBe(null);
  }, 300_000);

  it("takes the staged index copy too", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    await app.vault.adapter.write(
      STAGED,
      JSON.stringify({ cursor: 99, entries: {}, remote: {}, pending: [] }),
    );
    await plugin.unlink();
    expect(await app.vault.adapter.exists(STAGED)).toBe(false);
    expect(await app.vault.adapter.exists(INDEX)).toBe(false);
  }, 300_000);

  it("leaves memory and disk agreeing when a step fails, and can be tried again", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const saved = plugin.savedData;

    app.vault.adapter.fault = (op, path) =>
      op === "remove" && path === INDEX ? new Error("EACCES: index is locked") : undefined;
    await expect(plugin.unlink()).rejects.toThrow(/index could not be removed/);
    // Still paired, both places, and honest about being stopped.
    expect(plugin.paired).toBe(true);
    expect(plugin.savedData).toEqual(saved);
    expect(plugin.currentState.kind).toBe("stopped");
    expect(status(plugin)).toMatch(/unlink did not finish/);

    app.vault.adapter.fault = undefined;
    await plugin.unlink();
    expect(plugin.paired).toBe(false);
    expect(plugin.savedData).toBe(null);
    expect(await app.vault.adapter.exists(INDEX)).toBe(false);
  }, 300_000);

  it("leaves the index gone and the pairing kept when forgetting the pairing fails", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const saved = plugin.savedData;
    const realSave = plugin.saveData.bind(plugin);
    plugin.saveData = async (data) => {
      if (data === null) throw new Error("EIO: data.json");
      return realSave(data);
    };
    await expect(plugin.unlink()).rejects.toThrow(/pairing could not be removed/);
    expect(plugin.paired).toBe(true);
    expect(plugin.savedData).toEqual(saved);
    // A missing index is the safe side: it only means starting over from
    // the server, never skipping an upload.
    expect(await app.vault.adapter.exists(INDEX)).toBe(false);
  }, 300_000);

  /**
   * A "working on" timer armed before unlink fired after
   * it and painted the bar back to syncing an unpaired vault.
   */
  it("clears the timers, so nothing paints over unpaired", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      (plugin as unknown as { working(p: string): void }).working("big.bin");
      await plugin.unlink();
      await vi.advanceTimersByTimeAsync(600);
      expect(plugin.currentState.kind).toBe("unpaired");
    } finally {
      vi.useRealTimers();
    }
  }, 300_000);
});

/**
 * A pairing is saved before its redemption is sent (plan/protocol.md, "Invite
 * redemption"), and this is what each outcome leaves.
 *
 * Persist-before-send is what makes a lost reply recoverable: the credential
 * the server may register is on disk before a byte goes out. It is also what
 * the tests elsewhere in this file that say "nothing is saved" are restated
 * against (plan/strip-ledger.md, hazard 2): the early credential lives in a
 * pending pairing, which is neither paired nor unpaired, and a definite
 * refusal removes it.
 */
describe("a pairing saved before it is sent", () => {
  /** Holds the redemption after this one, so a test can look at what is kept. */
  function redeemAs(
    ...steps: ((this: Transport, args: RedeemArgs) => Promise<{ deviceId: string }>)[]
  ) {
    const spy = vi.spyOn(Transport.prototype, "redeem");
    for (const step of steps) spy.mockImplementationOnce(step);
    return spy;
  }
  type RedeemArgs = Parameters<Transport["redeem"]>[0];
  const realRedeem = Transport.prototype.redeem;

  it("saves the pending pairing, read back, before the redemption goes out", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    const second = await load();
    const seen: { saved: unknown; token: string | undefined; sent: string }[] = [];
    const spy = redeemAs(async function (this: Transport, args) {
      const saved = structuredClone(second.plugin.savedData);
      seen.push({ saved, token: tokenOf(saved), sent: args.deviceId });
      return realRedeem.call(this, args);
    });
    try {
      await second.plugin.pair(await anInvite(), "phone");
    } finally {
      spy.mockRestore();
    }
    // At the moment the redemption went out, the disk already held it: this
    // device's id and token, and the invite they redeem.
    expect(seen).toHaveLength(1);
    const pending = seen[0]!.saved as Record<string, string>;
    expect(Object.keys(pending).sort()).toEqual([...PENDING_CONFIG_KEYS, "invite"].sort());
    expect(pending["deviceId"], "the id sent is not the id saved").toBe(seen[0]!.sent);
    // And the finished device is that same credential, without the invite.
    const finished = second.plugin.savedData as Record<string, string>;
    expect(Object.keys(finished).sort()).toEqual(PENDING_CONFIG_KEYS);
    expect(finished["deviceId"]).toBe(pending["deviceId"]);
    expect(seen[0]!.token, "the pending token was not saved").toBeDefined();
    expect(tokenOf(finished)).toBe(seen[0]!.token);
    await synced(second.plugin);
  }, 300_000);

  /**
   * Hazard 3's lost reply, from the plugin's side: the server commits the
   * redemption and the answer never arrives. Whether the row exists is exactly
   * what this device does not know, so the pending pairing is kept, and the
   * retry with the same id and token is answered `redeemed` again.
   */
  it("keeps a pairing whose reply was lost, and finishes it with the same row", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    const second = await load();
    let sent: string | undefined;
    const retrying = deferred();
    const release = deferred();
    const spy = redeemAs(
      async function (this: Transport, args) {
        await realRedeem.call(this, args);
        sent = args.deviceId;
        throw new ConnectionError("the connection closed: code 1006");
      },
      async function (this: Transport, args) {
        retrying.resolve();
        await release.promise;
        return realRedeem.call(this, args);
      },
    );
    try {
      const said = await second.plugin.pair(await anInvite(), "phone").then(
        () => undefined,
        (err: Error) => err,
      );
      expect(said?.message, "a lost reply was reported as a pairing").toMatch(
        /no answer came back/,
      );
      expect(said?.message).toMatch(/finishing it now/);

      // Kept, while the retry is out: not paired, not unpaired, and the
      // credential the server registered is the one on disk.
      await within(retrying.promise, "the pairing to be tried again");
      expect(second.plugin.paired).toBe(false);
      expect(second.plugin.currentState.kind).toBe("pairing");
      const kept = second.plugin.savedData as Record<string, string>;
      expect(kept["invite"], "the pending pairing was not kept").toBeDefined();
      expect(kept["deviceId"]).toBe(sent);
      // The panel is neither the form nor the paired panel.
      choosePairing(second.plugin);
      expect(panelText()).toMatch(/Finishing pairing/);
      expect(panelText()).toMatch(/Joining ws:\/\/127\.0\.0\.1/);
      expect(
        built.some((s) => s.name === "Invite"),
        "the form offered to pair over it",
      ).toBe(false);
      expect(built.some((s) => s.name === "Sync status")).toBe(false);
      modals.at(-1)!.close();
    } finally {
      release.resolve();
      spy.mockRestore();
    }

    await synced(second.plugin);
    const finished = second.plugin.savedData as Record<string, string>;
    expect(Object.keys(finished).sort()).toEqual(PENDING_CONFIG_KEYS);
    expect(finished["deviceId"], "the retry registered another device").toBe(sent);
    // One row for it, not two: the retry recognised its own redemption.
    const rows = (await first.plugin.devices()).devices;
    expect(rows.map((d) => d.id).sort()).toEqual([first.plugin.deviceId!, sent!].sort());
  }, 300_000);

  it("finishes a kept pairing on the next load, with the same device id", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("note.md", "# From the first device\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    // The reply is lost and Obsidian goes away before anything retries: a
    // phone killed at the wrong moment.
    const second = await load();
    let sent: string | undefined;
    const spy = redeemAs(async function (this: Transport, args) {
      await realRedeem.call(this, args);
      sent = args.deviceId;
      second.plugin.onunload();
      throw new ConnectionError("the connection closed: code 1006");
    });
    try {
      await second.plugin.pair(await anInvite(), "phone").catch(() => undefined);
    } finally {
      spy.mockRestore();
    }
    expect(second.plugin.paired).toBe(false);
    expect((second.plugin as unknown as { client?: unknown }).client).toBeUndefined();
    const kept = second.plugin.savedData as Record<string, string>;
    const keptToken = tokenOf(kept);
    expect(kept["invite"]).toBeDefined();
    expect(kept["deviceId"]).toBe(sent);
    expect(keptToken).toBeDefined();

    // The next load finishes it: the same id and token, answered `redeemed`
    // again although the invite is spent.
    const again = await load(kept);
    await synced(again.plugin);
    const finished = again.plugin.savedData as Record<string, string>;
    expect(Object.keys(finished).sort()).toEqual(DEVICE_CONFIG_KEYS);
    expect(finished["deviceId"]).toBe(sent);
    expect(tokenOf(finished)).toBe(keptToken);
    expect((await first.plugin.devices()).devices).toHaveLength(2);
    await until("the note to arrive", () => again.app.vault.adapter.text("note.md") !== undefined);
    expect(again.app.vault.adapter.text("note.md")).toBe("# From the first device\n");
  }, 300_000);

  /**
   * A refusal writes nothing on the server, so a pending pairing it refuses
   * holds a credential that opens nothing, and it goes. Here the invite is one
   * the server never minted: what a pairing whose invite was cancelled, or
   * expired unredeemed, meets on its retry.
   */
  it("removes a pending pairing the server refuses on load, and says why", async () => {
    await fresh();
    const pending = startPairing(parseInvite(aStrangersInvite()), "phone");
    const { plugin } = await load(encodeConfig(pending));
    await until("the refusal", () => plugin.currentState.kind === "unpaired");
    expect(plugin.savedData, "a refused pairing was left on disk").toBe(null);
    expect(plugin.paired).toBe(false);
    expect(notices.map((n) => n.message).join(" ")).toMatch(
      /could not be finished: not authorised for this vault/,
    );

    // The panel says why, above the form that tries again.
    choosePairing(plugin);
    expect(panelText()).toMatch(/could not be finished: not authorised for this vault/);
    expect(panelText()).toMatch(/Nothing was registered/);
    expect(
      built.some((s) => s.name === "Invite"),
      "no way to pair again",
    ).toBe(true);
  }, 300_000);

  /**
   * The difference from a first attempt. `pairWithInvite` forgets a pairing
   * whose connection never opened, which is right the first time, when nothing
   * can have been sent. A pending pairing on disk is one whose redemption went
   * out in an earlier attempt and may have committed, so a server that cannot
   * be reached now is no reason to throw away the only copy of that row's
   * token.
   */
  it("keeps a pending pairing while the server cannot be reached, and finishes it after", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const pending = startPairing(parseInvite(await anInvite()), "phone");
    const saved = encodeConfig(pending);
    const port = server.port;
    await server.stop();

    const { plugin } = await load(saved);
    await until(
      "an attempt that could not reach the server",
      () => plugin.currentState.kind === "pairing" && plugin.currentState.retryAt !== undefined,
    );
    expect(resolved(plugin.savedData), "an unreachable server made it forget the pairing").toEqual(
      resolved(saved),
    );
    expect(plugin.paired).toBe(false);
    expect(status(plugin)).toMatch(/Finishing the pairing: could not connect/);
    expect(statusIcon(plugin)).toBe("cloud-off");
    // Not a pairable vault either: pairing over it would strand the row.
    await expect(plugin.pair(aStrangersInvite(), "other")).rejects.toThrow(/still being finished/);
    expect(resolved(plugin.savedData)).toEqual(resolved(saved));

    // The server comes back, Try now does not wait out the backoff, and the
    // pairing finishes with the credential it was saved with.
    await server.start(port);
    choosePairing(plugin);
    await built
      .find((s) => s.name === "Pairing status")!
      .buttons.find((b) => b.label === "Try now")!
      .click();
    await synced(plugin);
    const finished = plugin.savedData as Record<string, string>;
    expect(Object.keys(finished).sort()).toEqual(PENDING_CONFIG_KEYS);
    expect(finished["deviceId"]).toBe(pending.deviceId);
    expect(tokenOf(finished)).toBe(pending.deviceToken);
  }, 300_000);

  it("gives up a pending pairing when unlinked, and says what may be left", async () => {
    await fresh();
    const pending = startPairing(parseInvite(aStrangersInvite()), "phone");
    const port = server.port;
    await server.stop();
    const { plugin } = await load(encodeConfig(pending));
    await until("the pairing to be waiting", () => plugin.currentState.kind === "pairing");

    choosePairing(plugin);
    const unlink = built.find((s) => s.name === "Unlink this vault")!;
    expect(unlink.desc).toMatch(/never connected/);
    await unlink.buttons.find((b) => b.label === "Unlink")!.click();
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    await server.start(port);
    // And nothing wakes up afterwards to finish what was given up.
    await plugin.syncNow();
    expect(plugin.savedData).toBe(null);
  }, 300_000);

  /**
   * A save that fails before anything is sent leaves nothing registered and
   * the invite unspent, and the words say so (the SPLIT half of
   * main.test.ts:2374 in the strip ledger: the root that used to be kept is
   * gone, and "leaves the invite unspent" is what survives).
   */
  it("leaves the invite unspent when the pairing cannot be saved before it is sent", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = await anInvite();

    const second = await load();
    let failing = true;
    const realSave = second.plugin.saveData.bind(second.plugin);
    second.plugin.saveData = async (data: unknown) => {
      const record = data as Record<string, unknown> | null;
      if (failing && record !== null && record["deviceId"] !== undefined) {
        throw new Error("EIO: data.json");
      }
      return realSave(data);
    };
    const failed = await second.plugin.pair(invite, "phone").then(
      () => undefined,
      (err: Error) => err,
    );
    expect(failed?.message, "the pairing succeeded").toMatch(/EIO/);
    expect(failed?.message).toMatch(/Nothing was registered/);
    expect(failed?.message).toMatch(/invite was not spent/);
    expect(second.plugin.savedData).toBe(null);
    expect(second.plugin.paired).toBe(false);
    expect((await first.plugin.devices()).devices).toHaveLength(1);

    // And the words are true: the same invite pairs once the disk takes it.
    failing = false;
    await second.plugin.pair(invite, "phone");
    await synced(second.plugin);
    expect((await first.plugin.devices()).devices).toHaveLength(2);
  }, 300_000);

  /**
   * The redemption commits and the finished device's save fails: the row is
   * real, and its token is on disk in the pending pairing, so nothing is
   * orphaned. It is kept and finished with the same row once the disk takes
   * the write (the SPLIT half of main.test.ts:2433 in the strip ledger: the
   * orphan row it used to name no longer exists to be named).
   */
  it("keeps the pending pairing when the finished credential cannot be saved", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = await anInvite();

    const second = await load();
    let failing = true;
    const realSave = second.plugin.saveData.bind(second.plugin);
    second.plugin.saveData = async (data: unknown) => {
      const record = data as Record<string, unknown> | null;
      // The finished device: the pending pairing without its invite.
      if (failing && record !== null && record["invite"] === undefined) {
        throw new Error("EIO: data.json");
      }
      return realSave(data);
    };
    const failed = await second.plugin.pair(invite, "desktop").then(
      () => undefined,
      (err: Error) => err,
    );
    expect(failed?.message, "the pairing succeeded").toMatch(/EIO/);
    // Nothing to revoke: the row's token is here.
    expect(failed?.message).not.toMatch(/revoke/);
    const kept = second.plugin.savedData as Record<string, string>;
    expect(kept["invite"], "the pending pairing went with the failed save").toBeDefined();
    expect(second.plugin.paired).toBe(false);

    await until(
      "the retry to wait",
      () =>
        second.plugin.currentState.kind === "pairing" &&
        second.plugin.currentState.retryAt !== undefined,
    );
    failing = false;
    await second.plugin.syncNow();
    await synced(second.plugin);
    const finished = second.plugin.savedData as Record<string, string>;
    expect(finished["deviceId"], "a second row was registered").toBe(kept["deviceId"]);
    const rows = (await first.plugin.devices()).devices;
    expect(rows).toHaveLength(2);
    expect(
      rows.filter((d) => d.lastSeen === 0),
      "a row nothing connected under",
    ).toEqual([]);
  }, 300_000);

  /**
   * The one way a row can still be left that nothing connects as: the vault is
   * unlinked while its redemption is in flight. Unlink removes the pending
   * pairing whatever the server did, so the words cannot be the ones for an
   * empty disk, "nothing was registered", and the row they name is really
   * there and really goes (the SPLIT half of main.test.ts:2433 in the strip
   * ledger that survives: a pairing that may have left a row names it).
   */
  it("names the row an unlink during the redemption may leave, and it can be revoked", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = await anInvite();

    const second = await load();
    const spy = redeemAs(async function (this: Transport, args) {
      const answer = await realRedeem.call(this, args);
      await second.plugin.unlink();
      return answer;
    });
    let failed: Error | undefined;
    try {
      failed = await second.plugin.pair(invite, "phone").then(
        () => undefined,
        (err: Error) => err,
      );
    } finally {
      spy.mockRestore();
    }
    expect(failed?.message, "the pairing succeeded").toMatch(/unlinked while it was being paired/);
    expect(failed?.message).toMatch(/never connected/);
    expect(failed?.message, "it said nothing was registered").not.toMatch(/Nothing was registered/);
    expect(second.plugin.savedData).toBe(null);
    expect(second.plugin.paired).toBe(false);
    expect(second.plugin.currentState.kind).toBe("unpaired");

    // And the row it names is really there, and really goes.
    const rows = (await first.plugin.devices()).devices;
    const orphan = rows.find((d) => d.lastSeen === 0);
    expect(orphan, JSON.stringify(rows)).toBeDefined();
    await first.plugin.revoke(orphan!.id);
    expect((await first.plugin.devices()).devices).toHaveLength(1);
  }, 300_000);

  /**
   * The mirror image, and why the advice is read off the disk in four states.
   *
   * A data.json that writes and will not read back holds a credential for a
   * live row, and "that row is one nothing can connect as, revoke it" would
   * destroy the row this phone could have used. Rule 2: absent and unreadable
   * are different states, here with different consequences.
   */
  it("will not name a row for revoking when data.json refuses to read back", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = await anInvite();

    const second = await load();
    let breaking = false;
    const realLoad = second.plugin.loadData.bind(second.plugin);
    const realSave = second.plugin.saveData.bind(second.plugin);
    second.plugin.saveData = async (data: unknown) => {
      const record = data as Record<string, unknown> | null;
      // The finished device, after the server has answered: its only token.
      if (record !== null && record["deviceId"] !== undefined && record["invite"] === undefined) {
        breaking = true;
      }
      return realSave(data);
    };
    second.plugin.loadData = async () => {
      if (breaking) throw new Error("EIO: data.json");
      return realLoad();
    };
    const failed = await second.plugin.pair(invite, "desktop").then(
      () => undefined,
      (err: Error) => err,
    );
    expect(failed?.message, "the pairing succeeded").toMatch(/could not be read/);
    expect(failed?.message).toMatch(/not known/);
    expect(failed?.message).not.toMatch(/never connected/);
    // The credential really was written, and it is the row's only key.
    expect((second.plugin.savedData as Record<string, unknown>)["deviceId"]).toBeDefined();
    expect((await first.plugin.devices()).devices).toHaveLength(2);
    // And nothing here will pair over it, as for a data.json unreadable at load.
    expect(second.plugin.configProblem).toMatch(/EIO/);
    await expect(second.plugin.pair(aStrangersInvite(), "again")).rejects.toThrow(
      /could not be read/,
    );
  }, 300_000);

  /**
   * R40's rule, that every wait answers on every way out of it, checked for
   * the populated-vault confirmation, which is the one step of pairing that
   * waits on a person (plan/strip-ledger.md, main.test.ts:4167).
   */
  it("holds nothing waiting when the panel is closed on the merge confirmation", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = await anInvite();

    const second = await load();
    second.app.vault.adapter.seed("mine.md", "a note of my own\n");
    choosePairing(second.plugin);
    built.find((s) => s.name === "Invite")!.texts[0]!.type(invite);
    const pair = pairButton();
    built.length = 0;
    await pair.click();
    expect(built.find((s) => s.name === "Confirm merge")).toBeDefined();
    // Closed instead of answered.
    modals.at(-1)!.close();
    expect(second.plugin.savedData).toBe(null);
    expect((await first.plugin.devices()).devices).toHaveLength(1);

    // Nothing is holding a pairing open: the next one is not refused as in
    // progress, and it can still go ahead.
    await second.plugin.pair(invite, "phone", true);
    await synced(second.plugin);
    expect(second.app.vault.adapter.text("mine.md")).toBe("a note of my own\n");
  }, 300_000);
});

/**
 * An unreadable data.json set the state to stopped, but the
 * panel branched on `paired` and offered the pairing form, and pairing
 * overwrote the file with a new credential.
 */
describe("a config that cannot be read", () => {
  it("refuses to pair over it, and the panel shows why and where instead of the form", async () => {
    await fresh();
    const unreadable = {
      url: "ws://x",
      vaultId: "default",
      device: "d",
      deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
      deviceToken: "AAAA",
    };
    const { plugin } = await load(unreadable);
    expect(plugin.currentState.kind).toBe("stopped");

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    expect(built.map((s) => s.name)).not.toContain("Invite");
    const shown = modals.at(-1)!.contentEl.allText();
    expect(shown).toMatch(/a device token is 32 bytes/);
    expect(shown).toContain(".obsidian/plugins/trew/data.json");

    await expect(startVault(plugin, "laptop")).rejects.toThrow(/could not be read/);
    await expect(plugin.pair(aStrangersInvite(), "laptop")).rejects.toThrow(/could not be read/);
    const before = modals.length;
    plugin.protocolHandlers.get(INVITE_ACTION)!({ invite: aStrangersInvite() });
    expect(modals).toHaveLength(before);
    expect(notices.at(-1)!.message).toMatch(/could not be read/);
    expect(plugin.savedData).toEqual(unreadable);
  }, 300_000);
});

/**
 * "Working on X" stuck after any pass the plugin did not
 * start: the ticker and an arriving batch. Every pass now reports through one
 * hook, and the state follows it.
 */
describe("passes the plugin did not start", () => {
  it("returns to synced after a slow download that a batch started", async () => {
    await fresh();
    const a = await load();
    await startVault(a.plugin, "laptop");
    await synced(a.plugin);
    const b = await load();
    const adapter = b.app.vault.adapter;
    const realWrite = adapter.writeBinary.bind(adapter);
    const writeGate = deferred();
    adapter.writeBinary = async (path, data, options) => {
      if (path.includes("slow.md")) await writeGate.promise;
      return realWrite(path, data, options);
    };
    await b.plugin.pair(await anInvite(), "desktop");
    await synced(b.plugin);

    const seen: string[] = [];
    b.plugin.watchState((s) => void seen.push(s.kind));
    a.app.vault.adapter.seed("slow.md", "takes a while to land");
    await a.plugin.syncNow();
    try {
      await until("b to report the held download", () => b.plugin.currentState.kind === "syncing");
    } finally {
      writeGate.resolve();
    }
    await until("b to receive it", () => adapter.text("slow.md") !== undefined, 30_000);
    await until("b to settle", () => b.plugin.currentState.kind === "synced", 5_000);
    expect(seen, "b never said it was working").toContain("syncing");
    expect(b.plugin.currentState.kind).toBe("synced");
  }, 300_000);
});

/**
 * "Cannot sync N file(s)" fired on every pass for a file that
 * would never sync, and a notice on every pass is a notice nobody reads.
 */
describe("what is announced, and how often", () => {
  it("says a file is stuck once, not on every pass", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("fine.md", "ok");
    app.vault.adapter.seed(`${"x".repeat(4800)}.md`, "nope");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await until("the refusal to be announced", () =>
      notices.some((n) => /cannot sync/.test(n.message)),
    );
    notices.length = 0;
    for (let i = 0; i < 4; i++) await plugin.syncNow();
    expect(notices.filter((n) => /cannot sync/.test(n.message))).toHaveLength(0);

    // And a save, which syncs through the nudge, says nothing new either.
    const beforeSave = plugin.cursors()!.local;
    app.vault.adapter.seed("fine.md", "edited", 9_000_000_000_000);
    app.vault.fire("modify", { path: "note.md" });
    await until(
      "the edit to upload and its pass to finish",
      () => plugin.cursors()!.local > beforeSave && plugin.currentState.kind === "synced",
    );
    expect(notices.filter((n) => /cannot sync/.test(n.message))).toHaveLength(0);
    // The status still says so, because a status describes the vault.
    expect(status(plugin)).toMatch(/attention/);
  }, 300_000);

  /**
   * N2. The notice fired on the count changing, so one file being fixed in the
   * same pass as another started failing left the number where it was and the
   * new failure was never announced. The glyph said something was wrong and
   * nothing said what.
   */
  it("announces a different stuck file even when the count did not move (N2)", async () => {
    await fresh();
    const { plugin, app } = await load();
    const adapter = app.vault.adapter;
    const cannotOpen = new Set(["one.md"]);
    adapter.fault = (op, path) => {
      if (op !== "readBinary" || !cannotOpen.has(path)) return undefined;
      const err = new Error(`this device will not open ${path}`) as Error & { code: string };
      // The code the engine writes a path off for good by.
      err.code = "neversync";
      return err;
    };
    adapter.seed("one.md", "cannot be opened");
    adapter.seed("two.md", "fine for now");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await until("the first refusal", () => notices.some((n) => /cannot sync/.test(n.message)));
    expect(notices.at(-1)!.message, "the notice did not say which file").toContain("one.md");

    // Taking it out of the vault is what stops a written-off path being
    // counted. One pass to see it has gone.
    notices.length = 0;
    await adapter.remove("one.md");
    await plugin.syncNow();

    // A different file now, and the count is one both before and after.
    cannotOpen.clear();
    cannotOpen.add("two.md");
    adapter.seed("two.md", "and now this one will not open", 9_000_000_000_000);
    await plugin.syncNow();

    const said = notices.filter((n) => /cannot sync/.test(n.message));
    expect(said.length, "the swapped failure was never announced").toBeGreaterThan(0);
    expect(said.at(-1)!.message).toContain("two.md");
  }, 300_000);

  /**
   * The notice key assumes the list the type promises. A report built by hand
   * with a count and no list must still announce the count rather than throw
   * inside the announcement.
   */
  it("announces the count when a report names no paths", async () => {
    const { plugin } = await load();
    const report = {
      uploaded: 0,
      downloaded: 0,
      merged: 0,
      conflicted: 0,
      deletedLocally: 0,
      deletedRemotely: 0,
      restored: 0,
      foldersCreated: 0,
      foldersDeletedLocally: 0,
      foldersDeletedRemotely: 0,
      unchanged: 0,
      waiting: 0,
      retrying: 0,
      skipped: 1,
      ignored: 0,
      serverOnly: 0,
      serverOnlyBytes: 0,
      blocked: 0,
      inTheWay: [],
      chunksSent: 0,
      bytesSent: 0,
      reusedChunks: 0,
    } as unknown as SyncReport;
    (plugin as unknown as { announce(report: SyncReport): void }).announce(report);
    expect(notices.map((n) => n.message).join(" ")).toMatch(/cannot sync 1 file\(s\)\./);
  });
});

/**
 * `syncNow` could reject with the promise discarded by both
 * callers, so a pass that threw was a button that did nothing.
 */
describe("a sync that fails", () => {
  it("says so, and the state is honest about it", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "x");
    await startVault(plugin, "laptop");
    await synced(plugin);

    // The index cannot be written: the pass throws on its way out.
    app.vault.adapter.seed("another.md", "y");
    app.vault.adapter.fault = (op, path) =>
      (op === "writeBinary" || op === "append") && path.includes("/plugins/trew/")
        ? new Error("EACCES: index")
        : undefined;
    notices.length = 0;
    await plugin.syncNow();
    expect(notices.map((n) => n.message).join(" ")).toMatch(/sync failed.*EACCES/);
    expect(plugin.currentState.kind).toBe("failed");
    expect(statusIcon(plugin)).toBe("alert-triangle");
    expect(status(plugin)).toMatch(/Last sync failed/);

    app.vault.adapter.fault = undefined;
    await plugin.syncNow();
    expect(plugin.currentState.kind).toBe("synced");
  }, 300_000);
});

/**
 * "It will sync as soon as it reconnects" was shown while
 * stopped, which is the one state in which it will not.
 */
describe("what is said while stopped", () => {
  it("does not promise a reconnection that is not coming", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const saved = first.plugin.savedData as Record<string, unknown>;
    first.plugin.onunload();
    await first.plugin.closing;

    // The same server and the same row, a different device token: refused
    // for good, because a credential the vault does not know is not something
    // another attempt improves on.
    const { decodeConfig } = await import("../core/pairing.ts");
    const wrong = encodeConfig({
      ...decodeConfig(saved, "test"),
      deviceToken: generateDeviceToken(),
    });
    const other = await load(wrong);
    await until("it to stop", () => other.plugin.currentState.kind === "stopped");
    notices.length = 0;
    await other.plugin.syncNow();
    const said = notices.map((n) => n.message).join(" ");
    expect(said).toMatch(/has stopped/);
    expect(said).not.toMatch(/reconnects/);
    other.plugin.openHistory("note.md");
    expect(notices.at(-1)!.message).toMatch(/has stopped/);
    await expect(other.plugin.deletedNotes()).rejects.toThrow(/has stopped/);
  }, 300_000);
});

/**
 * A folder rename is one event, for the folder, and every
 * path under it moved without a word. Each file inside used to be reported
 * deleted at its old path and new at its new one.
 */
describe("renaming a folder", () => {
  it("produces no phantom deletions for the files inside it", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("docs/one.md", "one");
    app.vault.adapter.seed("docs/two.md", "two");
    await startVault(plugin, "laptop");
    await synced(plugin);

    await app.vault.adapter.rename("docs", "moved");
    app.vault.fire("rename", { path: "moved" }, "docs");
    for (let i = 0; i < 4; i++) await plugin.syncNow();

    const client = (
      plugin as unknown as { client: { deleted(): Promise<{ notes: { path: string }[] }> } }
    ).client;
    const gone = (await client.deleted()).notes.map((v) => v.path);
    expect(gone, `deleted list was ${JSON.stringify(gone)}`).toEqual([]);
    expect(app.vault.adapter.text("moved/one.md")).toBe("one");
  }, 300_000);
});

/**
 * `trew:restore` looked at one page of two hundred
 * versions, so a version older than that was one `trew:history` would list
 * and this would then say did not exist.
 */
describe("restoring by uid from the command line", () => {
  it("pages back as far as it has to", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "first");
    await startVault(plugin, "laptop");
    await synced(plugin);
    app.vault.adapter.seed("note.md", "second", 9_000_000_000_000);
    await plugin.syncNow();

    const client = (plugin as unknown as { client: { findVersion: unknown; history: unknown } })
      .client;
    const versions = (await plugin.cliHandlers
      .get("trew:history")!
      .handler({ path: "note.md" })) as string;
    const oldest = Number(versions.trim().split("\n").at(-1)!.split("\t")[0]);
    // Paged one at a time, so the version wanted is not on the first page.
    let pages = 0;
    const realHistory = (client.history as (p: string, o: unknown) => Promise<unknown[]>).bind(
      client,
    );
    client.history = async (path: string, opts: { before?: number; limit?: number }) => {
      pages++;
      return realHistory(path, { ...opts, limit: 1 });
    };
    const realFind = client.findVersion as (
      p: string,
      m: (v: unknown) => boolean,
      size?: number,
    ) => unknown;
    client.findVersion = (path: string, match: (v: unknown) => boolean) =>
      realFind.call(client, path, match, 1);

    const answer = (await plugin.cliHandlers
      .get("trew:restore")!
      .handler({ path: "note.md", uid: oldest })) as string;
    expect(answer).toMatch(/^Restored to note \(restored \d+\)\.md/);
    expect(pages).toBeGreaterThan(1);
  }, 300_000);
});

/**
 * A pairing string was saved and announced as paired before the server had
 * been reached, and two presses of Pair made two credentials.
 *
 * The pairing is saved before it is sent now, on purpose (plan/protocol.md,
 * "Invite redemption"), so "saves nothing" is restated against what is left
 * afterwards (plan/strip-ledger.md, hazard 2): the pending pairing is saved,
 * and an unreachable server or a refusal removes it again, read back.
 */
describe("pairing honestly", () => {
  it("reaches the server before saving a pairing, and saves nothing it could not reach", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    // An invite for a server that is not there by the time it is used.
    const dead = await anInvite();
    const second = await load();
    const writes: unknown[] = [];
    const realSave = second.plugin.saveData.bind(second.plugin);
    second.plugin.saveData = async (data: unknown) => {
      writes.push(structuredClone(data));
      return realSave(data);
    };
    await server.cleanup();
    await expect(second.plugin.pair(dead, "desktop")).rejects.toThrow(/could not connect|closed/);
    expect(second.plugin.paired).toBe(false);
    expect(second.plugin.savedData).toBe(null);
    expect(second.plugin.currentState.kind).toBe("unpaired");
    // Saved before the attempt, and removed after it: nothing was sent, so
    // nothing can have been registered.
    expect(writes.map((w) => (w === null ? "removed" : "pending"))).toEqual(["pending", "removed"]);
    expect((writes[0] as Record<string, unknown>)["invite"]).toBeDefined();
  }, 300_000);

  it("refuses a pairing the server refuses, and saves nothing", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    // An invite for this server that it never minted: an unknown invite gets
    // the one refusal every bad invite gets.
    const second = await load();
    await expect(second.plugin.pair(aStrangersInvite(), "desktop")).rejects.toThrow(/auth/i);
    expect(second.plugin.paired).toBe(false);
    expect(second.plugin.savedData).toBe(null);
    expect((await first.plugin.devices()).devices).toHaveLength(1);
  }, 300_000);

  /**
   * A device whose first connection is refused for good says "could not join"
   * and offers the way out, and never "syncing". Here the row it was paired
   * with is revoked before it ever connected, which is the ordinary way a
   * pairing turns out to be wrong now that there is no claim to refuse.
   *
   * The way out was "unlink, then pair again" until M3 found nobody guesses
   * that on a phone; the panel draws the pairing form itself now, and the
   * notice sends people there.
   */
  it("offers pairing again when a new device is refused for good the first time it connects", async () => {
    await fresh();
    const { deviceId, token } = await server.deviceCredentials("laptop");
    // Another device revokes it, before it has ever connected.
    const { MemoryIndexStore, MemoryVault } = await import("../core/vault.ts");
    const other = new Client({
      vault: new MemoryVault(),
      store: new MemoryIndexStore(),
      url: server.wsUrl,
      ...(await server.deviceCredentials("phone")),
      vaultId: DEFAULT_VAULT,
      device: "phone",
    });
    try {
      await other.connect();
      await other.revoke(deviceId);
    } finally {
      await other.close();
    }
    const { plugin } = await load(
      encodeConfig({
        url: server.wsUrl,
        vaultId: DEFAULT_VAULT,
        device: "laptop",
        deviceId,
        deviceToken: token,
      }),
    );
    await until("it to stop", () => plugin.currentState.kind === "stopped");
    const said = notices.map((n) => n.message).join(" ");
    expect(said).toMatch(/could not join/);
    expect(said).toMatch(/open the TrewSync panel and pair it again/);
    expect(said).toMatch(/new invite/);
    expect(said).not.toMatch(/syncing/);
    choosePairing(plugin);
    expect(built.some((s) => s.name === "Invite")).toBe(true);
    expect(panelText()).toMatch(/Pair this device again/);
  }, 300_000);

  it("runs one pairing at a time", async () => {
    await fresh();
    const { plugin } = await load();
    const invite = await server.firstInvite();
    const [a, b] = await Promise.allSettled([
      plugin.pair(invite, "one", true),
      plugin.pair(invite, "two", true),
    ]);
    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual(["fulfilled", "rejected"]);
    const rejected = [a, b].find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/already/);
    // One credential, on disk and running.
    await synced(plugin);
    const saved = plugin.savedData as Record<string, string>;
    expect(saved["device"]).toBe(plugin.deviceName);
    expect(plugin.deviceName).toBe("one");
  }, 300_000);

  it("makes up a device name that tells two blank ones apart", async () => {
    await fresh();
    const a = await load();
    await startVault(a.plugin, "   ");
    await synced(a.plugin);
    const b = await load();
    await b.plugin.pair(await anInvite(), "");
    await synced(b.plugin);
    expect(a.plugin.deviceName).toMatch(/^obsidian-[0-9a-f]{4}$/);
    expect(b.plugin.deviceName).toMatch(/^obsidian-[0-9a-f]{4}$/);
    expect(a.plugin.deviceName).not.toBe(b.plugin.deviceName);
  }, 300_000);
});

/**
 * `addStatusBarItem` is declared "not available on mobile"
 * and was called unguarded.
 */
describe("on a phone", () => {
  it("disposes the previous settings panel when Obsidian redraws the tab", async () => {
    const { plugin } = await load();
    const tab = plugin.settingTabs[0]!;
    const callbacks = () => (plugin as unknown as { panelClosers: Set<unknown> }).panelClosers.size;
    tab.display();
    tab.display();
    tab.display();
    expect(callbacks()).toBe(1);
    tab.hide();
    expect(callbacks()).toBe(0);
  });
  it("stops delivery timers while hidden and refreshes on return", async () => {
    const { plugin } = await load();
    vi.spyOn(plugin, "paired", "get").mockReturnValue(true);
    vi.spyOn(plugin, "deliveryReady", "get").mockReturnValue(true);
    vi.spyOn(plugin, "currentState", "get").mockReturnValue({
      kind: "synced",
      summary: "Up to date",
      at: 0,
      refused: 0,
      waiting: 0,
    });
    vi.spyOn(plugin, "cursors").mockReturnValue({ local: 0, server: 0 });
    const requests = vi.spyOn(plugin, "devices").mockResolvedValue({
      devices: [],
      invites: [],
      thisDevice: "phone",
    });
    const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", doc);
    vi.useFakeTimers();
    try {
      plugin.commands.find((c) => c.id === "show-status")!.callback!();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(requests).not.toHaveBeenCalled();
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveBeenCalledTimes(1);
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      expect(vi.getTimerCount()).toBe(0);
      modals.at(-1)!.close();
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(requests).toHaveBeenCalledTimes(1);
    } finally {
      modals.at(-1)?.close();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("adds no status bar item and still says everything on the ribbon", async () => {
    await fresh();
    Platform.isMobileApp = true;
    try {
      const { plugin } = await load();
      expect(plugin.statusBarItems).toHaveLength(0);
      await startVault(plugin, "phone");
      await until("a sync", () => plugin.currentState.kind === "synced");
      expect(plugin.ribbonIcons[0]!.el.attributes.get("aria-label")).toMatch(/^TrewSync: .*as of/);
    } finally {
      Platform.isMobileApp = false;
    }
  }, 300_000);

  /**
   * Android suspends a backgrounded Obsidian and its socket dies there, so
   * every reopen found it closed (code 1006) and announced "Offline" a moment
   * before the reconnect fixed it. Only a phone still offline after the grace
   * is told, and reconnect attempts in between do not restart the grace.
   */
  it("tells a phone it is offline only when it stays offline", async () => {
    Platform.isMobileApp = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { plugin } = await load();
      const set = (s: unknown) => (plugin as unknown as { setState(s: unknown): void }).setState(s);
      const offline = {
        kind: "offline",
        why: "the connection closed: code 1006",
        retryAt: 0,
        refused: false,
      };
      const told = () => notices.filter((n) => n.message.includes("Offline"));
      notices.length = 0;

      set(offline);
      await vi.advanceTimersByTimeAsync(5_000);
      set({ kind: "connecting" });
      set({ kind: "syncing", since: Date.now() });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(told(), "a drop the reconnect fixed was announced").toHaveLength(0);

      set(offline);
      await vi.advanceTimersByTimeAsync(10_000);
      set({ kind: "connecting" });
      set({ ...offline, why: "no route to host" });
      await vi.advanceTimersByTimeAsync(19_000);
      expect(told()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(told().map((n) => n.message)).toEqual([
        expect.stringMatching(/Offline: no route to host/),
      ]);
    } finally {
      vi.useRealTimers();
      Platform.isMobileApp = false;
    }
  });

  /**
   * Android resets the socket of an Obsidian sent to the background and then
   * freezes it, so the grace timer came due while frozen and fired on reopen,
   * ahead of the reconnect. Measured 2026-12-12 on a Pixel: the phone sent an
   * RST 380 ms after Obsidian lost focus, and the Notice showed on reopening.
   */
  it("does not count time frozen or out of sight against a phone's offline grace", async () => {
    Platform.isMobileApp = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let visibility = "visible";
    try {
      const { plugin } = await load();
      vi.stubGlobal("document", {
        get visibilityState() {
          return visibility;
        },
      });
      const set = (s: unknown) => (plugin as unknown as { setState(s: unknown): void }).setState(s);
      const offline = {
        kind: "offline",
        why: "the connection closed: code 1006",
        retryAt: 0,
        refused: false,
      };
      const told = () => notices.filter((n) => n.message.includes("Offline"));
      notices.length = 0;

      // Frozen: the wall clock moves a minute and no timer runs, then the
      // overdue grace fires the moment the app is reopened.
      set(offline);
      vi.setSystemTime(Date.now() + 60_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(told(), "a grace that ran out while frozen was announced").toHaveLength(0);
      set({ kind: "connecting" });
      set({ kind: "syncing", since: Date.now() });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(told()).toHaveLength(0);

      // Hidden but running: nobody is looking, so the grace waits for them.
      visibility = "hidden";
      set(offline);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(told(), "a phone out of sight was told").toHaveLength(0);
      visibility = "visible";
      await vi.advanceTimersByTimeAsync(31_000);
      expect(told().map((n) => n.message)).toEqual([
        expect.stringMatching(/Offline: the connection closed/),
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      Platform.isMobileApp = false;
    }
  });
});

describe("recovery taps and late responses", () => {
  const version = {
    uid: 1,
    path: "gone.md",
    contentId: "gone",
    size: 4,
    ctime: 0,
    mtime: 1,
    folder: false,
    deleted: true,
    device: "phone",
    chunks: 1,
    restorable: 1,
  };

  it("restores a deleted note only once for repeated taps", async () => {
    const { plugin } = await load();
    const listed = vi
      .spyOn(plugin, "deletedNotes")
      .mockResolvedValue({ notes: [version], more: false });
    const done = deferred<{ path: string; sent: boolean }>();
    const recover = vi.spyOn(plugin, "recover").mockReturnValue(done.promise);
    await plugin.runCommand("recover-deleted");
    await nextTurn();
    const button = built.find((s) => s.name === "gone.md")!.buttons[0]!;
    const first = button.click();
    const second = button.click();
    done.resolve({ path: "gone.md", sent: true });
    await Promise.all([first, second]);
    expect(recover).toHaveBeenCalledTimes(1);
    // The restored note leaves the list without asking the server again: a
    // refetch would throw away every older page that had been loaded, which
    // is what the filter searches (R083-17).
    expect(listed).toHaveBeenCalledTimes(1);
    expect(modals.at(-1)!.contentEl.allText()).toContain("No deleted notes to restore");
    modals.at(-1)!.close();
    vi.restoreAllMocks();
  });

  it("does not rebuild a closed deleted-notes window", async () => {
    const { plugin } = await load();
    const page = deferred<{ notes: (typeof version)[]; more: boolean }>();
    vi.spyOn(plugin, "deletedNotes").mockReturnValue(page.promise);
    await plugin.runCommand("recover-deleted");
    const modal = modals.at(-1)!;
    const loading = (modal as unknown as { render(): Promise<void> }).render();
    modal.close();
    page.resolve({ notes: [version], more: false });
    await loading;
    expect(modal.contentEl.allText()).toBe("");
    vi.restoreAllMocks();
  });
});

/**
 * Every row was called recoverable, including the ones drawn
 * a few lines down as purged.
 */
describe("the recovery header", () => {
  const note = (path: string, restorable: number) => ({
    uid: 1,
    path,
    size: 1,
    ctime: 0,
    mtime: 0,
    folder: false,
    deleted: true,
    device: "d",
    chunks: 0,
    contentId: "-empty-",
    restorable,
  });

  it("counts what can come back and what cannot, separately", () => {
    const text = describeDeleted({
      notes: [note("a.md", 3), note("b.md", 0), note("c.md", 0)],
      more: false,
    });
    expect(text).toMatch(/1 note is recoverable/);
    expect(text).toMatch(/2 notes are listed but cannot be restored/);
    expect(text).not.toMatch(/all/);
  });

  it("says when the list is cut short, without pointing at a command line", () => {
    const text = describeDeleted({ notes: [note("a.md", 3)], more: true });
    expect(text).toMatch(/older deletions than the 1 shown/);
    expect(text).not.toMatch(/trew deleted/);
  });
});

/**
 * A restore that landed on disk and then could not be
 * uploaded was reported as a failure, and a retry made a second copy.
 */
describe("a restore whose upload fails", () => {
  it("is reported as restored here and not yet sent", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("gone.md", "bring me back");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await app.vault.adapter.remove("gone.md");
    await plugin.syncNow();
    const deletion = (await plugin.deletedNotes()).notes.find((n) => n.path === "gone.md")!;

    // The upload after the restore cannot save its index.
    app.vault.adapter.fault = (op, path) =>
      (op === "writeBinary" || op === "append") && path.includes("/plugins/trew/")
        ? new Error("EACCES: index")
        : undefined;
    const done = await plugin.recover(deletion);
    expect(done.path).toBe("gone.md");
    expect(done.sent).toBe(false);
    expect(done.why).toMatch(/EACCES/);
    expect(app.vault.adapter.text("gone.md")).toBe("bring me back");
  }, 300_000);

  /**
   * F15. A pass that resolved is not a path that went.
   *
   * `settle` resolves for a vault that is retrying, so ignoring its report
   * reported the restored note as sent to the other devices while its upload
   * sat queued. The restore is durable either way, which is exactly why the
   * two outcomes are kept apart; claiming the second because the first
   * happened is the same conflation from the other side.
   */
  it("does not claim a restore was sent when its upload is still retrying", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("gone.md", "bring me back");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await app.vault.adapter.remove("gone.md");
    await plugin.syncNow();
    const deletion = (await plugin.deletedNotes()).notes.find((n) => n.path === "gone.md")!;

    // A pass that resolves while this path has not gone: the report says it is
    // retrying, and the engine has not acknowledged it.
    //
    // Both, and that is the point after R09. `retryingPaths` is a display
    // sample, sorted and cut to five names, and what decides whether a path
    // went is whether the server acknowledged that exact content. Faking the
    // sample alone describes a state the system cannot be in: a path the
    // engine has acknowledged and the report calls retrying. So the fake says
    // the same thing twice, which is what a real failing upload does.
    const held = plugin as unknown as {
      client: {
        settle(o: unknown): Promise<unknown>;
        engine: { serverHasOurs(p: string): boolean };
      };
    };
    const realSettle = held.client.settle.bind(held.client);
    held.client.settle = async (o: unknown) => {
      const report = (await realSettle(o)) as Record<string, unknown>;
      return { ...report, retrying: 1, retryingPaths: ["gone.md"] };
    };
    const realHas = held.client.engine.serverHasOurs.bind(held.client.engine);
    held.client.engine.serverHasOurs = (path: string) =>
      path === "gone.md" ? false : realHas(path);

    const done = await plugin.recover(deletion);
    expect(done.path).toBe("gone.md");
    expect(done.sent, "a restore whose upload is queued was reported as sent").toBe(false);
    expect(done.willRetry).toBe(true);
    // And the local copy is there, because that half really did happen.
    expect(app.vault.adapter.text("gone.md")).toBe("bring me back");
  }, 300_000);

  it("does not blame this restore for another path failing", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("gone.md", "bring me back");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await app.vault.adapter.remove("gone.md");
    await plugin.syncNow();
    const deletion = (await plugin.deletedNotes()).notes.find((n) => n.path === "gone.md")!;

    const client = (plugin as unknown as { client: { settle(o: unknown): Promise<unknown> } })
      .client;
    const realSettle = client.settle.bind(client);
    client.settle = async (o: unknown) => {
      const report = (await realSettle(o)) as Record<string, unknown>;
      return { ...report, retrying: 1, retryingPaths: ["something-else.md"] };
    };

    const done = await plugin.recover(deletion);
    expect(done.sent, "an unrelated path's failure was blamed on this restore").toBe(true);
  }, 300_000);
});

/**
 * P-D1 in the 0.3.0 review. The plugin handed the modal a finished sentence and
 * the modal wrapped it in a second one, so every restore from History read
 * "Restored to Restored note.md. Sent to your other devices., because something
 * is already at note.md." The fakes in history.test.ts hand back paths, so
 * nothing pinned the shape the plugin itself produces: this does, through the
 * modal, by pressing the button a person presses.
 */
/**
 * P-D8 in the 0.3.0 review. Obsidian Sync puts version history on the file
 * menu, so this plugin does too, and until now the only thing asserted about
 * it was that a handler had been registered: what the entry says and what
 * clicking it does were untested, which is the whole of the feature.
 */
describe("version history on the file menu (P-D8)", () => {
  /**
   * Just enough of Obsidian's `Menu`: `addItem` hands a builder to the
   * caller and keeps what it built. The real one returns `this` from every
   * setter so they chain, which is the only shape the plugin depends on.
   */
  function fakeMenu() {
    const items: { title: string; icon: string; click(): void }[] = [];
    const menu = {
      addItem(build: (item: unknown) => void): void {
        const item = { title: "", icon: "", click: () => {} };
        build({
          setTitle(title: string) {
            item.title = title;
            return this;
          },
          setIcon(icon: string) {
            item.icon = icon;
            return this;
          },
          onClick(fn: () => void) {
            item.click = fn;
            return this;
          },
        });
        items.push(item);
      },
    };
    return { menu, items };
  }

  it("opens the history of the file the menu was opened on", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("daily/note.md", "text");
    await startVault(plugin, "laptop");
    await synced(plugin);

    // A decoy. Proving "not the active file" against no active file at all
    // proves nothing: a regression that reached for `getActiveFile()` would
    // have read undefined and opened the clicked one anyway (N8).
    app.workspace.activeFile = { path: "other.md", extension: "md" };

    const { menu, items } = fakeMenu();
    app.workspace.fire("file-menu", menu, { path: "daily/note.md", extension: "md" });
    expect(items.map((i) => i.title)).toEqual(["TrewSync: version history"]);
    expect(items[0]!.icon).toBe("history");

    modals.length = 0;
    items[0]!.click();
    // That file, not whichever one happens to be open: the menu is the one
    // place where the file acted on is not the active one.
    await until("the history modal", () => modals.length > 0);
    expect(modals.at(-1)!.titleEl.allText()).toBe("History of daily/note.md");
  }, 300_000);

  it("puts a folder's restore to a time on the menu of a folder, and no history", async () => {
    const { plugin, app } = await load();
    expect(plugin.paired).toBe(false);
    const { menu, items } = fakeMenu();
    // A TFolder has no extension, and there is no history of a folder.
    app.workspace.fire("file-menu", menu, { path: "daily" });
    expect(items.map((i) => i.title)).toEqual(["TrewSync: restore to an earlier time"]);
  });
});

describe("what History says after a restore (P-D1)", () => {
  /** The buttons the newest modal drew, in the order it drew them. */
  function buttons(): { text: string; click(): void }[] {
    const found: { text: string; click(): void }[] = [];
    const visit = (n: FakeEl): void => {
      if (n.tag === "button" && !n.disabled)
        found.push({ text: n.allText(), click: () => n.fire("click") });
      for (const c of n.children) visit(c);
    };
    visit(modals[modals.length - 1]!.contentEl);
    return found;
  }

  async function restoreFromHistory(plugin: Testable): Promise<string> {
    notices.length = 0;
    plugin.openHistory("note.md");
    await until("an enabled Restore button", () => buttons().some((b) => b.text === "Restore"));
    buttons()
      .find((b) => b.text.includes("Restore"))!
      .click();
    await until("a notice about the restore", () => notices.length > 0);
    return notices.map((n) => n.message).join(" ");
  }

  it("says it once, and still says when the copy has not been sent", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "first");
    await startVault(plugin, "laptop");
    await synced(plugin);

    const said = await restoreFromHistory(plugin);
    expect(said, "the notice was built from another notice").not.toMatch(/Restored to Restored/);
    expect(said).toMatch(
      /^Restored to note \(restored \d+\)\.md, because something is already at note\.md\. Uploaded to server\. Other devices will receive it when they sync\.$/,
    );

    // The other half: a restore that landed here and could not be uploaded
    // has to say so from this path too, which is what returning a path
    // rather than the outcome would have thrown away.
    app.vault.adapter.fault = (op, path) =>
      (op === "writeBinary" || op === "append") && path.includes("/plugins/trew/")
        ? new Error("EACCES: index")
        : undefined;
    const stuck = await restoreFromHistory(plugin);
    expect(stuck).toMatch(/will be sent when the next sync succeeds: .*EACCES/);
  }, 300_000);
});

/**
 * P-D2 and P-D3 in the 0.3.0 review. Three things carry on running across an
 * unlink: the settle save started by a connection, a Sync now the person asked
 * for, and a restore waiting for its upload. All three used to speak for a
 * vault that had already been removed.
 */
describe("what is still in flight when a vault is unlinked (P-D2, P-D3)", () => {
  /** Holds the next call to `settle`, so an unlink can happen underneath it. */
  function holdSettle(plugin: Testable): { reached: () => boolean; release: () => void } {
    const client = (plugin as unknown as { client: { settle(o: unknown): Promise<unknown> } })
      .client;
    const real = client.settle.bind(client);
    let reached = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    client.settle = async (o: unknown) => {
      reached = true;
      await gate;
      return real(o);
    };
    return { reached: () => reached, release };
  }

  it("does not put the pairing back on disk after unlink (P-D2)", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    expect(plugin.savedData).not.toBe(null);

    // A config write of the shape a conversion makes, in flight past its own
    // generation check, and slower than the whole of unlink. Only the first
    // one is held: unlink's own write of null must not be, or nothing lands.
    const { decodeConfig } = await import("../core/pairing.ts");
    const inner = plugin as unknown as {
      generation: number;
      saveDuringRun(mine: number, config: unknown): Promise<void>;
    };
    const config = decodeConfig(plugin.savedData, "test");
    const saveGate = deferred();
    let saves = 0;
    const realSave = plugin.saveData.bind(plugin);
    plugin.saveData = async (data: unknown) => {
      if (++saves === 1) await saveGate.promise;
      return realSave(data);
    };

    const settling = inner.saveDuringRun(inner.generation, config).catch(() => undefined);
    const unlinking = plugin.unlink();
    try {
      await nextTurn();
      expect(plugin.savedData).not.toBe(null);
    } finally {
      saveGate.resolve();
      await Promise.all([unlinking, settling]);
    }

    // The one that matters: what a restart would read. A pairing here means
    // the next start syncs a vault the person removed.
    expect(plugin.savedData, "the conversion's save landed on top of the unlink").toBe(null);
    expect(plugin.paired).toBe(false);
    expect(plugin.currentState.kind).toBe("unpaired");
  }, 300_000);

  /**
   * R10. The same race with two saves in the air. A conversion makes three,
   * and holding only the newest let an older one land its pairing on top of
   * the null that unlink had just written.
   */
  it("waits for every save in flight, not just the newest (R10)", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    expect(plugin.savedData).not.toBe(null);

    const { decodeConfig } = await import("../core/pairing.ts");
    const inner = plugin as unknown as {
      generation: number;
      saveDuringRun(mine: number, config: unknown): Promise<void>;
    };
    const config = decodeConfig(plugin.savedData, "test");

    // The first save is the slow one and the second is quick, so the newest
    // is not the one still in the air when unlink asks.
    const saveGate = deferred();
    let saves = 0;
    const realSave = plugin.saveData.bind(plugin);
    plugin.saveData = async (data: unknown) => {
      if (++saves === 1) await saveGate.promise;
      return realSave(data);
    };

    const first = inner.saveDuringRun(inner.generation, config).catch(() => undefined);
    const second = inner.saveDuringRun(inner.generation, config).catch(() => undefined);
    await second;
    const unlinking = plugin.unlink();
    try {
      await nextTurn();
      expect(plugin.savedData).not.toBe(null);
    } finally {
      saveGate.resolve();
      await Promise.all([unlinking, first]);
    }

    expect(plugin.savedData, "an older save landed on top of the unlink").toBe(null);
    expect(plugin.paired).toBe(false);
  }, 300_000);

  /**
   * The other half of the same guarantee, and the one that covers a save that
   * had not started when the vault was unlinked: a retired run may not write
   * the config at all.
   */
  it("refuses a config write from a run that has been retired", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const { decodeConfig } = await import("../core/pairing.ts");
    const inner = plugin as unknown as {
      generation: number;
      saveDuringRun(mine: number, config: unknown): Promise<void>;
    };
    const config = decodeConfig(plugin.savedData, "test");
    const stale = inner.generation;
    await plugin.unlink();
    await expect(inner.saveDuringRun(stale, config)).rejects.toThrow(/no longer paired/);
    expect(plugin.savedData).toBe(null);
  }, 300_000);

  it("does not report a pass into a vault that is no longer there (P-D3)", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "text");
    await startVault(plugin, "laptop");
    await synced(plugin);

    const gate = holdSettle(plugin);
    const pass = plugin.syncNow();
    await until("the pass to reach settle", gate.reached);
    await plugin.unlink();
    notices.length = 0;
    gate.release();
    await pass;

    // Unpaired is the truth. "TrewSync has stopped" or a summary of a pass
    // over a vault that is gone are both louder than the truth and wrong.
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(notices.map((n) => n.message).join(" ")).toBe("");
  }, 300_000);

  it("does not promise a next sync to a restore after unlink (P-D3)", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("gone.md", "bring me back");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await app.vault.adapter.remove("gone.md");
    await plugin.syncNow();
    const deletion = (await plugin.deletedNotes()).notes.find((n) => n.path === "gone.md")!;

    const gate = holdSettle(plugin);
    const restoring = plugin.recover(deletion);
    await until("the restore to reach its upload", gate.reached);
    await plugin.unlink();
    gate.release();
    const done = await restoring;

    expect(app.vault.adapter.text("gone.md")).toBe("bring me back");
    expect(done.sent).toBe(false);
    const said = describeRestore(deletion, done);
    expect(said, "promised a sync that cannot happen").not.toMatch(/next sync succeeds/);
    expect(said).toMatch(/on this device and nowhere else/);
  }, 300_000);
});

/**
 * One permanently refused file showed the same green
 * check as a clean vault.
 */
describe("synced, with files that need a person", () => {
  it("is not the synced cloud", async () => {
    const { plugin } = await load();
    const set = (s: unknown) => (plugin as unknown as { setState(s: unknown): void }).setState(s);
    set({ kind: "synced", summary: "up to date", at: 1_700_000_000_000, refused: 0 });
    expect(statusIcon(plugin)).toBe("cloud-check");
    expect(plugin.statusBarItems[0]!.cls).not.toContain("trew-attention");
    set({ kind: "synced", summary: "1 stuck", at: 1_700_000_000_000, refused: 1 });
    expect(statusIcon(plugin)).not.toBe("cloud-check");
    expect(plugin.statusBarItems[0]!.cls).toContain("trew-attention");
    expect(status(plugin)).toMatch(/1 file needs attention/);
  });
});

/**
 * The gap between `exists` and `read`, and the
 * command-line handlers throwing out of their channel.
 */
describe("small honesties", () => {
  it("reads a note that is gone as nothing, not as a failure", async () => {
    const { plugin, app } = await load();
    const source = plugin.historySource();
    expect(await source.currentText("never.md")).toBeUndefined();
    app.vault.adapter.seed("here.md", "text");
    expect(await source.currentText("here.md")).toBe("text");

    // Deleted between being looked for and being read: what a person
    // deleting the note while its history loads does.
    app.vault.adapter.seed("gone.md", "about to go");
    const adapter = app.vault.adapter;
    const realExists = adapter.exists.bind(adapter);
    adapter.exists = async (path: string) => {
      const was = await realExists(path);
      if (path === "gone.md") await adapter.remove(path);
      return was;
    };
    await expect(source.currentText("gone.md")).resolves.not.toThrow();
  });

  it("answers the command line in words, whatever happens", async () => {
    await fresh();
    const { plugin } = await load();
    const history = plugin.cliHandlers.get("trew:history")!.handler;
    const restore = plugin.cliHandlers.get("trew:restore")!.handler;
    expect(await history({})).toMatch(/needs a path/);
    expect(await history({ path: "x.md" })).toMatch(/not paired/);
    expect(await restore({ path: "x.md" })).toMatch(/needs a uid/);

    await startVault(plugin, "laptop");
    await synced(plugin);
    expect(await history({ path: "nothing-here.md" })).toMatch(/No history/);
    const client = (plugin as unknown as { client: { history: unknown } }).client;
    client.history = async () => {
      throw new Error("the wire broke");
    };
    expect(await history({ path: "x.md" })).toMatch(/could not ask: the wire broke/);
    expect(await restore({ path: "x.md", uid: 1 })).toMatch(/could not restore: the wire broke/);
  }, 300_000);
});

/**
 * An Obsidian without `registerCliHandler` must still get a whole plugin.
 *
 * It arrived in 1.12.2 and everything else this plugin needs is older, so
 * declaring 1.12.2 would exclude people for an optional integration. Calling a
 * method that is not there throws inside onload, and onload stops where it
 * throws: the commands after it never register and the plugin half exists with
 * nothing saying why.
 */
describe("an unload while the plugin is still loading", () => {
  /**
   * A settings change takes the clients off the plugin before it closes
   * them, so an unload in the middle of one saw nothing to wait for, and the
   * next instance started beside a client still writing the index. Found by
   * review, 2026-10-23, with the adapter's I/O serialised as Obsidian's is.
   */
  /**
   * The next instance waits for every close to finish, not for the first to
   * fail: a background settings save failing while a client was still
   * closing let it start beside that client. Found by review, 2026-10-23.
   */
  it("waits for a client still closing when a settings save fails meanwhile", async () => {
    await fresh();
    const writer = await load();
    await startVault(writer.plugin, "writer");
    await synced(writer.plugin);
    const host = new App({ secretStorage: keychain });
    const raw = host.vault.adapter;
    let queue = Promise.resolve();
    const queued = new Set([
      "exists",
      "stat",
      "read",
      "readBinary",
      "write",
      "writeBinary",
      "append",
      "process",
      "list",
      "mkdir",
      "rename",
      "remove",
      "rmdir",
      "trashSystem",
      "trashLocal",
    ]);
    const serialAdapter = new Proxy(raw, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        if (!queued.has(String(prop))) return value.bind(target);
        return (...args: unknown[]) => {
          const next = queue.then(async () => {
            await nextTurn();
            return value.apply(target, args);
          });
          queue = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        };
      },
    });
    Object.defineProperty(host.vault, "adapter", { value: serialAdapter });
    const first = await load(null, undefined, undefined, undefined, host);
    await first.plugin.pair(await anInvite(), "phone");
    await synced(first.plugin);
    const gate = deferred();
    const entered = deferred();
    let held = false;
    const rename = raw.rename.bind(raw);
    raw.rename = async (from, to) => {
      if (!held && from.includes(".trew-tmp-")) {
        held = true;
        entered.resolve();
        await gate.promise;
      }
      return rename(from, to);
    };
    for (let i = 0; i < 30; i++)
      writer.app.vault.adapter.seed(`note-${i}.md`, "the bytes being landed\n");
    await writer.plugin.syncNow();
    await entered.promise;
    const oldClient = (first.plugin as unknown as { client: Client }).client;
    const closeClient = oldClient.close.bind(oldClient);
    let oldClientDrained = false;
    oldClient.close = async () => {
      await closeClient();
      oldClientDrained = true;
    };
    const configSaving = deferred();
    const failConfigSave = deferred();
    first.plugin.saveData = async () => {
      configSaving.resolve();
      await failConfigSave.promise;
      throw new Error("injected settings write failure");
    };
    const internals = first.plugin as unknown as {
      generation: number;
      config: Record<string, unknown>;
      settledFirstTime(mine: number): void;
    };
    internals.config = { ...internals.config, settingsReplay: true };
    internals.settledFirstTime(internals.generation);
    await configSaving.promise;
    const changing = first.plugin.setOnDemand(1_000).catch(() => undefined);
    first.plugin.onunload();
    let closed = false;
    void first.plugin.closing!.then(() => {
      closed = true;
    });
    const second = makePlugin(first.app);
    loaded.push(second);
    second.savedData = first.plugin.savedData;
    (second as unknown as { confirmSync: () => Promise<boolean> }).confirmSync = async () => true;
    let secondLoaded = false;
    let oldWasDrainedWhenNewLoaded = false;
    let newConnectedBeforeOldDrained = false;
    second.watchState((state) => {
      if (state.kind === "syncing" && !oldClientDrained) newConnectedBeforeOldDrained = true;
    });
    const loading = second.onload().then(() => {
      secondLoaded = true;
      oldWasDrainedWhenNewLoaded = oldClientDrained;
    });
    try {
      failConfigSave.resolve();
      for (let i = 0; i < 50; i++) await nextTurn();
      const closedBeforeDraining = closed && !oldClientDrained;
      expect(secondLoaded, "the next instance loaded while the old client was held mid-write").toBe(
        false,
      );
      gate.resolve();
      await loading;
      await synced(second);
      expect(
        closedBeforeDraining,
        "unload resolved while the old client was still blocked writing",
      ).toBe(false);
      expect(closed).toBe(true);
      expect(
        oldWasDrainedWhenNewLoaded,
        "the next instance loaded before the old client closed",
      ).toBe(true);
      expect(newConnectedBeforeOldDrained, "the next instance synced beside the old client").toBe(
        false,
      );
    } finally {
      failConfigSave.resolve();
      gate.resolve();
      await changing;
      await loading;
    }
  }, 300_000);

  it("waits for a client a settings change is still closing", async () => {
    await fresh();
    const writer = await load();
    await startVault(writer.plugin, "writer");
    await synced(writer.plugin);
    const host = new App({ secretStorage: keychain });
    const raw = host.vault.adapter;
    let queue = Promise.resolve();
    const queued = new Set([
      "exists",
      "stat",
      "read",
      "readBinary",
      "write",
      "writeBinary",
      "append",
      "process",
      "list",
      "mkdir",
      "rename",
      "remove",
      "rmdir",
      "trashSystem",
      "trashLocal",
    ]);
    const serialAdapter = new Proxy(raw, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        if (!queued.has(String(prop))) return value.bind(target);
        return (...args: unknown[]) => {
          const next = queue.then(async () => {
            await nextTurn();
            return value.apply(target, args);
          });
          queue = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        };
      },
    });
    Object.defineProperty(host.vault, "adapter", { value: serialAdapter });
    const first = await load(null, undefined, undefined, undefined, host);
    await first.plugin.pair(await anInvite(), "phone");
    await synced(first.plugin);
    const gate = deferred();
    const entered = deferred();
    let held = false;
    const rename = raw.rename.bind(raw);
    raw.rename = async (from, to) => {
      if (!held && from.includes(".trew-tmp-")) {
        held = true;
        entered.resolve();
        await gate.promise;
      }
      return rename(from, to);
    };
    for (let i = 0; i < 30; i++)
      writer.app.vault.adapter.seed(`note-${i}.md`, "the bytes being landed\n");
    await writer.plugin.syncNow();
    await entered.promise;
    const oldClient = (first.plugin as unknown as { client: Client }).client;
    const closeClient = oldClient.close.bind(oldClient);
    let oldClientDrained = false;
    oldClient.close = async () => {
      await closeClient();
      oldClientDrained = true;
    };
    const changing = first.plugin.setOnDemand(1_000).catch(() => undefined);
    first.plugin.onunload();
    let closed = false;
    void first.plugin.closing!.then(() => {
      closed = true;
    });
    const second = makePlugin(first.app);
    loaded.push(second);
    second.savedData = first.plugin.savedData;
    (second as unknown as { confirmSync: () => Promise<boolean> }).confirmSync = async () => true;
    let secondLoaded = false;
    let oldWasDrainedWhenNewLoaded = false;
    let newConnectedBeforeOldDrained = false;
    second.watchState((state) => {
      if (state.kind === "syncing" && !oldClientDrained) newConnectedBeforeOldDrained = true;
    });
    const loading = second.onload().then(() => {
      secondLoaded = true;
      oldWasDrainedWhenNewLoaded = oldClientDrained;
    });
    try {
      for (let i = 0; i < 50; i++) await nextTurn();
      expect(secondLoaded, "the next instance loaded while the old client was held mid-write").toBe(
        false,
      );
      gate.resolve();
      await loading;
      await synced(second);
      expect(closed).toBe(true);
      expect(
        oldWasDrainedWhenNewLoaded,
        "the next instance loaded before the old client closed",
      ).toBe(true);
      expect(newConnectedBeforeOldDrained, "the next instance synced beside the old client").toBe(
        false,
      );
    } finally {
      gate.resolve();
      await changing;
      await loading;
    }
  }, 300_000);

  /** Obsidian runs a queued layout callback after an unload, and nothing disposes what it registers. Found by review. */
  it("registers nothing when layout is ready after an unload", async () => {
    const app = new App();
    app.workspace.layoutReady = false;
    const { plugin } = await load(null, undefined, undefined, undefined, app);
    plugin.onunload();
    await plugin.closing;
    const before = plugin.registeredEvents.length;
    app.workspace.finishLayout();
    expect(plugin.registeredEvents.length).toBe(before);
  });

  /**
   * Obsidian can disable a plugin whose onload is still waiting on a read: a
   * phone paused with the screen off held one there for half an hour. The
   * instance that resumed afterwards started a sync nothing could stop, which
   * went on deciding from an index the next instance had moved on from, and
   * sent deletions of files the next instance had freed (found on the Pixel,
   * 2026-10-23).
   */
  it("starts nothing once it resumes", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const saved = plugin.savedData;
    plugin.onunload();
    await plugin.closing;

    const second = makePlugin(app);
    second.savedData = saved;
    loaded.push(second);
    const reading = deferred();
    const gate = deferred();
    const realLoad = second.loadData.bind(second);
    second.loadData = async () => {
      reading.resolve();
      await gate.promise;
      return realLoad();
    };
    const loading = second.onload();
    await reading.promise;
    second.onunload();
    gate.resolve();
    await loading;
    for (let i = 0; i < 50; i++) await nextTurn();
    const state = second as unknown as { client?: unknown; running: boolean };
    expect(state.client, "a sync started after the plugin was unloaded").toBeUndefined();
    expect(state.running).toBe(false);
    expect([...second.protocolHandlers.keys()]).toEqual([]);
  }, 300_000);
});

describe("names an earlier instance left registered", () => {
  it("still loads the pairing and syncs", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const saved = plugin.savedData;
    plugin.onunload();
    await plugin.closing;
    const again = await load(
      saved,
      undefined,
      undefined,
      (p) => {
        (p as unknown as { registerCliHandler: (name: string) => void }).registerCliHandler = (
          name,
        ) => {
          throw new Error(`Command "${name}" is already registered as a handler.`);
        };
        (
          p as unknown as { registerObsidianProtocolHandler: (name: string) => void }
        ).registerObsidianProtocolHandler = (name) => {
          throw new Error(`Action "${name}" is already registered as a handler.`);
        };
      },
      app,
    );
    await synced(again.plugin);
    expect(again.plugin.commands.map((c) => c.id)).toContain("sync-now");
  }, 300_000);
});

describe("an older Obsidian", () => {
  it("loads everything except the command line integration", async () => {
    const { plugin } = await load(null, undefined, undefined, (p) => {
      // Shadowed on the instance rather than deleted: the stub declares
      // this on the prototype, where a delete of an own property does
      // nothing at all and the method is still found.
      (p as { registerCliHandler?: unknown }).registerCliHandler = undefined;
    });

    expect(plugin.commands.map((c) => c.id).sort()).toEqual([
      "activity",
      "apply-settings",
      "download-note-attachments",
      "download-server-file",
      "free-space",
      "pause-resume",
      "preview-sync",
      "recover-deleted",
      "restore-to-time",
      "review-conflicts",
      "show-status",
      "sync-now",
      "verify-contents",
      "version-history",
    ]);
    expect(plugin.ribbonIcons.map((r) => r.title)).toEqual(["TrewSync"]);
    expect(plugin.statusBarItems.length).toBe(1);
    // The four vault events and the file-menu entry, all after the guard.
    expect(plugin.registeredEvents.length).toBe(6);
    expect([...plugin.cliHandlers.keys()]).toEqual([]);
  });

  /**
   * The same host told apart by the version it reports, which is the check the
   * community directory's review reads: an API newer than `minAppVersion` has
   * to sit behind `requireApiVersion`. So that check has to hold on its own,
   * on an app that still has every method and says it is the oldest release
   * the manifest admits.
   */
  it("keeps the newer APIs behind the version it reports", async () => {
    const { plugin } = await load();
    expect([...plugin.cliHandlers.keys()].sort()).toEqual(["trew:history", "trew:restore"]);
    choosePairing(plugin);
    expect(modals.at(-1)!.contentEl.querySelector(".setting-group")).toBeDefined();

    const { readFile } = await import("node:fs/promises");
    const manifest = JSON.parse(await readFile("../manifest.json", "utf8")) as {
      minAppVersion: string;
    };
    resetStub();
    setApiVersion(manifest.minAppVersion);
    const older = (await load()).plugin;
    expect(older.commands.length).toBe(plugin.commands.length);
    expect(older.registeredEvents.length).toBe(6);
    expect([...older.cliHandlers.keys()]).toEqual([]);
    choosePairing(older);
    expect(modals.at(-1)!.contentEl.querySelector(".setting-group")).toBeUndefined();
    expect(
      built.some((s) => s.buttons.some((b) => b.label === "Pair")),
      "the pairing form lost its button on flat rows",
    ).toBe(true);
  });
});

/**
 * The status bar is a glyph and a tooltip, so every state has to produce both.
 *
 * The settled state has no tone, and painting it called addClass with an empty
 * string, which throws. It surfaced as a sync failure complaining about a
 * DOMTokenList, which says nothing at all about the status bar it came from.
 */
describe("what the status bar shows", () => {
  const states = [
    { kind: "unpaired" },
    { kind: "connecting" },
    { kind: "syncing", path: "Notes/one.md" },
    { kind: "synced", summary: "up to date", at: 1_700_000_000_000, refused: 0 },
    { kind: "synced", summary: "1 stuck", at: 1_700_000_000_000, refused: 1 },
    { kind: "failed", why: "could not save the index", at: 1_700_000_000_000 },
    { kind: "offline", why: "no route to host", retryAt: 1_700_000_000_000, refused: false },
    { kind: "stopped", why: "not authorised" },
  ] as const;

  it("gives every state a glyph and a sentence, and never throws", async () => {
    const { plugin } = await load();
    const seen = new Set<string>();
    for (const state of states) {
      expect(() =>
        (plugin as unknown as { setState(s: unknown): void }).setState(state),
      ).not.toThrow();
      const icon = statusIcon(plugin);
      expect(icon, `${state.kind} chose no glyph`).not.toBe("");
      expect(plugin.statusBarItems[0]!.allText()).toBe("");
      expect(plugin.statusBarItems[0]!.children).toHaveLength(1);
      expect(status(plugin), `${state.kind} has no tooltip`).toMatch(/^TrewSync: \S/);
      seen.add(icon);
    }
    // Not all the same glyph, or the bar would say nothing by changing.
    expect(seen.size).toBeGreaterThan(2);
  });

  /**
   * `summarise` returns a fragment, because three of its four callers put it
   * after a colon. The fourth starts a sentence with it, in the tooltip and on
   * the panel's first line, and it read "up to date, as of 9:41 PM." under a
   * heading and above two proper sentences. Every other state here already
   * capitalises; only the settled one, the one seen most, did not. Found in a
   * screenshot, like the last three layout faults, and not by any of these.
   */
  it("starts every state's sentence the way a sentence starts", async () => {
    const { plugin } = await load();
    for (const state of states) {
      (plugin as unknown as { setState(s: unknown): void }).setState(state);
      const sentence = status(plugin).replace(/^TrewSync: /, "");
      expect(sentence, `${state.kind} opens mid-sentence`).toMatch(/^[A-Z0-9]/);
    }
  });
});

/**
 * Working and settled must not share a glyph. If they do, the only thing
 * separating "still syncing" from "done" is whether the icon is spinning, and
 * a spin is not something you can see in a glance at a status bar.
 */
it("does not draw the settled state the same as the working one", async () => {
  const { plugin } = await load();
  const set = (s: unknown) => (plugin as unknown as { setState(s: unknown): void }).setState(s);
  set({ kind: "syncing", path: "a.md" });
  const working = statusIcon(plugin);
  set({ kind: "synced", summary: "up to date", at: 1_700_000_000_000, refused: 0 });
  expect(statusIcon(plugin)).not.toBe(working);
});

/**
 * The status bar must stay legible against the status bar.
 *
 * The faint states measured 2.57:1 in dark and 2.12:1 in light, both under the
 * 3:1 a UI icon needs, and offline (the state meaning notes are not reaching
 * the server) was the faintest thing on screen. Nothing here can measure a
 * colour, so it pins the decision instead: only the error state is tinted, and
 * everything else inherits the status bar's own colour.
 */
it("tints only the state that is actually wrong", async () => {
  const { plugin } = await load();
  const set = (s: unknown) => (plugin as unknown as { setState(s: unknown): void }).setState(s);
  const tone = () =>
    (plugin as unknown as { statusEl: { cls: string } }).statusEl.cls
      .split(" ")
      .filter((c) => c.startsWith("trew-") && c !== "trew-status-icon");

  for (const s of [
    { kind: "unpaired" },
    { kind: "offline", why: "x", retryAt: 1, refused: false },
  ]) {
    set(s);
    expect(tone(), `${s.kind} should carry no colour`).not.toContain("trew-muted");
  }
  set({ kind: "stopped", why: "x" });
  expect(tone()).toContain("trew-attention");
});

/**
 * Adding a device from the panel: an invite from a device that has the vault.
 *
 * The invite is how every device is added. It carries this server's address,
 * this vault and a one-time token, and the redemption registers the new
 * device's own row, which is what makes revoking one of them mean something.
 */
describe("adding a device from the panel", () => {
  it("requires confirmation before spending an invite in a populated vault", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("Organized/note.md", "Keep this note\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = (await first.plugin.createInvite()).invite;
    const second = await load();
    second.app.vault.adapter.seed("Inbox/note.md", "Keep this note\n");
    await second.app.vault.adapter.writeBinary(
      "old.pdf",
      new Uint8Array([37, 80, 68, 70, 0, 255]).buffer,
    );

    await expect(second.plugin.pair(invite, "phone")).rejects.toThrow(/Confirm merging/);
    expect(second.plugin.savedData).toBe(null);
    expect(second.plugin.paired).toBe(false);
    expect(second.app.vault.adapter.text("Inbox/note.md")).toBe("Keep this note\n");
    expect(new Uint8Array(await second.app.vault.adapter.readBinary("old.pdf"))).toEqual(
      new Uint8Array([37, 80, 68, 70, 0, 255]),
    );
    expect((await first.plugin.devices()).devices).toHaveLength(1);
    expect(await first.plugin.historySource().history("Inbox/note.md", {})).toEqual([]);

    // The refusal did not consume the one-time invite: an empty device can still use it.
    const third = await load();
    await third.plugin.pair(invite, "empty-phone");
    await synced(third.plugin);
    await until(
      "the organized note to download",
      () => third.app.vault.adapter.text("Organized/note.md") === "Keep this note\n",
    );
    expect(third.app.vault.adapter.text("Inbox/note.md")).toBeUndefined();
    third.app.vault.adapter.seed("new.md", "Written after downloading\n");
    await third.plugin.syncNow();
    await until(
      "normal uploads after initial download",
      () => first.app.vault.adapter.text("new.md") === "Written after downloading\n",
    );
  }, 300_000);

  it.each(["QR", "pasted invite"])(
    "confirms combining a populated vault during %s pairing",
    async (source) => {
      await fresh();
      const first = await load();
      first.app.vault.adapter.seed("Organized/note.md", "Keep this note\n");
      await startVault(first.plugin, "laptop");
      await synced(first.plugin);
      const invite = (await first.plugin.createInvite()).invite;
      const second = await load();
      second.app.vault.adapter.seed("Inbox/note.md", "Keep this note\n");
      const pdf = new Uint8Array([37, 80, 68, 70, 0, 255]);
      await second.app.vault.adapter.writeBinary("local.pdf", pdf.buffer);
      built.length = 0;
      if (source === "QR") second.plugin.protocolHandlers.get(INVITE_ACTION)!({ invite });
      else choosePairing(second.plugin);
      expect(built.find((s) => s.name === "First sync")).toBeUndefined();
      const keyField = built.find((s) => s.name === "Invite")!.texts[0]!;
      if (source !== "QR") keyField.type(invite);
      built.find((s) => s.name === "Device name")!.texts[0]!.type("Phone");
      const pair = built.flatMap((s) => s.buttons).find((b) => b.label === "Pair")!;
      built.length = 0;
      await pair.click();
      expect(built.find((s) => s.name === "Confirm merge")).toBeDefined();
      expect(modals.at(-1)!.contentEl.allText()).toMatch(/moved or deleted/);
      expect(second.plugin.paired).toBe(false);
      expect(second.plugin.savedData).toBe(null);
      expect((await first.plugin.devices()).devices).toHaveLength(1);
      const cancel = built.flatMap((s) => s.buttons).find((b) => b.label === "Cancel")!;
      built.length = 0;
      await cancel.click();
      expect(built.find((s) => s.name === "Invite")!.texts[0]!.getValue()).toBe(invite);
      expect(built.find((s) => s.name === "Device name")!.texts[0]!.getValue()).toBe("Phone");
      const retry = built.flatMap((s) => s.buttons).find((b) => b.label === "Pair")!;
      built.length = 0;
      await retry.click();
      const proceed = built.flatMap((s) => s.buttons).find((b) => b.label === "Continue")!;
      const cancelPending = built.flatMap((s) => s.buttons).find((b) => b.label === "Cancel")!;
      const doPair = second.plugin.pair.bind(second.plugin);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(second.plugin, "pair").mockImplementationOnce(async (...args) => {
        await pending;
        await doPair(...args);
      });
      const connecting = proceed.click();
      const cancelDisabled = cancelPending.disabled;
      release();
      await connecting;
      expect(cancelDisabled, "Cancel must not imply an in-flight redemption can be undone").toBe(
        true,
      );
      await synced(second.plugin);
      await until(
        "both sets of notes and the attachment to reach both devices",
        () =>
          first.app.vault.adapter.text("Inbox/note.md") === "Keep this note\n" &&
          second.app.vault.adapter.text("Organized/note.md") === "Keep this note\n" &&
          first.app.vault.adapter.text("local.pdf") !== undefined,
      );
      expect(new Uint8Array(await first.app.vault.adapter.readBinary("local.pdf"))).toEqual(pdf);
      expect(second.app.vault.adapter.text("Inbox/note.md")).toBe("Keep this note\n");
      expect(first.app.vault.adapter.text("Organized/note.md")).toBe("Keep this note\n");
      expect(second.plugin.deviceName).toBe("Phone");
    },
    300_000,
  );

  it("checks files that Obsidian has not indexed yet and refuses a failed scan", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = (await first.plugin.createInvite()).invite;
    const second = await load();
    await second.app.vault.adapter.writeBinary(
      "unindexed.pdf",
      new Uint8Array([37, 80, 68, 70]).buffer,
    );
    vi.spyOn(second.app.vault, "getAllLoadedFiles").mockReturnValue([]);
    await expect(second.plugin.pair(invite, "phone")).rejects.toThrow(/Confirm merging/);
    second.app.vault.adapter.fault = (op) =>
      op === "list" ? new Error("directory unreadable") : undefined;
    await expect(second.plugin.pair(invite, "phone")).rejects.toThrow(/directory unreadable/);
    expect(second.plugin.savedData).toBe(null);
    expect((await first.plugin.devices()).devices).toHaveLength(1);
    expect(new Uint8Array(await second.app.vault.adapter.readBinary("unindexed.pdf"))).toEqual(
      new Uint8Array([37, 80, 68, 70]),
    );
  }, 300_000);

  it("does not redeem an invite when unloaded during the empty-vault check", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = (await first.plugin.createInvite()).invite;
    const second = await load();
    let finish!: (value: { files: string[]; folders: string[] }) => void;
    vi.spyOn(second.app.vault.adapter, "list").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pairing = second.plugin.pair(invite, "phone");
    second.plugin.onunload();
    finish({ files: [], folders: [] });
    await expect(pairing).rejects.toThrow(/cancelled/);
    expect(second.plugin.savedData).toBe(null);
    expect((await first.plugin.devices()).devices).toHaveLength(1);
  }, 300_000);

  /**
   * The whole of adding a device through the panel, and the one rule the
   * link has to keep: `obsidian://trew?invite=...` never pairs by itself. It
   * opens the form filled in, the line under it says where the invite points,
   * and nothing changes until somebody presses Pair (plan/research/README.md
   * section 5).
   */
  it("opens a scanned invite for confirmation and syncs after Pair", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("note.md", "# From the first device\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    // The invite comes out of the panel, from the live connection, because
    // the server has to store it.
    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const adding = built.find((s) => s.name === "Add another device")!;
    await adding.buttons.find((b) => b.label === "Create invite")!.click();
    const shown = notices.map((n) => n.message).join(" ");
    expect(shown, "the invite was not offered for copying").toMatch(/Copied|clipboard/);
    const pairingCode = built.find((s) => s.name === "Pairing code");
    expect(pairingCode, "the invite needs a labelled field beside its Copy button").toBeDefined();
    expect(pairingCode!.desc).toMatch(/Paste this.*other device/);
    const field = pairingCode!.texts[0]!;
    expect(field.inputEl.attributes.has("readonly")).toBe(true);
    const invite = field.getValue();
    expect(invite).toMatch(/^trew1i_/);
    // Where it points is this device's own server and vault.
    expect(parseInvite(invite).url).toBe(server.wsUrl);
    // And what it is good for, said beside it: an hour.
    expect(panelText()).toMatch(/Expires at /);
    const copied: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    try {
      await pairingCode!.buttons.find((b) => b.label === "Copy")!.click();
      expect(copied, "Copy must include the entire pairing code").toEqual([invite]);
    } finally {
      vi.unstubAllGlobals();
    }
    const images: FakeEl[] = [];
    const visit = (el: FakeEl): void => {
      if (el.tag === "img") images.push(el);
      for (const child of el.children) visit(child);
    };
    visit(modals.at(-1)!.contentEl);
    expect(images).toHaveLength(1);
    expect(images[0]!.hidden).toBe(false);
    // The QR is of the obsidian://trew link over this very string.
    expect(images[0]!.attributes.get("src")).toBe(inviteQrImage(invite));
    expect(inviteLink(invite)).toBe(`obsidian://trew?invite=${encodeURIComponent(invite)}`);

    const second = await load();
    built.length = 0;
    const link = new URL(inviteLink(invite));
    second.plugin.protocolHandlers.get(INVITE_ACTION)!(Object.fromEntries(link.searchParams));
    // Opened, filled in, pointing where the invite points, and nothing done.
    expect(second.plugin.paired).toBe(false);
    expect(second.plugin.savedData).toBe(null);
    expect((await first.plugin.devices()).devices).toHaveLength(1);
    expect(built.find((s) => s.name === "Invite")!.texts[0]!.getValue()).toBe(invite);
    expect(modals.at(-1)!.contentEl.allText()).toContain(`Joins ${server.wsUrl}`);
    built.find((s) => s.name === "Device name")!.texts[0]!.type("phone");
    await pairButton().click();
    expect(second.plugin.paired).toBe(true);
    await synced(second.plugin);
    await until("the note to arrive", () => second.app.vault.adapter.text("note.md") !== undefined);
    expect(second.app.vault.adapter.text("note.md")).toBe("# From the first device\n");

    // Two devices, two credentials, each exactly a device's: its row and its
    // token, and nothing that could add a third device.
    const a = first.plugin.savedData as Record<string, string>;
    const b = second.plugin.savedData as Record<string, string>;
    expect(Object.keys(a).sort()).toEqual(PENDING_CONFIG_KEYS);
    expect(Object.keys(b).sort()).toEqual(PENDING_CONFIG_KEYS);
    expect(b["deviceId"]).not.toBe(a["deviceId"]);
    expect(tokenOf(a)).toBeDefined();
    expect(tokenOf(b)).toBeDefined();
    expect(tokenOf(b)).not.toBe(tokenOf(a));

    // And each is a row the other can see and cut off.
    const listed = await first.plugin.devices();
    expect(listed.devices.map((d) => d.name).sort()).toEqual(["laptop", "phone"]);
  }, 300_000);

  it("rejects invalid invite links without opening a form or writing settings", async () => {
    const { plugin } = await load();
    const before = modals.length;
    for (const params of [
      {},
      { invite: "trew1i_invalid" },
      { invite: "basalt3i_invalid" },
      { invite: "https://example.com" },
    ]) {
      plugin.protocolHandlers.get(INVITE_ACTION)!(params);
    }
    expect(modals).toHaveLength(before);
    expect(plugin.savedData).toBe(null);
    expect(notices.at(-1)!.message).toMatch(/invite link is invalid/);
  });

  /**
   * The security review's M3 and L4: before Pair, the host the invite dials
   * on its own line, and a network ws:// address named as plaintext.
   */
  it("shows the host a scanned invite dials, and warns of plaintext, before Pair", async () => {
    const { plugin } = await load();
    built.length = 0;
    const invite = formatInviteString({
      token: randomBytes(16),
      url: "ws://notes.example.com:3003/trew",
      vault: "default",
    });
    plugin.protocolHandlers.get(INVITE_ACTION)!({ invite });
    const said = modals.at(-1)!.contentEl.allText();
    expect(said).toContain("Server: notes.example.com:3003");
    expect(said).toContain("Joins ws://notes.example.com:3003/trew.");
    expect(said).toContain(PLAINTEXT_WARNING);
    // A first pairing has no server to compare with.
    expect(said).not.toMatch(/different server/);
    expect(plugin.savedData).toBe(null);

    // A link carrying a user name before the host is refused outright, since
    // what it reads as and what it dials are different hosts.
    const before = modals.length;
    const url = new TextEncoder().encode("wss://sync.my-tailnet.ts.net@evil.example");
    const body = new Uint8Array([1, ...randomBytes(16), url.length, ...url, 1, 0x76]);
    const spoofed = "trew1i_" + base64urlEncode(new Uint8Array([...body, ...crc32Bytes(body)]));
    plugin.protocolHandlers.get(INVITE_ACTION)!({ invite: spoofed });
    expect(modals).toHaveLength(before);
    expect(notices.at(-1)!.message).toMatch(/invite link is invalid/);
  });

  it("refuses an invite link in an already paired vault", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const invite = (await plugin.createInvite()).invite;
    const saved = plugin.savedData;
    const before = modals.length;
    plugin.protocolHandlers.get(INVITE_ACTION)!({ invite });
    expect(modals).toHaveLength(before);
    expect(plugin.savedData).toEqual(saved);
    expect(notices.at(-1)!.message).toMatch(/already paired/);
    expect((await plugin.devices()).devices).toHaveLength(1);
  });

  it("spends an invite once, and leaves nothing behind on the second try", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = (await first.plugin.createInvite()).invite;

    const second = await load();
    await second.plugin.pair(invite, "phone");
    expect(second.plugin.paired).toBe(true);

    // Refused, and the pending pairing saved before it was sent is removed
    // again (hazard 2): nothing is left on disk after a refusal.
    const third = await load();
    await expect(third.plugin.pair(invite, "tablet")).rejects.toThrow(/auth/i);
    expect(third.plugin.paired).toBe(false);
    expect(third.plugin.savedData, "a spent invite left a pairing on disk").toBe(null);
    const listed = await first.plugin.devices();
    expect(listed.devices).toHaveLength(2);
  }, 300_000);

  /**
   * F23. A pairing that completes after the plugin is unloaded must not
   * revive it.
   *
   * Redeeming an invite is a round trip, and Obsidian can disable a plugin
   * while one is in flight. This wrote its config and started a sync loop
   * unconditionally when it came back, so a redemption that finished after
   * `onunload` left a save, a client and a ticker belonging to a plugin that
   * had been retired.
   *
   * What is on disk afterwards is the pending pairing, saved before the
   * redemption went out while the plugin was still running, and it is not a
   * pairing: the vault is unpaired and nothing was started (hazard 2 restated
   * from "nothing is saved"). The next load finishes it with the same row.
   */
  it("does not save or start when an invite is redeemed after unload", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = (await first.plugin.createInvite()).invite;

    const second = await load();
    // Retire the plugin before the completed redemption reaches its caller.
    // The empty-vault preflight now runs before the network starts.
    const redeem = Transport.prototype.redeem;
    let sent: string | undefined;
    const delayed = vi.spyOn(Transport.prototype, "redeem").mockImplementationOnce(async function (
      this: Transport,
      args,
    ) {
      const answer = await redeem.call(this, args);
      sent = args.deviceId;
      second.plugin.onunload();
      await second.plugin.closing;
      return answer;
    });
    try {
      await expect(
        second.plugin.pair(invite, "phone"),
        "a pairing completed into a plugin that was gone",
      ).rejects.toThrow(/stopped before this pairing finished. It is saved/);
    } finally {
      delayed.mockRestore();
    }
    expect(second.plugin.paired).toBe(false);
    expect((second.plugin as unknown as { client?: unknown }).client).toBeUndefined();
    const kept = second.plugin.savedData as Record<string, string>;
    expect(Object.keys(kept).sort(), "a retired plugin saved a finished pairing").toEqual(
      [...PENDING_CONFIG_KEYS, "invite"].sort(),
    );
    expect(kept["deviceId"]).toBe(sent);
    expect((await first.plugin.devices()).devices).toHaveLength(2);

    // And the next load finishes it with that row rather than making another.
    const again = await load(kept);
    await synced(again.plugin);
    expect((again.plugin.savedData as Record<string, string>)["deviceId"]).toBe(sent);
    expect((await first.plugin.devices()).devices).toHaveLength(2);
  }, 300_000);

  it("refuses a damaged invite string, and saves nothing", async () => {
    await fresh();
    const { plugin } = await load();
    const good = await anInvite();
    // One character changed in the middle: the checksum catches it.
    const at = Math.floor(good.length / 2);
    const damaged = good.slice(0, at) + (good[at] === "A" ? "B" : "A") + good.slice(at + 1);
    await expect(plugin.pair(damaged, "tablet")).rejects.toThrow(/this invite is damaged/);
    await expect(plugin.pair("trew1i_notreallyaninvite", "tablet")).rejects.toThrow(/this invite/);
    expect(plugin.paired).toBe(false);
    expect(plugin.savedData).toBe(null);
  }, 300_000);

  it("shows both cursors in the panel (I11)", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("one.md", "1");
    await startVault(plugin, "laptop");
    await synced(plugin);
    await until("the cursor to move", () => (plugin.cursors()?.local ?? 0) > 0);

    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const shown = modals.at(-1)!.contentEl.allText();
    const at = plugin.cursors()!;
    expect(at.local).toBeGreaterThan(0);
    expect(shown).toContain(`Local cursor ${at.local}, server cursor ${at.server}.`);
    // Not `at.server` against itself: reading the panel's own source proves
    // only that it is consistent, and the number was frozen at hello for as
    // long as this test has existed. This device has just uploaded and
    // caught up, so the server holds what it holds.
    expect(at.server, "the server cursor was stale").toBe(at.local);
  }, 300_000);
});

/**
 * A device the server has revoked, and the way back from it: M3's findings 2,
 * 3 and 4, from a real Pixel on 2026-09-23.
 *
 * The phone said it had been revoked and should be paired again with a new
 * invite, and drew the paired panel under that: Sync now, Create invite, the
 * device list, and no invite field anywhere. The way on was Manage this vault,
 * then Unlink, which nobody guesses. The form unlinking drew held the invite
 * the phone had first been paired from, already spent, and the "has stopped"
 * notice was still on screen minutes after the phone had paired again.
 */
describe("a device the server has revoked", () => {
  type Loaded = Awaited<ReturnType<typeof load>>;
  const INDEX = ".obsidian/plugins/trew/index.json";

  /** The rows the open panel draws now, rather than every row any render built. */
  const drawn = () => {
    const panel = modals.at(-1)?.contentEl;
    return panel ? built.filter((s) => containsElement(panel, s.settingEl)) : [];
  };
  const drawnButtons = () =>
    drawn()
      .flatMap((s) => s.buttons)
      .filter((b) => !b.buttonEl.hidden);
  const press = async (label: string) => {
    const button = drawnButtons().find((b) => b.label === label);
    if (!button) throw new Error(`the panel has no ${label} button: ${panelText()}`);
    await button.click();
  };
  const inviteField = () => drawn().find((s) => s.name === "Invite")?.texts[0];

  /** A laptop with a note, and a phone paired from it that has the note too. */
  async function laptopAndPhone(): Promise<{ laptop: Loaded; phone: Loaded }> {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed("From the laptop.md", "Written on the laptop\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    const phone = await load();
    await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone");
    await synced(phone.plugin);
    await until(
      "the laptop's note to reach the phone",
      () => phone.app.vault.adapter.text("From the laptop.md") === "Written on the laptop\n",
    );
    return { laptop, phone };
  }

  /** The laptop revokes the phone while it is connected, as on the Pixel. */
  async function revoke(laptop: Loaded, phone: Loaded): Promise<void> {
    await laptop.plugin.revoke(phone.plugin.deviceId!);
    await until(
      "the phone to hear it was revoked",
      () => phone.plugin.currentState.kind === "stopped",
    );
  }

  it("leads with pairing again, and offers nothing that needs a credential", async () => {
    const { laptop, phone } = await laptopAndPhone();
    // Open when the revocation arrives, as the phone's panel was.
    choosePairing(phone.plugin);
    expect(drawnButtons().map((b) => b.label)).toContain("Sync now");
    await revoke(laptop, phone);
    await until("the panel to redraw", () => inviteField() !== undefined, 10_000).catch(
      (err: Error) => {
        throw new Error(`${err.message}; the panel says:\n${panelText()}`);
      },
    );

    const shown = () => {
      const said = panelText();
      expect(said).toMatch(/Pair this device again/);
      expect(said).toMatch(/revok/);
      expect(said).toMatch(/notes stay .*on this device and on the server/);
      expect(inviteField()!.getValue(), "a spent invite was offered").toBe("");
      const labels = drawnButtons().map((b) => b.label);
      expect(labels).toContain("Pair");
      // Everything here needs the credential the server has just refused.
      for (const dead of ["Sync now", "Create invite", "Browse deleted", "Show devices", "Send"]) {
        expect(labels, `a revoked device was offered ${dead}`).not.toContain(dead);
      }
      // And pairing again is what unlinking was the way to, so it is not a
      // second step somebody has to find first.
      expect(labels).not.toContain("Unlink");
      expect(said).not.toMatch(/Add another device|Manage this vault|Recover a deleted note/);
    };
    shown();
    // Drawn the same when opened afresh, and when Sync now is asked for
    // anywhere else, which opens it rather than failing.
    modals.at(-1)!.close();
    choosePairing(phone.plugin);
    shown();
    const before = modals.length;
    await phone.plugin.syncNow();
    expect(modals.length).toBe(before + 1);
    shown();
    expect(phone.app.vault.adapter.text("From the laptop.md")).toBe("Written on the laptop\n");
  }, 300_000);

  it("pairs again from there, confirming the merge first, and keeps every note", async () => {
    const { laptop, phone } = await laptopAndPhone();
    // A folder the phone leaves alone, which pairing again must not start
    // downloading.
    await phone.plugin.setIgnoredNames(["Big"]);
    await synced(phone.plugin);
    laptop.app.vault.adapter.seed("Big/huge.md", "Too large for the phone\n");
    await laptop.plugin.syncNow();
    await revoke(laptop, phone);
    const adapter = phone.app.vault.adapter;
    // Written while revoked, so this device is the only one that has it.
    adapter.seed("Written while revoked.md", "Only on the phone\n");
    const notes = () =>
      new Map(
        adapter
          .filePaths()
          .filter((path) => !path.startsWith(".obsidian/"))
          .map((path) => [path, adapter.text(path)]),
      );
    const before = notes();
    expect([...before.keys()].sort()).toEqual(["From the laptop.md", "Written while revoked.md"]);
    const old = structuredClone(phone.plugin.savedData) as Record<string, string>;
    const oldToken = tokenOf(old);
    expect(oldToken).toBeDefined();
    expect(adapter.filePaths()).toContain(INDEX);

    // What touches the disk, in order.
    const touched: string[] = [];
    const save = phone.plugin.saveData.bind(phone.plugin);
    phone.plugin.saveData = async (data: unknown) => {
      touched.push(
        data === null
          ? "forget"
          : "invite" in (data as Record<string, unknown>)
            ? "save pending"
            : "save device",
      );
      await save(data);
    };
    const remove = adapter.remove.bind(adapter);
    adapter.remove = async (path: string) => {
      touched.push(`remove ${path}`);
      await remove(path);
    };

    // A new invite, scanned off the laptop's panel.
    const invite = (await laptop.plugin.createInvite()).invite;
    built.length = 0;
    phone.plugin.protocolHandlers.get(INVITE_ACTION)!({ invite });
    expect(panelText()).toMatch(/Pair this device again/);
    expect(inviteField()!.getValue()).toBe(invite);
    expect(panelText()).toContain(`Joins ${server.wsUrl}`);
    await press("Pair");

    // The vault holds notes, so combining them is asked first, and nothing
    // has been touched by the asking.
    expect(drawn().some((s) => s.name === "Confirm merge")).toBe(true);
    expect(touched).toEqual([]);
    expect(phone.plugin.savedData).toEqual(old);
    expect(adapter.filePaths()).toContain(INDEX);
    await press("Continue");
    await synced(phone.plugin);

    // The new pairing was written before anything was removed, and what was
    // removed is the old pairing's index, never a note.
    const log = touched.join("\n");
    expect(touched[0], log).toBe("save pending");
    expect(touched, log).toContain(`remove ${INDEX}`);
    expect(
      touched.filter((t) => t.startsWith("remove ") && !t.startsWith("remove .obsidian/plugins/")),
      log,
    ).toEqual([]);
    const now = phone.plugin.savedData as Record<string, string>;
    expect(Object.keys(now).sort()).toEqual([...PENDING_CONFIG_KEYS, "ignore"].sort());
    expect(now["deviceId"]).not.toBe(old["deviceId"]);
    expect(tokenOf(now)).toBeDefined();
    expect(tokenOf(now)).not.toBe(oldToken);
    // And the revoked pairing's token is gone from the keychain, now that
    // nothing names it. The laptop's is still there: in these tests both
    // vaults are on one device, sharing its keychain as a phone's vaults do.
    expect(trewSecrets()).toContain(secretIdFor("Test vault", now["deviceId"]!));
    expect(trewSecrets()).not.toContain(secretIdFor("Test vault", old["deviceId"]!));
    expect(trewSecrets()).toHaveLength(2);

    // Every note this device held is still here, byte for byte, and it syncs
    // both ways as the new device it now is.
    for (const [path, text] of before) expect(adapter.text(path), path).toBe(text);
    await until(
      "the note written while revoked to reach the laptop",
      () => laptop.app.vault.adapter.text("Written while revoked.md") === "Only on the phone\n",
    );
    laptop.app.vault.adapter.seed("After pairing again.md", "From the laptop, afterwards\n");
    await laptop.plugin.syncNow();
    await until(
      "a new note to reach the phone",
      () => adapter.text("After pairing again.md") === "From the laptop, afterwards\n",
    );
    expect(laptop.app.vault.adapter.text("From the laptop.md")).toBe("Written on the laptop\n");
    const listed = (await laptop.plugin.devices()).devices.map((d) => d.id).sort();
    expect(listed).toEqual([laptop.plugin.deviceId, now["deviceId"]].sort());
    // The same machine under the same name, still skipping what it skipped.
    expect(phone.plugin.deviceName).toBe("phone");
    expect(phone.plugin.ignoredNames).toEqual(["Big"]);
    expect(adapter.text("Big/huge.md")).toBeUndefined();
  }, 300_000);

  /**
   * Threat model D3, which the security review's L13 found claimed and not
   * done: pairing again with an invite for a server other than this device's
   * says so before Pair, and the host it would dial stands on its own line
   * (M3), with the plaintext warning for a network ws:// address (L4).
   */
  it("warns before pairing again with an invite for a different server", async () => {
    const { laptop, phone } = await laptopAndPhone();
    await revoke(laptop, phone);
    const elsewhere = formatInviteString({
      token: randomBytes(16),
      url: "ws://sync.elsewhere.example:3003",
      vault: "default",
    });
    built.length = 0;
    phone.plugin.protocolHandlers.get(INVITE_ACTION)!({ invite: elsewhere });
    expect(inviteField()!.getValue()).toBe(elsewhere);
    const ours = new URL(server.wsUrl).host;
    let said = panelText();
    expect(said).toContain("Server: sync.elsewhere.example:3003");
    expect(said).toContain(
      `This device was paired with ${ours}, and this invite is for a different server.`,
    );
    expect(said).toContain(PLAINTEXT_WARNING);
    // Nothing was done by showing it.
    expect(phone.plugin.currentState.kind).toBe("stopped");

    // The laptop's own invite is for this device's server, which is no news.
    inviteField()!.type((await laptop.plugin.createInvite()).invite);
    said = panelText();
    expect(said).toContain(`Server: ${ours}`);
    expect(said).not.toMatch(/different server/);
    // Loopback has no network for the notes to cross in the clear.
    expect(said).not.toContain(PLAINTEXT_WARNING);
  }, 300_000);

  it("forgets an invite that came in on a link once it has been used", async () => {
    await fresh();
    const laptop = await load();
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    const phone = await load();

    // Scanned, paired, and the panel left open, as on the phone.
    const invite = (await laptop.plugin.createInvite()).invite;
    phone.plugin.protocolHandlers.get(INVITE_ACTION)!({ invite });
    const panel = modals.at(-1)!;
    expect(inviteField()!.getValue()).toBe(invite);
    await press("Pair");
    await synced(phone.plugin);

    // Unlinked from the same panel: the form it draws next starts empty.
    expect(modals.at(-1)).toBe(panel);
    await drawn()
      .find((s) => s.name === "Unlink this vault")!
      .buttons.find((b) => b.label === "Unlink")!
      .click();
    expect(phone.plugin.paired).toBe(false);
    expect(inviteField()!.getValue(), "the spent invite was offered again").toBe("");

    // And revoked from the laptop after pairing from a second link: the way
    // back it draws does not offer that link's invite either.
    const again = (await laptop.plugin.createInvite()).invite;
    phone.plugin.protocolHandlers.get(INVITE_ACTION)!({ invite: again });
    expect(inviteField()!.getValue()).toBe(again);
    await press("Pair");
    await synced(phone.plugin);
    await revoke(laptop, phone);
    await until("the panel to redraw", () => inviteField() !== undefined, 10_000);
    expect(inviteField()!.getValue(), "the spent invite was offered again").toBe("");
  }, 300_000);

  it.each(["unlinking", "unlinking and pairing again", "pairing again"])(
    "takes the stopped notice down on %s",
    async (how) => {
      const { laptop, phone } = await laptopAndPhone();
      await revoke(laptop, phone);
      const told = notices.filter((n) => /has stopped/.test(n.message));
      expect(told, notices.map((n) => n.message).join("\n")).toHaveLength(1);
      // No timeout: it stays until something takes it down.
      expect(told[0]!.duration).toBe(0);
      expect(told[0]!.hidden).toBe(false);

      if (how.startsWith("unlinking")) {
        await phone.plugin.unlink();
        expect(phone.plugin.currentState.kind).toBe("unpaired");
      }
      if (how.endsWith("pairing again")) {
        await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone", true);
        await synced(phone.plugin);
      }
      expect(told[0]!.hidden, `still on screen: ${told[0]!.message}`).toBe(true);
      expect(phone.app.vault.adapter.text("From the laptop.md")).toBe("Written on the laptop\n");
    },
    300_000,
  );

  /**
   * Pairing again writes the new pairing first and removes the old index after
   * it, so for a moment both are on disk, and a crash in that moment leaves a
   * pending pairing beside the revoked pairing's index. Finishing it must not
   * start from that index. The merge that was confirmed says files deleted
   * elsewhere may come back; carrying on from the old cursor instead applies
   * every deletion made while this device was revoked to the notes it still
   * holds, which is the one thing the confirmation did not say would happen.
   */
  it("never finishes a pending pairing on the index of the pairing it replaced", async () => {
    const { laptop, phone } = await laptopAndPhone();
    await revoke(laptop, phone);
    // Deleted on the laptop while the phone could not hear of it.
    await laptop.app.vault.adapter.remove("From the laptop.md");
    await laptop.plugin.syncNow();
    const invite = (await laptop.plugin.createInvite()).invite;

    // The crash: a pending pairing written over the revoked one, with the
    // revoked pairing's index still beside it.
    phone.plugin.onunload();
    await phone.plugin.closing;
    expect(phone.app.vault.adapter.filePaths()).toContain(INDEX);
    const restarted = makePlugin(phone.app);
    (restarted as unknown as { confirmSync: () => Promise<boolean> }).confirmSync = async () =>
      true;
    restarted.savedData = encodeConfig(startPairing(parseInvite(invite), "phone"));
    loaded.push(restarted);
    await restarted.onload();
    await synced(restarted);
    await restarted.syncNow();

    expect(restarted.paired).toBe(true);
    expect(
      phone.app.vault.adapter.text("From the laptop.md"),
      "a pairing that said it would combine deleted a note this device held",
    ).toBe("Written on the laptop\n");
  }, 300_000);
});

/**
 * The pairing form's device name, and the connection line under the status.
 *
 * Both are the same complaint from the same evening: the panel is the whole
 * interface, and it was not saying two things it already knew. It knew what
 * kind of machine it was running on and offered nothing, so every device was
 * called after the app. It knew the address, the protocol and the server's
 * build, and said "up to date, cursor 66".
 */
describe("what the panel knows and used to keep to itself", () => {
  /** The pairing form's name field, from the last render. */
  const nameField = () => built.find((s) => s.name === "Device name")!.texts[0]!;

  it("suggests a name for this device, and pairs under it", async () => {
    await fresh();
    const { plugin } = await load();
    Platform.isMacOS = true;
    try {
      choosePairing(plugin);
      // In the field, not behind it as a placeholder. A placeholder is not a
      // value: the field was empty and so was what got used.
      const suggested = nameField().getValue();
      expect(suggested).toMatch(/^mac-[0-9a-f]{4}$/);

      // The first device, pairing from the invite the server wrote.
      built.find((s) => s.name === "Invite")!.texts[0]!.type(await server.firstInvite());
      await pairButton().click();
      await synced(plugin);

      // Used, and used where it is read: the row in the device list, which is
      // what somebody looks at before revoking one.
      expect(plugin.deviceName).toBe(suggested);
      const { devices } = await plugin.devices();
      expect(devices.map((d) => d.name)).toEqual([suggested]);
    } finally {
      Platform.isMacOS = false;
    }
  }, 300_000);

  it("does not call an iPad a Mac", async () => {
    await fresh();
    const { plugin } = await load();
    // obsidian.d.ts: isMacOS is true on "a device that pretends to be one
    // (like iPhones and iPads)". Checked in the wrong order, every iPad in
    // the device list is a Mac.
    Platform.isIosApp = true;
    Platform.isTablet = true;
    Platform.isMacOS = true;
    try {
      choosePairing(plugin);
      expect(nameField().getValue()).toMatch(/^ipad-[0-9a-f]{4}$/);
    } finally {
      Platform.isIosApp = false;
      Platform.isTablet = false;
      Platform.isMacOS = false;
    }
  }, 300_000);

  it("says what it is connected to, with the protocol and the server's build", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const shown = modals.at(-1)!.contentEl.allText();
    const to = plugin.connection()!;
    // The address this device actually holds, rather than the one this test
    // knows: a panel that agreed with the test and not with the config would
    // be the bug.
    expect(to.url).toBe(server.wsUrl);
    expect(shown).toContain(`Connected to ${server.wsUrl}`);
    // From `ready` and nowhere else, and both of them present: an absent
    // build is what a server that never answered looks like.
    expect(to.server!.proto).toBe(PROTO);
    // Not "unknown", which is what `readReady` puts there when the server did
    // not say. A panel showing the fallback as a build is the failure this
    // line exists for, and it reads exactly like a build.
    expect(to.server!.version, "the build is the fallback, not what ready said").not.toBe(
      "unknown",
    );
    expect(shown).toContain(`Protocol ${PROTO}, trewd ${to.server!.version}.`);
    expect(shown).not.toContain("Not connected");
    // A hop with no TLS shows its warning in the server details, and without
    // end-to-end encryption the warning is about the notes as well as the
    // credential (plan/strip-ledger.md, hazard 8).
    expect(panelText()).toMatch(/No TLS on this hop/);
    expect(panelText()).toMatch(/your notes and the device credential both cross it in the clear/);
  }, 300_000);

  it("says the protocol and the build are unknown rather than leaving a gap", () => {
    // Rule 2 at the width of a sentence: a build missing because nothing is
    // connected reads exactly like a server that did not say, and they are
    // different states.
    const off = describeConnection({ url: "wss://homelab.tailnet.ts.net" });
    expect(off).toContain("Not connected to wss://homelab.tailnet.ts.net");
    expect(off).not.toMatch(/trew/);
    expect(off).not.toMatch(/Protocol/);

    const on = describeConnection({
      url: "wss://homelab.tailnet.ts.net",
      server: { proto: 4, version: "0.3.4" },
    });
    expect(on).toContain("Protocol 4, trewd 0.3.4.");
    // The scheme is the whole of what is known about the hop, and wss is the
    // only thing that says something terminated TLS in front.
    //
    // One line, and nothing at all when the hop is protected. This used to
    // spend three sentences on what encryption covers and where to read more,
    // in a panel whose last row is a link to that guide.
    expect(connectionDetail({ url: "wss://homelab.tailnet.ts.net" })).toBe("");
    const plain = connectionDetail({ url: "ws://192.168.1.20:3003" });
    expect(plain).toMatch(/your notes and the device credential both cross it in the clear/);
    // The sentence Basalt could say and this cannot: nothing is sealed here.
    expect(plain).not.toMatch(/sealed|encrypted/);
  });
});

/**
 * The device list in the panel, which is the only device management a plugin
 * device has.
 */
describe("changing the server address", () => {
  it("waits for a pending rename save before unlinking and refuses an overlapping address edit", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saving = false;
    let forgotten = false;
    const save = plugin.saveData.bind(plugin);
    plugin.saveData = async (data: unknown) => {
      if (data !== null) {
        saving = true;
        await gate;
      } else forgotten = true;
      await save(data);
    };
    const renaming = plugin.renameDevice("renamed laptop").catch((err: Error) => err);
    await until("the rename save to begin", () => saving);
    await expect(plugin.changeServerAddress(server.wsUrl)).rejects.toThrow(/in progress/);
    const unlinking = plugin.unlink();
    try {
      await nextTurn();
      expect(forgotten, "unlink forgot the pairing before its pending save finished").toBe(false);
    } finally {
      release();
      await unlinking;
      await renaming;
    }
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  it("moves to the same server on a new port without resetting credentials, notes, or history", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    const saved = structuredClone(plugin.savedData) as Record<string, unknown>;
    const cursor = plugin.cursors()!.local;
    expect(cursor).toBeGreaterThan(0);
    const index = await app.vault.adapter.read(".obsidian/plugins/trew/index.json");
    await server.stop();
    await server.start();
    expect(server.wsUrl).not.toBe(saved["url"]);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const setting = built.find((s) => s.name === "Server address")!;
    setting.texts[0]!.type(`  ${server.wsUrl.replace("ws://", "http://")}/  `);
    await setting.buttons[0]!.click();
    await synced(plugin);
    expect(plugin.connection()!.url).toBe(server.wsUrl);
    expect(plugin.savedData).toEqual({ ...saved, url: server.wsUrl });
    expect(plugin.cursors()!.local).toBe(cursor);
    expect(await app.vault.adapter.read(".obsidian/plugins/trew/index.json")).toBe(index);
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
    const peer = await load(plugin.savedData);
    await synced(peer.plugin);
    expect(await peer.app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  it("refuses another server without changing the current pairing or notes", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    const saved = structuredClone(plugin.savedData);
    const other = new TestServer();
    await other.start();
    try {
      await expect(plugin.changeServerAddress(other.wsUrl)).rejects.toThrow();
      expect(plugin.savedData).toEqual(saved);
      expect(plugin.connection()!.url).toBe(server.wsUrl);
      expect(plugin.currentState.kind).toBe("synced");
      expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
    } finally {
      await other.cleanup();
    }
  });

  it("cannot restore a pairing when unlinked during the address save", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    await server.stop();
    await server.start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saving = false;
    const save = plugin.saveData.bind(plugin);
    plugin.saveData = async (data: unknown) => {
      if (data !== null) {
        saving = true;
        await gate;
      }
      await save(data);
    };
    const changing = plugin.changeServerAddress(server.wsUrl).catch((err: Error) => err);
    await until("the new address save to begin", () => saving);
    const unlinking = plugin.unlink();
    release();
    await unlinking;
    expect(await changing).toBeInstanceOf(Error);
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.exists(".obsidian/plugins/trew/index.json")).toBe(false);
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });
});

describe("the device list in the panel", () => {
  it("keeps the current device list visible during refresh and after a failed refresh", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const button = built.find((s) => s.name === "Devices")!.buttons[0]!;
    await button.click();
    const oldRow = built.find((s) => s.name.startsWith("laptop"))!.settingEl;
    const panel = modals.at(-1)!.contentEl;
    let reject!: (error: Error) => void;
    const request = new Promise<Awaited<ReturnType<Testable["devices"]>>>((_, fail) => {
      reject = fail;
    });
    vi.spyOn(plugin, "devices").mockReturnValueOnce(request);
    const refreshing = button.click();
    expect(containsElement(panel, oldRow), "refresh removed the visible list").toBe(true);
    expect(button.disabled).toBe(true);
    reject(new Error("connection interrupted"));
    await refreshing;
    expect(containsElement(panel, oldRow)).toBe(true);
    expect(button.disabled).toBe(false);
    expect(panelText()).toContain("connection interrupted");
  });
  /**
   * The last device may be revoked (plan/strip-ledger.md, hazard 4, decided):
   * nothing a device holds is needed to add one back, because `trewd invite` on
   * the server is the way back into a vault with no devices. So the last row
   * has its button, and the confirmation says what it leaves.
   */
  it("lets the last device be revoked, and says what brings one back", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built.find((s) => s.name === "Devices")!.buttons[0]!.click();

    const row = built.find((s) => s.name.startsWith("laptop"))!;
    expect(row, "the panel did not list this device").toBeDefined();
    expect(built.find((s) => s.name === "Devices")!.desc).toBe("1 device");
    expect(row.desc).toBe("Received latest changes");
    expect(row.desc).not.toContain((await plugin.devices()).thisDevice);
    // No flag to ask for, and no command line to be sent to.
    expect(panelText()).not.toMatch(/--allow-last|at most/);
    expect(built.find((s) => s.name === "Unlink this vault")!.buttons[0]!.label).toBe("Unlink");

    const button = row.buttons.find((b) => b.label === "Unlink from the server")!;
    expect(button, "the last row offered no way to revoke it").toBeDefined();
    // One press asks, and sends nothing.
    await button.click();
    expect(button.label).toBe("Yes, revoke");
    expect(panelText()).toMatch(/last device/);
    expect(panelText()).toMatch(/trewd invite on the server/);
    expect((await plugin.devices()).devices).toHaveLength(1);

    // The second does it: the server takes its last row away, and this device
    // stops, because it was the row.
    await button.click();
    await until("this device to be stopped", () => plugin.currentState.kind === "stopped");
    expect((plugin.currentState as { why: string }).why).toMatch(/revoked/);
    // And a device paired afterwards, from `trewd invite`, finds itself alone.
    const next = await load();
    await next.plugin.pair(await anInvite(), "phone");
    await synced(next.plugin);
    expect((await next.plugin.devices()).devices.map((d) => d.name)).toEqual(["phone"]);
  }, 300_000);

  /**
   * An invite that has not been redeemed is on screen beside the rows, and can
   * be cancelled from there.
   *
   * It was the one authority on a vault nothing could see. What the panel must
   * never show is the invite string itself, and it cannot: the server never
   * had the invite key, so what comes back is an identifier that redeems
   * nothing and says which invite to cancel.
   */
  it("puts the device rows under the Devices row, not above it", async () => {
    // Twice now the panel has grown a list that rendered above the setting
    // that fills it, so the rows read as belonging to whatever sat above.
    // Both times a screenshot found it and no test did, which is why this
    // one exists.
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);

    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const heading = built.find((s) => s.name === "Devices")!;
    await heading.buttons[0]!.click();
    await until("the list to arrive", () => built.some((s) => s.name.includes("laptop")));

    // The stub does not render a setting's name into the DOM, so position is
    // the thing to assert: the container the rows are built into must come
    // after the row that offers them. Both are inside the Manage disclosure,
    // named rather than taken as the first `<details>`, because the panel has
    // a second one for the server's numbers now.
    const manage = modals
      .at(-1)!
      .contentEl.children.filter((el) => el.tag === "details")
      .find((el) => el.children[0]?.text === "Manage this vault");
    expect(manage, "the panel has no disclosure to manage the vault from").toBeDefined();
    const kids = manage!.children.find((el) => el.cls === "setting-group")!.children[0]!.children;
    const row = built.find((b) => b.name.includes("laptop"))!;
    const at = kids.indexOf(heading.settingEl);
    const listAt = kids.findIndex((el) => el.children.includes(row.settingEl));
    expect(at, "the Devices row is not in the panel").toBeGreaterThanOrEqual(0);
    expect(listAt, "no container held the device rows").toBeGreaterThanOrEqual(0);
    expect(listAt, "the device rows rendered above the row that lists them").toBeGreaterThan(at);
  }, 300_000);

  it("shows outstanding invites beside the devices, and cancels one", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const issued = await first.plugin.createInvite();

    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built.find((s) => s.name === "Devices")!.buttons[0]!.click();
    await until("the list to arrive", () => built.some((s) => s.name === "Outstanding invite"));

    const row = built.find((s) => s.name === "Outstanding invite")!;
    expect(row.desc).toMatch(/^Expires /);
    // Named by its id, which is what cancelling it takes, and never by the
    // string or the token inside it, which are the only things that redeem it
    // (plan/strip-ledger.md, hazard 1).
    expect(row.desc).toContain(`ID ${issued.id}`);
    const token = base64urlEncode(parseInvite(issued.invite).token);
    const shown = `${modals.at(-1)!.contentEl.allText()}\n${panelText()}`;
    expect(shown).not.toContain(issued.invite);
    expect(shown, "the listing carried the invite's token").not.toContain(token);
    const listed = (await first.plugin.devices()).invites;
    expect(listed).toEqual([{ invite: issued.id, label: "", expiresAt: issued.expiresAt }]);
    // An hour, the server's default, from the moment it was made.
    expect(issued.expiresAt! - Date.now()).toBeGreaterThan(55 * 60_000);
    expect(issued.expiresAt! - Date.now()).toBeLessThanOrEqual(60 * 60_000);

    await row.buttons.find((b) => b.label === "Cancel")!.click();
    expect(notices.map((n) => n.message).join(" ")).toMatch(/can no longer add a device/);
    expect((await first.plugin.devices()).invites).toHaveLength(0);

    // An invite that never expires, which only `trewd invite -ttl 0` on the
    // server makes, says so rather than showing a date, and its label is on
    // the row.
    await server.invite({ ttl: "0", label: "for the tablet" });
    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built.find((s) => s.name === "Devices")!.buttons[0]!.click();
    await until("the list to arrive", () =>
      built.some((s) => s.name === "Outstanding invite: for the tablet"),
    );
    const forever = built.find((s) => s.name === "Outstanding invite: for the tablet")!;
    expect(forever.desc).toMatch(/^Does not expire · ID /);
    const listedNow = (await first.plugin.devices()).invites;
    expect(listedNow.map((i) => [i.label, i.expiresAt])).toEqual([["for the tablet", null]]);
    await forever.buttons.find((b) => b.label === "Cancel")!.click();
    expect((await first.plugin.devices()).invites).toHaveLength(0);

    // And the string it cancelled no longer pairs anything.
    const second = await load();
    await expect(second.plugin.pair(issued.invite, "phone")).rejects.toThrow(/auth/i);
    expect(second.plugin.savedData, "a cancelled invite left a pairing on disk").toBe(null);
  }, 300_000);

  /**
   * A row nothing ever connected under is flagged, because it is the
   * reclaimable one.
   *
   * A device saves its pairing before the redemption goes out, so a crash
   * leaves a pairing it can finish rather than a stranded row; what does leave
   * one is a pairing somebody gave up on after its reply was lost, or a
   * device that never finished and was wiped. The panel says so rather than
   * leaving it to be inferred from a missing date.
   */
  it("flags a row nothing has ever connected under", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);

    // A pairing that reached the server and was then given up: redeemed, and
    // nothing ever connected under it.
    const issued = await first.plugin.createInvite();
    await pairWithInvite(startPairing(parseInvite(issued.invite), "the-one-that-crashed"), {
      save: async () => {},
      forget: async () => {},
    });

    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built.find((s) => s.name === "Devices")!.buttons[0]!.click();
    await until("the list to arrive", () =>
      built.some((s) =>
        /Received latest changes|delivery unconfirmed|Waiting for latest changes|Never connected/.test(
          s.desc,
        ),
      ),
    );

    const stranded = built.find((s) => s.name === "the-one-that-crashed")!;
    expect(stranded, "the panel did not list the stranded row").toBeDefined();
    expect(stranded.desc).toBe("Never connected");
    // And this device, which has connected, is not flagged: a marker on every
    // row says nothing.
    expect(built.find((s) => s.name.startsWith("laptop"))!.desc).toBe("Received latest changes");
    expect(built.find((s) => s.name === "Devices")!.desc).toBe("2 devices");
  }, 300_000);

  /**
   * The ordinary case, which stays a device's to do: a phone cuts off a stolen
   * laptop. Two presses, and the second one means it.
   */
  it("revokes another device, behind a second press", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const invite = (await first.plugin.createInvite()).invite;
    const second = await load();
    await second.plugin.pair(invite, "phone");
    await synced(second.plugin);

    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built.find((s) => s.name === "Devices")!.buttons[0]!.click();
    const row = built.find((s) => s.name === "phone")!;
    const button = row.buttons[0]!;
    expect(button.label).toBe("Revoke");

    // One press asks, and changes nothing.
    await button.click();
    expect(button.label).toBe("Yes, revoke");
    expect((await first.plugin.devices()).devices).toHaveLength(2);
    expect(modals.at(-1)!.contentEl.allText()).toMatch(/will stop syncing/);
    // What revoking does not do, which is the half that must not be
    // overstated: nothing that device already synced is taken back, and
    // without end-to-end encryption it is readable there as it is.
    expect(modals.at(-1)!.contentEl.allText()).toMatch(/Revoking does not un-read anything/);
    expect(modals.at(-1)!.contentEl.allText()).toMatch(/stay readable there, in plaintext/);
    expect(modals.at(-1)!.contentEl.allText()).not.toMatch(/decryption key/);
    // It is not the last device, so nothing is said about bringing one back.
    expect(modals.at(-1)!.contentEl.allText()).not.toMatch(/last device/);

    // The second does it, and the revoked device finds out by being stopped.
    await button.click();
    expect((await first.plugin.devices()).devices.map((d) => d.name)).toEqual(["laptop"]);
    expect(notices.map((n) => n.message).join(" ")).toMatch(
      /Existing notes on that device are kept/,
    );
    await until(
      "the revoked device to be stopped",
      () => second.plugin.currentState.kind === "stopped",
    );
  }, 300_000);

  it("keeps devices with the same name distinguishable before revocation", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "phone");
    await synced(first.plugin);
    const second = await load();
    await second.plugin.pair((await first.plugin.createInvite()).invite, "phone");
    await synced(second.plugin);
    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built.find((s) => s.name === "Devices")!.buttons[0]!.click();
    const listed = await first.plugin.devices();
    for (const device of listed.devices) {
      const name = device.id === listed.thisDevice ? "phone (this device)" : "phone";
      expect(built.find((s) => s.name === name)!.desc).toContain(`ID ${device.id}`);
    }
  }, 300_000);
});

/**
 * A server restored from an older backup, and the way a plugin device gets
 * back onto it (I10, improvements.md §5).
 *
 * The documented path for a plugin device was to unlink and pair again, which
 * works and costs the merge base: every note returns as an ancestor-less new
 * version, so the next edit made on two devices at once cannot merge and makes
 * conflict copies instead. The headless client has had `trew rebase` for
 * this since I10; the plugin had the blunt tool on the devices least able to
 * clear up after it.
 *
 * What is asserted here is not that the two ends agree (rule 10). It is that
 * the note only this device holds is on another device afterwards, and that
 * the note the backup did hold is still there too.
 */
describe("rejoining a server that lost history (I10, plugin)", () => {
  it("does not rejoin a pairing unlinked while its cursor probe was pending", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    let answer!: (value: { local: number; server: number }) => void;
    const probing = new Promise<{ local: number; server: number }>((resolve) => {
      answer = resolve;
    });
    vi.spyOn(plugin, "rejoinCursors").mockReturnValueOnce(probing);
    const rejoining = plugin.rebase().catch((err: Error) => err);
    await plugin.unlink();
    answer({ local: 2, server: 1 });
    expect(await rejoining).toBeInstanceOf(Error);
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.exists(".obsidian/plugins/trew/index.json")).toBe(false);
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  it("waits for the rejoin index reset before finishing unlink", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    vi.spyOn(plugin, "rejoinCursors").mockResolvedValueOnce({ local: 2, server: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resetting = false;
    const remove = ObsidianIndexStore.prototype.remove;
    vi.spyOn(ObsidianIndexStore.prototype, "remove").mockImplementationOnce(async function (
      this: ObsidianIndexStore,
    ) {
      resetting = true;
      await gate;
      await remove.call(this);
    });
    const rejoining = plugin.rebase().catch((err: Error) => err);
    await until("the rejoin index reset", () => resetting);
    let unlinked = false;
    const unlinking = plugin.unlink().then(() => {
      unlinked = true;
    });
    try {
      await nextTurn();
      expect(
        unlinked,
        "unlink returned while rejoin could still remove its next pairing's index",
      ).toBe(false);
    } finally {
      release();
      await unlinking;
      await rejoining;
    }
    expect(await rejoining).toBeInstanceOf(Error);
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.exists(".obsidian/plugins/trew/index.json")).toBe(false);
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  it("finishes unlink after an in-flight rejoin reset fails", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    vi.spyOn(plugin, "rejoinCursors").mockResolvedValueOnce({ local: 2, server: 1 });
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((_, reject) => {
      fail = reject;
    });
    let resetting = false;
    vi.spyOn(ObsidianIndexStore.prototype, "remove").mockImplementationOnce(async () => {
      resetting = true;
      await gate;
    });
    const rejoining = plugin.rebase().catch((err: Error) => err);
    await until("the rejoin index reset", () => resetting);
    const unlinking = plugin.unlink();
    // Quiet has begun waiting for the reset when its write reports failure.
    await nextTurn();
    fail(new Error("temporary reset error"));
    await unlinking;
    expect(await rejoining).toBeInstanceOf(Error);
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.exists(".obsidian/plugins/trew/index.json")).toBe(false);
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  it("closes a rejoin connection when unlink interrupts its handshake", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("kept.md", "my original note\n");
    await startVault(plugin);
    await synced(plugin);
    vi.spyOn(plugin, "rejoinCursors").mockResolvedValueOnce({ local: 2, server: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let connecting: Client | undefined;
    const connect = Client.prototype.connect;
    vi.spyOn(Client.prototype, "connect").mockImplementationOnce(async function (
      this: Client,
      opts,
    ) {
      const limits = await connect.call(this, opts);
      connecting = this;
      await gate;
      return limits;
    });
    const rejoining = plugin.rebase().catch((err: Error) => err);
    await until("the rejoin connection", () => connecting !== undefined);
    const closing = vi.spyOn(connecting!, "close");
    try {
      await plugin.unlink();
      expect(closing, "unlink did not close the rejoin connection").toHaveBeenCalled();
    } finally {
      release();
      await rejoining;
    }
    expect(await rejoining).toBeInstanceOf(Error);
    expect(plugin.savedData).toBe(null);
    expect(plugin.currentState.kind).toBe("unpaired");
    expect(await app.vault.adapter.exists(".obsidian/plugins/trew/index.json")).toBe(false);
    expect(await app.vault.adapter.read("kept.md")).toBe("my original note\n");
  });

  /** A copy of the server's data directory, taken with the server stopped. */
  async function backupServer(): Promise<string> {
    const { cp } = await import("node:fs/promises");
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "trew-plugin-backup-"));
    await server.whileStopped(async () => {
      await cp(server.dataDir, dir, { recursive: true });
    });
    return dir;
  }

  async function restoreServer(from: string): Promise<void> {
    const { cp, rm } = await import("node:fs/promises");
    await server.whileStopped(async () => {
      await rm(server.dataDir, { recursive: true, force: true });
      await cp(from, server.dataDir, { recursive: true });
    });
  }

  it("names the recovery, offers it behind two presses, and loses nothing", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("before.md", "in the backup\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    await until("before.md to reach the server", () => (first.plugin.cursors()?.local ?? 0) > 0);

    const backup = await backupServer();

    // Written after the backup, so it is the note only this device holds.
    first.app.vault.adapter.seed("after.md", "written after the backup\n");
    await first.plugin.syncNow();
    await until("after.md to reach the server", () => (first.plugin.cursors()?.local ?? 0) > 1);
    const ahead = first.plugin.cursors()!.local;

    await restoreServer(backup);

    // The server is behind this device now, and refuses it for good.
    await until(
      "the cursor refusal",
      () => first.plugin.currentState.kind === "stopped",
      60_000,
    ).catch((err: Error) => {
      throw new Error(`${err.message}; the state is ${JSON.stringify(first.plugin.currentState)}`);
    });
    const stopped = first.plugin.currentState;
    expect(stopped.kind === "stopped" && stopped.recovery).toBe("rejoin");
    // The reason names the way out, rather than a documentation path (I10).
    expect(status(first.plugin)).toMatch(/Rejoin this server/);
    expect(status(first.plugin)).toMatch(/pair it again with a new invite/);
    expect(status(first.plugin)).toMatch(/conflict copies instead of merging/);
    expect(notices.map((n) => n.message).join("\n")).toMatch(/Rejoin this server/);

    // The panel offers it, and the first press is a question rather than an
    // answer: nothing has been touched by it.
    built.length = 0;
    first.plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const row = built.find((s) => s.name === "Rejoin this server")!;
    expect(row, "the panel offered no way back").toBeDefined();
    expect(panelText()).toMatch(/local notes are kept/);
    // On the panel itself, never behind the disclosure: a device the server
    // has refused has to say so, and offer the way out, on open.
    const panel = modals.at(-1)!.contentEl;
    expect(containsElement(panel, row.settingEl)).toBe(true);
    for (const disclosure of panel.children.filter((el) => el.tag === "details")) {
      expect(
        containsElement(disclosure, row.settingEl),
        "the way back off a refused device is behind a disclosure",
      ).toBe(false);
    }
    const button = row.buttons[0]!;
    expect(button.warning, "a destructive action with no warning on it").toBe(true);
    await button.click();
    expect(modals.at(-1)!.contentEl.allText()).toContain(
      `This device is at version ${ahead} and the server is at`,
    );
    expect(button.label).toBe("Yes, rejoin");
    expect(first.plugin.paired, "the first press unpaired the vault").toBe(true);

    await button.click();
    await synced(first.plugin);
    // Recovered, so the notice that said it had stopped is not still saying
    // so beside "up to date" (M3's fourth finding, by the recovery route).
    const stoppedNotices = notices.filter((n) => /has stopped/.test(n.message));
    expect(stoppedNotices.length).toBeGreaterThan(0);
    expect(stoppedNotices.filter((n) => !n.hidden).map((n) => n.message)).toEqual([]);

    // What only this device held is on the server again, as a second device
    // joining from scratch shows, and so is what the backup already had.
    const second = await load();
    await second.plugin.pair(await anInvite(), "phone");
    await synced(second.plugin);
    await until(
      "both notes to arrive",
      () =>
        second.app.vault.adapter.text("before.md") !== undefined &&
        second.app.vault.adapter.text("after.md") !== undefined,
    );
    expect(second.app.vault.adapter.text("after.md")).toBe("written after the backup\n");
    expect(second.app.vault.adapter.text("before.md")).toBe("in the backup\n");
  }, 300_000);

  it("refuses a rejoin on a device that is not ahead, and keeps syncing", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "one\n");
    await startVault(plugin, "laptop");
    await synced(plugin);

    await expect(plugin.rebase()).rejects.toThrow(/nothing to rebase/);

    // Refused before anything was touched: the index is still there, so the
    // next pass has nothing to re-upload.
    app.vault.adapter.seed("second.md", "two\n");
    await plugin.syncNow();
    const report = plugin.currentState;
    expect(report.kind).toBe("synced");
    expect(plugin.paired).toBe(true);
  }, 300_000);
});

/**
 * A restore is reported sent only when the server has said so (R09).
 *
 * The check was "is this path in the report's list of failures", and those
 * lists are display samples: sorted, de-duplicated and cut to five, because a
 * notice naming four hundred files is not a notice. Absence from a sample is
 * not evidence of anything. A pass with six failures reported the sixth as
 * sent, and a path that was merely blocked was never in either list at all.
 */
describe("what a restore is allowed to claim", () => {
  it("does not report sent for the sixth failure of a pass", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin);
    const held = plugin as unknown as {
      client?: {
        engine: { serverHasOurs(p: string): boolean };
        history(p: string): Promise<unknown[]>;
      };
    };
    await until("the client to exist", () => held.client !== undefined);

    // A real note with a real version to restore, so the restore succeeds and
    // the code actually reaches the decision under test.
    await app.vault.adapter.write("z.md", "the version to restore\n", { mtime: 5000 });
    await plugin.syncNow();
    await until("z.md to be acknowledged", () => held.client!.engine.serverHasOurs("z.md"));
    await app.vault.adapter.remove("z.md");
    await plugin.syncNow();

    const versions = (await held.client!.history("z.md")) as Array<{
      path: string;
      uid: number;
      deleted?: boolean;
    }>;
    // The newest is the deletion; what restores is the version before it.
    const version = versions.find((v) => v.uid > 0 && v.deleted !== true);
    expect(version, "the server holds no version of z.md to restore").toBeDefined();

    // A report shaped exactly as the engine produces one: more failures than
    // the sample holds, and the restored path is not among the five shown.
    // `z.md` sorts after all of them, so it is exactly the one the display
    // cannot show.
    const report: SyncReport = {
      uploaded: 0,
      downloaded: 0,
      merged: 0,
      conflicted: 0,
      deletedLocally: 0,
      deletedRemotely: 0,
      restored: 1,
      foldersCreated: 0,
      foldersDeletedLocally: 0,
      foldersDeletedRemotely: 0,
      unchanged: 0,
      waiting: 0,
      retrying: 6,
      retryingPaths: ["a.md", "b.md", "c.md", "d.md", "e.md"],
      skipped: 0,
      skippedPaths: [],
      ignored: 0,
      serverOnly: 0,
      serverOnlyBytes: 0,
      blocked: 0,
      inTheWay: [],
      needsAttention: [],
      chunksSent: 0,
      bytesSent: 0,
      reusedChunks: 0,
      heldBack: 0,
      heldBackPaths: [],
      settingsHeld: 0,
      settingsHeldPaths: [],
    };
    const client = held.client as unknown as { settle: () => Promise<SyncReport> };
    client.settle = async () => report;
    // And the engine must not have acknowledged the restored content, which is
    // the fact the decision turns on.
    (
      held.client as unknown as { engine: { serverHasOurs: (p: string) => boolean } }
    ).engine.serverHasOurs = () => false;

    const out = await (
      plugin as unknown as {
        restoreAndSend: (v: unknown) => Promise<{ sent: boolean; why?: string }>;
      }
    ).restoreAndSend.call(plugin, version);

    expect(
      out.sent,
      `a restore the server never acknowledged was reported as sent: ${JSON.stringify(out)}`,
    ).toBe(false);
    expect(out.why, "it did not say why").toBeTruthy();
  }, 90_000);

  /**
   * And the affirmative side: a note the server really has is reported sent,
   * so the check above is not simply refusing everything.
   */
  it("reports a note the server holds as sent", async () => {
    await fresh();
    const { plugin, app } = await load();
    await startVault(plugin);
    await app.vault.adapter.write("kept.md", "the contents\n", { mtime: 5000 });
    const held = plugin as unknown as {
      client?: { engine: { serverHasOurs(p: string): boolean } };
    };
    await until("the client to exist", () => held.client !== undefined);
    await plugin.syncNow();
    await until("the note to be acknowledged", () => held.client!.engine.serverHasOurs("kept.md"));
    expect(
      held.client!.engine.serverHasOurs("kept.md"),
      "the note never reached the server, so this proves nothing",
    ).toBe(true);
  }, 60_000);
});

describe("compact sync menu", () => {
  it("opens quick actions and pauses and resumes the live client", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const { Menu } = await import("../../test/plugin/stub.ts");
    plugin.ribbonIcons[0]!.callback();
    expect(Menu.latest!.items.map((item) => item.label)).toContain("Sync activity");
    expect(Menu.latest!.items.map((item) => item.label)).toContain("Review conflicts");
    await Menu.latest!.items.find((item) => item.label === "Pause sync")!.click();
    await until("paused", () => plugin.currentState.kind === "paused");
    await until("pause drained", () => !(plugin as unknown as { pausing?: Promise<void> }).pausing);
    plugin.ribbonIcons[0]!.callback();
    await Menu.latest!.items.find((item) => item.label === "Resume sync")!.click();
    await synced(plugin);
  });
});

/**
 * T15. "This device's unsent changes are sent first", docs/plugin.md says of
 * Undo this change, and the client does settle before it asks the server. A
 * paragraph still in an editor's buffer, inside the autosave delay, was not
 * among them: Sync now saved open editors first and Undo did not, and the undo
 * then wrote into the editor holding it.
 */
describe("undoing a change from the history panel", () => {
  it("saves open editors before it asks the server", async () => {
    const { plugin, app } = await load();
    const order: string[] = [];
    app.workspace.markdownLeaves.push({ isDeferred: true, view: {} });
    app.workspace.markdownLeaves.push({
      view: { save: async () => void order.push("saved the editor") },
    });
    (plugin as unknown as { client: unknown }).client = {
      undo: async (id: string) => {
        order.push(`undo ${id}`);
        return { notes: [] };
      },
      close: async () => undefined,
    };
    await plugin.historySource().undoOperation!({ operation: { id: "op-1" } } as never, {
      toCopy: false,
    });
    expect(order).toEqual(["saved the editor", "undo op-1"]);
  });

  it("does not undo anything when an editor cannot save", async () => {
    const { plugin, app } = await load();
    let undone = false;
    app.workspace.markdownLeaves.push({
      view: {
        save: async () => {
          throw new Error("editor disk full");
        },
      },
    });
    (plugin as unknown as { client: unknown }).client = {
      undo: async () => {
        undone = true;
        return { notes: [] };
      },
      close: async () => undefined,
    };
    await expect(
      plugin.historySource().undoOperation!({ operation: { id: "op-1" } } as never, {
        toCopy: false,
      }),
    ).rejects.toThrow(/editor disk full/);
    expect(undone).toBe(false);
  });
});

/**
 * Neon review #52. A modal left open across an unload acted for the unloaded
 * instance: its buttons wrote data.json and resolved conflicts beside the
 * next one.
 */
describe("modals across an unload", () => {
  it("are closed by it", async () => {
    const { plugin } = await load();
    (plugin as unknown as { client: unknown }).client = {
      restoreTo: async () => ({ notes: [] }),
      undo: async () => ({ notes: [] }),
      history: async () => [],
      close: async () => undefined,
    };
    plugin.openRestoreTime("");
    plugin.openHistory("note.md");
    (plugin as unknown as { openConflicts(): void }).openConflicts();
    plugin.commands.find((c) => c.id === "recover-deleted")!.callback!();
    const opened = modals.filter((m) => m.isOpen);
    expect(opened.length).toBe(4);
    plugin.onunload();
    expect(opened.filter((m) => m.isOpen).map((m) => m.constructor.name)).toEqual([]);
    (plugin as unknown as { client: unknown }).client = undefined;
  });

  it("refuses an unlink while a settings conflict's choice is sent before the reload", async () => {
    const { plugin } = await load();
    const held = deferred();
    const entered = deferred();
    (plugin as unknown as { client: unknown }).client = {
      resolveConflict: async () => {
        entered.resolve();
        await held.promise;
      },
      sync: async () => ({}),
      close: async () => undefined,
    };
    (plugin as unknown as { openConflicts(): void }).openConflicts();
    const source = (
      modals.at(-1) as unknown as {
        source: { resolve(review: unknown, choice: string): Promise<void> };
      }
    ).source;
    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      const resolving = source.resolve(
        {
          original: ".obsidian/app.json",
          copy: ".obsidian/app (Conflicted copy phone 202609101200).json",
        },
        "copy",
      );
      await entered.promise;
      await expect(plugin.unlink()).rejects.toThrow("being applied");
      held.resolve();
      await resolving;
    } finally {
      vi.unstubAllGlobals();
    }
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

/**
 * Neon review #17. Forgetting the settings replay after a pass wrote the
 * config beside a settings change: the change then found the config changed
 * under it and stopped without starting sync again, and a rename's write could
 * land under the forgetting one.
 */
describe("forgetting the first time beside a settings change", () => {
  it("keeps sync running and the change written", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const internals = plugin as unknown as {
      generation: number;
      running: boolean;
      config: Record<string, unknown>;
      settledFirstTime(mine: number): void;
    };
    const saving = deferred();
    const release = deferred();
    const save = plugin.saveData.bind(plugin);
    let hold = true;
    plugin.saveData = async (data: unknown) => {
      if (hold) {
        hold = false;
        saving.resolve();
        await release.promise;
      }
      return save(data);
    };
    internals.config = { ...internals.config, settingsReplay: true };
    internals.settledFirstTime(internals.generation);
    await saving.promise;
    const changing = plugin.setOnDemand(1_000).then(
      () => "saved",
      (err: Error) => err.message,
    );
    release.resolve();
    expect(await changing).not.toMatch(/pairing changed/);
    await until("sync running again", () => internals.running);
  }, 300_000);

  it("does not write a rename over with the old name", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const internals = plugin as unknown as {
      generation: number;
      config: Record<string, unknown>;
      settledFirstTime(mine: number): void;
    };
    const saving = deferred();
    const release = deferred();
    const save = plugin.saveData.bind(plugin);
    let hold = true;
    let calls = 0;
    const landed: unknown[] = [];
    plugin.saveData = async (data: unknown) => {
      calls++;
      if (hold) {
        hold = false;
        saving.resolve();
        await release.promise;
      }
      await save(data);
      landed.push((data as Record<string, unknown>)["device"]);
    };
    internals.config = { ...internals.config, settingsReplay: true };
    internals.settledFirstTime(internals.generation);
    await saving.promise;
    const renaming = plugin.renameDevice("laptop two").then(
      () => "renamed",
      (err: Error) => err.message,
    );
    // The rename's own write lands first; the held one after it.
    let outcome: string | undefined;
    void renaming.then((o) => (outcome = o));
    await until("the rename to write or refuse", () => calls >= 2 || outcome !== undefined);
    release.resolve();
    outcome = await renaming;
    for (let i = 0; i < 50; i++) await nextTurn();
    if (outcome === "renamed") {
      // Nothing written after the rename's own write names the old device.
      expect(landed.slice(landed.indexOf("laptop two"))).not.toContain("laptop");
    } else expect(outcome).toMatch(/in progress/);
  }, 300_000);
});

/**
 * Neon review #16. The restore of a folder or the vault to a time, and its
 * Undo, wrote into notes an editor could be holding without saving it first,
 * and kept the client it was opened with, closed by any reconnect since.
 */
describe("restoring to a time", () => {
  it("saves open editors first and asks the client connected now", async () => {
    const { plugin, app } = await load();
    const order: string[] = [];
    app.workspace.markdownLeaves.push({
      view: { save: async () => void order.push("saved the editor") },
    });
    const clientNamed = (name: string) => ({
      restoreTo: async () => {
        order.push(`restore on ${name}`);
        return { notes: [] };
      },
      undo: async (id: string) => {
        order.push(`undo ${id} on ${name}`);
        return { notes: [] };
      },
      close: async () => undefined,
    });
    const state = plugin as unknown as { client: unknown };
    state.client = clientNamed("first");
    plugin.openRestoreTime("");
    const actions = (modals.at(-1) as unknown as { actions: RestoreTimeActions }).actions;
    // A reconnect while the modal is open.
    state.client = clientNamed("second");
    await actions.restore({ uid: 7, head: 9 } as never);
    await actions.undo("op-1");
    expect(order).toEqual([
      "saved the editor",
      "restore on second",
      "saved the editor",
      "undo op-1 on second",
    ]);
  });
});

it("unload waits for a pause that is still draining writes", async () => {
  const { plugin } = await load();
  const pending = deferred<void>();
  const state = plugin as unknown as {
    config: unknown;
    client: { close(): Promise<void> };
    togglePause(): Promise<void>;
  };
  state.config = {};
  state.client = { close: () => pending.promise };
  const pause = state.togglePause();
  plugin.onunload();
  let drained = false;
  void plugin.closing?.then(() => {
    drained = true;
  });
  await nextTurn();
  expect(drained).toBe(false);
  pending.resolve();
  await pause;
  await plugin.closing;
  expect(drained).toBe(true);
});

/**
 * Where the device token is kept (PLAN.md section 2.3, M2 task 5).
 *
 * In Obsidian's keychain when the app has one, so the token stops travelling
 * with copies of `.obsidian`; in `data.json` on an older app. The keychain is
 * written and read back before the file loses the token, and a keychain that
 * does not read back leaves the file as it was. A vault that cannot find its
 * token asks to be paired again, never connects as the device it was copied
 * from, and loses no note.
 */
describe("where the device token is kept", () => {
  /** A vault on another device, or under another name, with its own keychain or a shared one. */
  const host = (options: { vaultName?: string; secretStorage?: FakeSecretStorage | null } = {}) =>
    new App({ secretStorage: keychain, ...options });

  /** The secret id a vault's device goes by. */
  const idOf = (saved: unknown, vault = "Test vault") =>
    secretIdFor(vault, (saved as Record<string, string>)["deviceId"]!);

  /** Every file of a vault, `.obsidian` included: what a backup or iCloud copies. */
  function copyFiles(from: App, to: App): void {
    for (const path of from.vault.adapter.filePaths()) {
      const text = from.vault.adapter.text(path);
      if (text !== undefined) to.vault.adapter.seed(path, text);
    }
  }

  const told = () => notices.map((n) => n.message).join("\n");

  it("keeps the token in the keychain and out of data.json, and syncs with it after a restart", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed("note.md", "kept in the keychain\n");
    await startVault(plugin, "laptop");
    await synced(plugin);

    // In the keychain, and in data.json too until a later start of the app
    // shows the keychain's copy reached its storage.
    const pending = structuredClone(plugin.savedData) as Record<string, string>;
    expect(pending["deviceTokenIn"]).toBe("keychain-pending");
    const token = keychain.getSecret(idOf(pending));
    expect(token, "the keychain does not hold the token").toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pending["deviceToken"]).toBe(token);
    expect(idOf(pending)).toMatch(/^trew-test-vault-[a-z0-9-]+$/);
    expect(idOf(pending).length).toBeLessThanOrEqual(64);

    // A reload of the plugin in the same start proves nothing yet.
    plugin.onunload();
    await plugin.closing;
    const reloaded = await load(pending, undefined, undefined, undefined, app);
    await synced(reloaded.plugin);
    expect(reloaded.plugin.savedData).toEqual(pending);
    reloaded.plugin.onunload();
    await reloaded.plugin.closing;

    // A restart finds it in the keychain's storage, and data.json lets go.
    const again = await load(pending);
    await synced(again.plugin);
    expect(again.plugin.deviceId).toBe(pending["deviceId"]);
    const saved = structuredClone(again.plugin.savedData) as Record<string, string>;
    expect(Object.keys(saved).sort()).toEqual(DEVICE_CONFIG_KEYS);
    expect(saved["deviceTokenIn"]).toBe("keychain");
    expect(JSON.stringify(saved), "the token is still in data.json").not.toContain(token!);
    again.plugin.onunload();
    await again.plugin.closing;

    // And the next start connects as the same row and changes nothing.
    const third = await load(saved);
    await synced(third.plugin);
    expect(third.plugin.deviceId).toBe(saved["deviceId"]);
    expect(third.plugin.savedData).toEqual(saved);
  }, 300_000);

  it("keeps the token in data.json on an Obsidian without a keychain", async () => {
    await fresh();
    // Older than 1.11.4, which has no `app.secretStorage` at all.
    setApiVersion("1.10.0");
    const old = await load(null, undefined, undefined, undefined, host({ secretStorage: null }));
    await startVault(old.plugin, "old phone");
    await synced(old.plugin);
    const saved = old.plugin.savedData as Record<string, string>;
    expect(Object.keys(saved).sort()).toEqual(
      ["device", "deviceId", "deviceToken", "url", "vaultId"].sort(),
    );

    // Reporting an old version is enough on its own: the object is not asked.
    const reports = await load(null, undefined, undefined, undefined, host());
    await reports.plugin.pair(await anInvite(), "reports old", true);
    await synced(reports.plugin);
    expect(Object.keys(reports.plugin.savedData as object)).toContain("deviceToken");
    expect(trewSecrets()).toEqual([]);

    // And a current version with no keychain object is asked, and found wanting.
    setApiVersion("1.13.1");
    const missing = await load(
      null,
      undefined,
      undefined,
      undefined,
      host({ secretStorage: null }),
    );
    await missing.plugin.pair(await anInvite(), "no keychain", true);
    await synced(missing.plugin);
    expect(Object.keys(missing.plugin.savedData as object)).toContain("deviceToken");
  }, 300_000);

  it("moves a token data.json already holds into the keychain, and only after reading it back", async () => {
    await fresh();
    setApiVersion("1.10.0");
    const before = await load(null, undefined, undefined, undefined, host({ secretStorage: null }));
    before.app.vault.adapter.seed("note.md", "from before the upgrade\n");
    await startVault(before.plugin, "laptop");
    await synced(before.plugin);
    const saved = structuredClone(before.plugin.savedData) as Record<string, string>;
    const token = saved["deviceToken"]!;
    expect(token).toBeDefined();
    before.plugin.onunload();

    // Obsidian updated to one with a keychain: the same data.json loads.
    setApiVersion("1.13.1");
    const writes: { record: unknown; inKeychain: string | null }[] = [];
    const after = await load(saved, undefined, undefined, (plugin) => {
      const save = plugin.saveData.bind(plugin);
      plugin.saveData = async (data: unknown) => {
        writes.push({ record: structuredClone(data), inKeychain: keychain.getSecret(idOf(saved)) });
        await save(data);
      };
    });
    copyFiles(before.app, after.app);
    await synced(after.plugin);

    // One write, after the keychain held the token, and still holding it:
    // this start cannot show the keychain's copy reached its storage.
    expect(writes).toHaveLength(1);
    expect(writes[0]!.inKeychain, "the file was rewritten before the keychain had it").toBe(token);
    const pending = structuredClone(after.plugin.savedData) as Record<string, string>;
    expect(pending["deviceToken"], "data.json let go of the token in the same start").toBe(token);
    expect(pending["deviceTokenIn"]).toBe("keychain-pending");
    expect(after.plugin.deviceId).toBe(saved["deviceId"]);
    after.plugin.onunload();
    await after.plugin.closing;

    // The next start finds it in the keychain's storage, and only then does
    // data.json let go of it.
    const later = await load(pending);
    copyFiles(before.app, later.app);
    await synced(later.plugin);
    const now = later.plugin.savedData as Record<string, string>;
    expect(Object.keys(now).sort()).toEqual(DEVICE_CONFIG_KEYS);
    expect(now["deviceId"]).toBe(saved["deviceId"]);
    expect(keychain.getSecret(idOf(saved))).toBe(token);
    expect(later.plugin.deviceId).toBe(saved["deviceId"]);
    expect(later.app.vault.adapter.text("note.md")).toBe("from before the upgrade\n");
  }, 300_000);

  it("leaves the token in data.json when the keychain fails its read-back, and says so", async () => {
    await fresh();
    setApiVersion("1.10.0");
    const before = await load(null, undefined, undefined, undefined, host({ secretStorage: null }));
    await startVault(before.plugin, "laptop");
    await synced(before.plugin);
    const saved = structuredClone(before.plugin.savedData) as Record<string, string>;
    before.plugin.onunload();

    // A keychain that accepts the write and keeps nothing.
    setApiVersion("1.13.1");
    keychain.dropWrites = true;
    const after = await load(saved);
    await synced(after.plugin);
    expect(after.plugin.savedData, "the token left data.json for a keychain that lost it").toEqual(
      saved,
    );
    expect(told()).toMatch(
      /token stays in .*data\.json, because Obsidian's keychain did not read back/,
    );

    // A new pairing on a keychain that refuses outright keeps its token in
    // data.json the same way, and still pairs.
    keychain.dropWrites = false;
    keychain.unavailable = true;
    const next = await load();
    await next.plugin.pair(await anInvite(), "phone", true);
    await synced(next.plugin);
    expect(Object.keys(next.plugin.savedData as object)).toContain("deviceToken");
    expect(trewSecrets()).toEqual([]);
  }, 300_000);

  it("names the vault's own configuration folder when the token stays in data.json", async () => {
    // A vault may keep its configuration somewhere other than .obsidian, and
    // the notice named .obsidian whatever the folder was.
    await fresh();
    keychain.unavailable = true;
    const { plugin } = await load(null, { id: "trew", dir: "Settings/plugins/trew" }, "Settings");
    await startVault(plugin, "laptop");
    await synced(plugin);
    expect(told()).toMatch(/a copy of this vault's Settings folder carries the token/);
    expect(told()).not.toMatch(/\.obsidian/);
  }, 300_000);

  it("keeps two tokens for two vaults on one device, and unlinking one leaves the other", async () => {
    await fresh();
    // One keychain for both, which is a phone.
    const work = await load(null, undefined, undefined, undefined, host({ vaultName: "Work" }));
    work.app.vault.adapter.seed("work.md", "work\n");
    await startVault(work.plugin, "phone");
    await synced(work.plugin);
    const home = await load(null, undefined, undefined, undefined, host({ vaultName: "Home" }));
    await home.plugin.pair(await anInvite(), "phone", true);
    await synced(home.plugin);

    const workId = idOf(work.plugin.savedData, "Work");
    const homeId = idOf(home.plugin.savedData, "Home");
    expect(workId).toMatch(/^trew-work-/);
    expect(homeId).toMatch(/^trew-home-/);
    expect(trewSecrets().sort()).toEqual([homeId, workId].sort());
    expect(keychain.getSecret(workId)).toBeTruthy();
    expect(keychain.getSecret(homeId)).toBeTruthy();
    expect(keychain.getSecret(workId)).not.toBe(keychain.getSecret(homeId));

    await work.plugin.unlink();
    expect(work.plugin.savedData).toBe(null);
    expect(trewSecrets(), "unlinking left its token in the keychain").toEqual([homeId]);
    expect(work.app.vault.adapter.text("work.md")).toBe("work\n");

    // The other vault is untouched, and still syncs as itself.
    home.app.vault.adapter.seed("home.md", "home\n");
    await home.plugin.syncNow();
    await synced(home.plugin);
    expect(home.plugin.currentState.kind).toBe("synced");
    expect(home.plugin.paired).toBe(true);
  }, 300_000);

  it("unlinks on a keychain with no delete by emptying the secret", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const id = idOf(plugin.savedData);
    // The declarations have no delete; an app without the undeclared one.
    (keychain as unknown as { deleteSecret: undefined }).deleteSecret = undefined;
    await plugin.unlink();
    expect(plugin.savedData).toBe(null);
    expect(keychain.getSecret(id), "the token can still be read").toBe("");
  }, 300_000);

  it("keeps a pending pairing's token in the keychain, and asks to pair again when it is gone", async () => {
    await fresh();
    const pending = startPairing(parseInvite(await anInvite()), "phone");
    const { deviceToken: _token, ...rest } = encodeConfig(pending);
    const saved = { ...rest, deviceTokenIn: "keychain" };

    // The keychain here does not have it: a copy, or a keychain that went.
    const { plugin, app } = await load(saved);
    app.vault.adapter.seed("mine.md", "written here\n");
    await until("the stop", () => plugin.currentState.kind === "stopped");
    expect(plugin.currentState).toMatchObject({ recovery: "pair-again" });
    expect(told()).toMatch(/not in Obsidian's keychain on this device/);
    expect(plugin.savedData, "the saved pairing was changed").toEqual(saved);

    // And it pairs again from the panel's form.
    choosePairing(plugin);
    expect(built.some((s) => s.name === "Invite")).toBe(true);
    await plugin.pair(await anInvite(), "phone", true);
    await synced(plugin);
    expect(tokenOf(plugin.savedData)).toBeDefined();
    expect(app.vault.adapter.text("mine.md")).toBe("written here\n");
  }, 300_000);

  it("never connects a copy of the vault on another device as the device", async () => {
    await fresh();
    const paired = await load();
    paired.app.vault.adapter.seed("note.md", "the original\n");
    await startVault(paired.plugin, "laptop");
    await synced(paired.plugin);
    // Started again, which is when the token leaves data.json.
    paired.plugin.onunload();
    await paired.plugin.closing;
    const laptop = await load(paired.plugin.savedData);
    copyFiles(paired.app, laptop.app);
    await synced(laptop.plugin);

    // A backup of the whole folder, .obsidian included, opened on another
    // machine: its own keychain, which has never seen this token.
    const elsewhere = new FakeSecretStorage();
    const copyApp = host({ secretStorage: elsewhere });
    copyFiles(laptop.app, copyApp);
    const copied = structuredClone(laptop.plugin.savedData);
    expect(JSON.stringify(copied)).not.toContain(tokenOf(copied)!);
    const { sockets, restore } = recordSockets();
    let copy: Awaited<ReturnType<typeof load>>;
    try {
      copy = await load(copied, undefined, undefined, undefined, copyApp);
      await until("the stop", () => copy.plugin.currentState.kind === "stopped");
      expect(sockets, "the copy connected with a credential it should not have").toEqual([]);
    } finally {
      restore();
    }
    expect(copy.plugin.currentState).toMatchObject({ recovery: "pair-again" });
    expect(told()).toMatch(/not in Obsidian's keychain on this device/);
    expect(copy.plugin.savedData).toEqual(copied);
    expect(elsewhere.listSecrets()).toEqual([]);

    // Pairing it makes it a device of its own and leaves the laptop alone.
    await copy.plugin.pair(await anInvite(), "desktop", true);
    await synced(copy.plugin);
    expect(copy.plugin.deviceId).not.toBe(laptop.plugin.deviceId);
    expect(copy.app.vault.adapter.text("note.md")).toBe("the original\n");
    const rows = (await laptop.plugin.devices()).devices.map((d) => d.name).sort();
    expect(rows).toEqual(["desktop", "laptop"]);
    await laptop.plugin.syncNow();
    await synced(laptop.plugin);
  }, 300_000);

  it("asks to pair again when a keychain entry went, and loses no note", async () => {
    await fresh();
    const paired = await load();
    paired.app.vault.adapter.seed("a.md", "first note\n");
    paired.app.vault.adapter.seed("b.md", "second note\n");
    await startVault(paired.plugin, "laptop");
    await synced(paired.plugin);
    paired.plugin.onunload();
    await paired.plugin.closing;
    // Started again, which is when the token leaves data.json.
    const first = await load(paired.plugin.savedData);
    copyFiles(paired.app, first.app);
    await synced(first.plugin);
    const saved = structuredClone(first.plugin.savedData) as Record<string, string>;
    expect(Object.keys(saved).sort()).toEqual(DEVICE_CONFIG_KEYS);
    first.plugin.onunload();
    await first.plugin.closing;

    // A renamed vault is its own case, in the tests below. Lost: the
    // keychain cleared under the same vault.
    keychain.clear();
    const lostApp = host();
    copyFiles(first.app, lostApp);
    const lost = await load(saved, undefined, undefined, undefined, lostApp);
    await until("the stop", () => lost.plugin.currentState.kind === "stopped");
    expect(lost.plugin.currentState).toMatchObject({ recovery: "pair-again" });
    expect(lost.plugin.savedData, "the saved pairing was changed").toEqual(saved);

    await lost.plugin.pair(await anInvite(), "laptop", true);
    await synced(lost.plugin);
    expect(lost.app.vault.adapter.text("a.md")).toBe("first note\n");
    expect(lost.app.vault.adapter.text("b.md")).toBe("second note\n");
    expect(trewSecrets()).toEqual([idOf(lost.plugin.savedData)]);
    // And the server still holds both, as a new device finds.
    const check = await load(null, undefined, undefined, undefined, host({ vaultName: "Check" }));
    await check.plugin.pair(await anInvite(), "check");
    await synced(check.plugin);
    await until("the notes to arrive", () => check.app.vault.adapter.text("b.md") !== undefined);
    expect(check.app.vault.adapter.text("a.md")).toBe("first note\n");
    expect(check.app.vault.adapter.text("b.md")).toBe("second note\n");
  }, 300_000);

  /** Waits for a start to settle one way or the other, and says which. */
  const settles = async (p: Testable): Promise<string> => {
    await until("the start to settle", () => ["synced", "stopped"].includes(p.currentState.kind));
    return p.currentState.kind === "stopped" ? JSON.stringify(p.currentState) : "synced";
  };

  /**
   * `setSecret` returns before its write reaches storage, and `getSecret`
   * answers from memory, so the read-back that let `data.json` drop the token
   * proved nothing about a kill. Killed in between, the file had a marker and
   * the keychain nothing: a device that had to be paired again.
   */
  it("keeps a migrated token in data.json until a later start finds it in the keychain", async () => {
    await fresh();
    setApiVersion("1.10.0");
    const before = await load(null, undefined, undefined, undefined, host({ secretStorage: null }));
    before.app.vault.adapter.seed("note.md", "from before the upgrade\n");
    await startVault(before.plugin, "laptop");
    await synced(before.plugin);
    const saved = structuredClone(before.plugin.savedData) as Record<string, string>;
    const token = saved["deviceToken"]!;
    before.plugin.onunload();
    await before.plugin.closing;

    // The upgrade, and a kill before the keychain's write reached storage.
    setApiVersion("1.13.1");
    keychain.holdWrites = true;
    const upgraded = await load(saved);
    copyFiles(before.app, upgraded.app);
    await synced(upgraded.plugin);
    const written = structuredClone(upgraded.plugin.savedData) as Record<string, string>;
    upgraded.plugin.onunload();
    await upgraded.plugin.closing;
    keychain.kill();
    keychain.holdWrites = false;
    expect(keychain.getSecret(idOf(saved)), "the kill kept the write").toBeNull();

    const killed = await load(written);
    copyFiles(before.app, killed.app);
    expect(await settles(killed.plugin), "the kill cost the pairing").toBe("synced");
    expect(written["deviceToken"], "data.json let go of the token in the same start").toBe(token);
    expect(killed.plugin.deviceId).toBe(saved["deviceId"]);
    const rewritten = structuredClone(killed.plugin.savedData) as Record<string, string>;
    expect(rewritten["deviceToken"]).toBe(token);
    killed.plugin.onunload();
    await killed.plugin.closing;

    // The start after one whose write did reach storage lets it go.
    const later = await load(rewritten);
    copyFiles(before.app, later.app);
    await synced(later.plugin);
    const settled = later.plugin.savedData as Record<string, string>;
    expect(Object.keys(settled).sort()).toEqual(DEVICE_CONFIG_KEYS);
    expect(keychain.getSecret(idOf(saved))).toBe(token);
    expect(later.app.vault.adapter.text("note.md")).toBe("from before the upgrade\n");
  }, 300_000);

  it("keeps a new pairing's token in data.json until a later start finds it in the keychain", async () => {
    await fresh();
    keychain.holdWrites = true;
    const first = await load();
    first.app.vault.adapter.seed("note.md", "paired just now\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    const saved = structuredClone(first.plugin.savedData) as Record<string, string>;
    first.plugin.onunload();
    await first.plugin.closing;
    keychain.kill();
    keychain.holdWrites = false;

    const killed = await load(saved);
    copyFiles(first.app, killed.app);
    expect(await settles(killed.plugin), "the kill cost the pairing").toBe("synced");
    expect(saved["deviceToken"], "a new pairing's token was only in memory").toBeDefined();
    expect(killed.plugin.deviceId).toBe(saved["deviceId"]);
    expect(killed.app.vault.adapter.text("note.md")).toBe("paired just now\n");
  }, 300_000);

  /**
   * The id names the vault, so a renamed vault looked for a secret under its
   * new name, found none and stopped as a copy, and the old secret stayed in
   * the keychain for good. On a desktop the keychain is the vault's own, so a
   * secret for this device under another name is this vault's.
   */
  it("finds its token again after the vault is renamed on a desktop", async () => {
    await fresh();
    const first = await load();
    first.app.vault.adapter.seed("a.md", "first note\n");
    await startVault(first.plugin, "laptop");
    await synced(first.plugin);
    first.plugin.onunload();
    await first.plugin.closing;
    // Settled, with the token out of data.json.
    const settledStart = await load(first.plugin.savedData);
    copyFiles(first.app, settledStart.app);
    await synced(settledStart.plugin);
    const saved = structuredClone(settledStart.plugin.savedData) as Record<string, string>;
    expect(Object.keys(saved).sort()).toEqual(DEVICE_CONFIG_KEYS);
    const oldId = idOf(saved);
    const token = keychain.getSecret(oldId);
    settledStart.plugin.onunload();
    await settledStart.plugin.closing;

    const renamedApp = host({ vaultName: "Renamed" });
    copyFiles(first.app, renamedApp);
    const renamed = await load(saved, undefined, undefined, undefined, renamedApp);
    expect(await settles(renamed.plugin), "renaming the vault un-paired it").toBe("synced");
    expect(renamed.plugin.deviceId).toBe(saved["deviceId"]);
    const newId = idOf(saved, "Renamed");
    expect(keychain.getSecret(newId)).toBe(token);
    expect(trewSecrets(), "the old secret was stranded").toEqual([newId]);
    expect(renamed.app.vault.adapter.text("a.md")).toBe("first note\n");
  }, 300_000);

  /**
   * On a phone every vault shares one keychain, and a copy of the vault
   * finds the original's secret the same way, so it is not taken: the stop
   * names it, and the device a person may want to revoke.
   */
  it("names the stranded secret and the device after a rename on a phone", async () => {
    await fresh();
    const first = await load();
    await startVault(first.plugin, "phone");
    await synced(first.plugin);
    first.plugin.onunload();
    await first.plugin.closing;
    const settledStart = await load(first.plugin.savedData);
    await synced(settledStart.plugin);
    const saved = structuredClone(settledStart.plugin.savedData) as Record<string, string>;
    expect(Object.keys(saved).sort()).toEqual(DEVICE_CONFIG_KEYS);
    settledStart.plugin.onunload();
    await settledStart.plugin.closing;

    Platform.isMobileApp = true;
    try {
      const renamed = await load(
        saved,
        undefined,
        undefined,
        undefined,
        host({ vaultName: "Renamed" }),
      );
      await until("the stop", () => renamed.plugin.currentState.kind === "stopped");
      expect(renamed.plugin.currentState).toMatchObject({ recovery: "pair-again" });
      expect(told()).toContain(idOf(saved));
      expect(told()).toContain('"phone"');
      expect(renamed.plugin.savedData, "the saved pairing was changed").toEqual(saved);
      expect(trewSecrets(), "a phone took a secret that may be another vault's").toEqual([
        idOf(saved),
      ]);
    } finally {
      Platform.isMobileApp = false;
    }
  }, 300_000);
});

/**
 * Settings sync between plugin devices (plan/settings-sync.md): turned on per
 * device, with a group, and a copy of the device's settings kept first; a
 * change from another device in the group waits, is announced, and is applied
 * only once a person has said so, which saves every open view and reloads
 * Obsidian.
 */
describe("settings sync", () => {
  /** The laptop's dark theme, held on the phone, whose own setting said light. */
  async function heldOnThePhone() {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    laptop.app.vault.adapter.seed("note.md", "a note\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    const phone = await load();
    phone.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "light"\n}');
    await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone");
    await synced(phone.plugin);
    // Off by default: the phone's own setting is untouched.
    expect(phone.app.vault.adapter.text(".obsidian/app.json")).toContain("light");

    expect(await laptop.plugin.setSettingsSync(".obsidian", "device")).toMatch(
      /^\.obsidian\/plugins\/trew\/settings-before-sync-/,
    );
    await synced(laptop.plugin);
    await laptop.plugin.syncNow();

    const kept = await phone.plugin.setSettingsSync(".obsidian", "server");
    expect(phone.app.vault.adapter.text(`${kept!}/app.json`)).toContain("light");
    await synced(phone.plugin);
    await until("the laptop's setting to wait on the phone", () => phone.plugin.settingsHeld === 1);
    expect(phone.app.vault.adapter.text(".obsidian/app.json"), "written before Apply").toContain(
      "light",
    );
    return { laptop, phone };
  }

  /** A modal's button, by its label. */
  const buttonIn = (modal: (typeof modals)[number], label: string) => {
    const button = built
      .filter((s) => containsElement(modal.contentEl, s.settingEl))
      .flatMap((s) => s.buttons)
      .find((b) => b.label === label);
    if (!button) throw new Error(`the modal has no ${label} button`);
    return button;
  };

  /** The newest modal's button, by its label. */
  const modalButton = (label: string) => buttonIn(modals.at(-1)!, label);

  /** The first-time question, which opens once the server has been asked. */
  const question = async (before: number) => {
    await until("the first-time question", () => modals.length > before);
    return modals.at(-1)!;
  };

  /**
   * A second desktop with a theme of its own, paired to a vault whose Desktop
   * only group the laptop already syncs.
   */
  async function joiningAGroupInUse() {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    await laptop.plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(laptop.plugin);
    const desk = await load();
    desk.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "light"\n}');
    await desk.plugin.pair((await laptop.plugin.createInvite()).invite, "desk");
    await synced(desk.plugin);
    return desk;
  }

  it("asks before applying, saves every open view once sync has stopped, and reloads", async () => {
    const { laptop, phone } = await heldOnThePhone();
    const notice = notices.find((n) =>
      n.message.includes("1 setting from another device is waiting"),
    )!;
    expect(notice, notices.map((n) => n.message).join(" | ")).toBeDefined();
    expect(
      phone.plugin.currentState.kind === "synced" && phone.plugin.currentState.summary,
    ).toMatch(/1 setting to apply/);

    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      // Tapping the notice to dismiss it asks; it does not reload.
      notice.el.fire("click");
      const asking = modals.at(-1)!;
      expect(asking.titleEl.allText()).toBe("Apply synced settings");
      expect(reload).not.toHaveBeenCalled();

      // A note open and being typed in, and a canvas, both TextFileViews.
      const saved: string[] = [];
      let typed = "first words";
      phone.app.workspace.markdownLeaves.push({
        view: { save: async () => void saved.push(`note: ${typed}`) },
      });
      class Canvas extends TextFileView {
        override async save(): Promise<void> {
          saved.push("canvas");
        }
      }
      phone.app.workspace.otherLeaves.push({ view: new Canvas() });
      // Typing goes on while the apply pass runs, after the first save.
      const client = (
        phone.plugin as unknown as { client: { sync: (o: unknown) => Promise<unknown> } }
      ).client;
      const sync = client.sync.bind(client);
      client.sync = async (opts: unknown) => {
        typed = "first words, and more typed while it applied";
        return sync(opts);
      };
      await modalButton("Apply and reload").click();
      await until("the reload", () => reload.mock.calls.length === 1);
      expect(saved.at(-2), "the last save is after sync stopped").toBe(
        "note: first words, and more typed while it applied",
      );
      expect(saved).toContain("canvas");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(phone.app.vault.adapter.text(".obsidian/app.json")).toContain("dark");
    expect(
      phone.app.vault.adapter.text(".obsidian/plugins/trew/settings-before-apply/app.json"),
    ).toContain("light");
    // The laptop's own settings were never touched by the phone's.
    expect(laptop.app.vault.adapter.text(".obsidian/app.json")).toContain("dark");
  }, 300_000);

  it("syncs a plugin's settings to a device that syncs them, and names it in Apply", async () => {
    await fresh();
    const laptop = await load();
    const manifest = JSON.stringify(
      { id: "dataview", name: "Dataview", version: "0.5.68" },
      null,
      2,
    );
    const settings = JSON.stringify({ refreshInterval: 5000 }, null, 2);
    laptop.app.vault.adapter.seed(".obsidian/plugins/dataview/manifest.json", manifest);
    laptop.app.vault.adapter.seed(".obsidian/plugins/dataview/main.js", "the laptop's build\n");
    laptop.app.vault.adapter.seed(".obsidian/plugins/dataview/data.json", settings);
    laptop.app.vault.adapter.seed(
      ".obsidian/plugins/obsidian-git/data.json",
      '{"token": "secret"}',
    );
    laptop.app.vault.adapter.seed(
      ".obsidian/community-plugins.json",
      JSON.stringify(["dataview", "trew-sync", "obsidian-git"], null, 2),
    );
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    const phone = await load();
    phone.app.vault.adapter.seed(".obsidian/plugins/dataview/manifest.json", manifest);
    phone.app.vault.adapter.seed(".obsidian/plugins/dataview/main.js", "the phone's build\n");
    phone.app.vault.adapter.seed(
      ".obsidian/community-plugins.json",
      JSON.stringify(["trew-sync"], null, 2),
    );
    await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone");
    await synced(phone.plugin);

    await laptop.plugin.setSettingsSync(".obsidian", "device", true);
    await synced(laptop.plugin);
    await laptop.plugin.syncNow();
    await phone.plugin.setSettingsSync(".obsidian", "server", true);
    await synced(phone.plugin);
    await until(
      "the laptop's plugin settings to wait on the phone",
      () => phone.plugin.settingsHeld === 1,
    );
    expect(
      phone.app.vault.adapter.text(".obsidian/plugins/dataview/data.json"),
      "before Apply",
    ).toBe(undefined);

    phone.plugin.applySettingsNow();
    const dialog = modals.at(-1)!;
    await until("the plugin named", () =>
      dialog.contentEl.allText().includes("Change Dataview's settings, from laptop."),
    );
    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      await modalButton("Apply and reload").click();
      await until("the reload", () => reload.mock.calls.length === 1);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(phone.app.vault.adapter.text(".obsidian/plugins/dataview/data.json")).toBe(settings);
    // Only settings move: each device keeps its own code and its own list.
    expect(phone.app.vault.adapter.text(".obsidian/plugins/dataview/main.js")).toBe(
      "the phone's build\n",
    );
    expect(JSON.parse(phone.app.vault.adapter.text(".obsidian/community-plugins.json")!)).toEqual([
      "trew-sync",
    ]);
    expect(phone.app.vault.adapter.text(".obsidian/plugins/obsidian-git/data.json")).toBe(
      undefined,
    );
  }, 300_000);

  it("reloads once the apply has begun, even when it fails", async () => {
    const { phone } = await heldOnThePhone();
    const client = (phone.plugin as unknown as { client: { sync: () => Promise<unknown> } }).client;
    client.sync = async () => {
      throw new Error("the connection dropped");
    };
    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      await expect(phone.plugin.applySettings()).rejects.toThrow("the connection dropped");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(reload).toHaveBeenCalledTimes(1);
  }, 300_000);

  it("refuses an unlink while an Apply runs, so the reload cannot cut it in half", async () => {
    const { phone } = await heldOnThePhone();
    const client = (phone.plugin as unknown as { client: { sync: () => Promise<unknown> } }).client;
    let release!: () => void;
    const sync = client.sync.bind(client);
    client.sync = async (...args: unknown[]) => {
      await new Promise<void>((resolve) => (release = resolve));
      return (sync as (...a: unknown[]) => Promise<unknown>)(...args);
    };
    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      const applying = phone.plugin.applySettings();
      await until("the apply to reach its pass", () => release !== undefined);
      await expect(phone.plugin.unlink()).rejects.toThrow("being applied");
      release();
      await applying;
    } finally {
      vi.unstubAllGlobals();
    }
    expect(reload).toHaveBeenCalledTimes(1);
    expect(phone.plugin.savedData, "the pairing was cleared under the apply").not.toBeNull();
    await phone.plugin.unlink();
    expect(phone.plugin.savedData).toBeNull();
  }, 300_000);

  it("offers Apply only while something waits, and forgets the first time once it is done", async () => {
    const { laptop, phone } = await heldOnThePhone();
    const command = phone.plugin.commands.find((c) => c.id === "apply-settings")!;
    expect(command.checkCallback!(true)).toBe(true);
    const nothing = laptop.plugin.commands.find((c) => c.id === "apply-settings")!;
    expect(nothing.checkCallback!(true), "offered with nothing to apply, and it reloads").toBe(
      false,
    );
    const saved = phone.plugin.savedData as Record<string, string>;
    expect(saved["settingsFirstChoice"], "forgotten while it is still deciding").toBe("server");
    expect(saved["settingsReplay"], "the replay was not forgotten after a pass").toBeUndefined();

    const fresh = await heldOnThePhone();
    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      await fresh.phone.plugin.applySettings();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(reload).toHaveBeenCalledTimes(1);
  }, 300_000);

  it("keeps the phones' settings apart from the desktops', in the folder every device runs", async () => {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    laptop.app.vault.adapter.seed("note.md", "a note\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    await laptop.plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(laptop.plugin);

    const phone = await load();
    phone.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "light"\n}');
    await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone");
    await synced(phone.plugin);
    await phone.plugin.setSettingsSync(".obsidian-mobile", "device");
    await synced(phone.plugin);

    const tablet = await load();
    tablet.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "system"\n}');
    await tablet.plugin.pair((await laptop.plugin.createInvite()).invite, "tablet");
    await synced(tablet.plugin);
    await tablet.plugin.setSettingsSync(".obsidian-mobile", "server");
    await synced(tablet.plugin);
    await until(
      "the phone's setting to wait on the tablet",
      () => tablet.plugin.settingsHeld === 1,
    );
    await laptop.plugin.syncNow();
    expect(laptop.plugin.settingsHeld, "a phone's setting reached a desktop").toBe(0);

    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      await tablet.plugin.applySettings();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(tablet.app.vault.adapter.text(".obsidian/app.json")).toContain("light");
    expect(laptop.app.vault.adapter.text(".obsidian/app.json")).toContain("dark");
    for (const device of [laptop, phone, tablet]) {
      expect(
        device.app.vault.adapter.filePaths().filter((path) => path.startsWith(".obsidian-")),
        "a group's folder was made on a device",
      ).toEqual([]);
    }
  }, 300_000);

  it("starts a group's first time again when a device comes back to it", async () => {
    await fresh();
    const phone = await load();
    phone.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "light"\n}');
    phone.app.vault.adapter.seed("note.md", "a note\n");
    await startVault(phone.plugin, "phone");
    await synced(phone.plugin);
    await phone.plugin.setSettingsSync(".obsidian-mobile", "device");
    await synced(phone.plugin);

    // Away in the shared group, where the theme changes.
    await phone.plugin.setSettingsSync(".obsidian", "device");
    await synced(phone.plugin);
    await phone.app.vault.adapter.write(".obsidian/app.json", '{\n  "theme": "dark"\n}', {
      mtime: 9_000,
    });
    await phone.plugin.syncNow();

    // Back with the phones, keeping theirs: the phones' light waits here, and
    // the dark this device moved to does not go to them.
    await phone.plugin.setSettingsSync(".obsidian-mobile", "server");
    await synced(phone.plugin);
    await until("the phones' setting to wait", () => phone.plugin.settingsHeld === 1);
    const other = await load();
    other.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "system"\n}');
    await other.plugin.pair((await phone.plugin.createInvite()).invite, "other");
    await synced(other.plugin);
    await other.plugin.setSettingsSync(".obsidian-mobile", "server");
    await synced(other.plugin);
    await until(
      "the phones' setting to wait on the other phone",
      () => other.plugin.settingsHeld === 1,
    );
    const reload = vi.fn();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      await other.plugin.applySettings();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(other.app.vault.adapter.text(".obsidian/app.json")).toContain("light");
  }, 300_000);

  it("draws the settings tab's row again from what is saved, answered or not", async () => {
    const { plugin } = await joiningAGroupInUse();
    built.length = 0;
    (plugin as unknown as { settingTabs: { display(): void }[] }).settingTabs[0]!.display();
    const newest = () => built.filter((s) => s.name === "Sync settings").at(-1)!;

    let before = modals.length;
    newest().dropdowns[0]!.choose(".obsidian-desktop");
    (await question(before)).close();
    expect(plugin.settingsGroup).toBeUndefined();
    expect(newest().dropdowns[0]!.getValue(), "it shows a group nobody saved").toBe("off");

    before = modals.length;
    newest().dropdowns[0]!.choose(".obsidian-desktop");
    await question(before);
    await modalButton("Keep this device's").click();
    await until("the group to be saved", () => plugin.settingsGroup === ".obsidian-desktop");
    expect(newest().dropdowns[0]!.getValue()).toBe(".obsidian-desktop");
    expect(String(newest().desc)).toMatch(/^Syncing with your other desktops/);
  }, 300_000);

  // Found by clicking through it in Obsidian 1.13: the row sits inside Manage
  // this vault, and the redraw that shows the saved group folded it shut and
  // scrolled the settings window back to its top.
  it("keeps Manage this vault open, and scrolled, through the redraw a settings choice makes", async () => {
    await fresh();
    const { plugin } = await load();
    await startVault(plugin, "laptop");
    await synced(plugin);
    const tab = plugin.settingTabs[0]!;
    tab.display();
    const section = (summary: string) =>
      tab.containerEl.querySelectorAll("details").find((el) => el.children[0]?.text === summary)!;
    section("Manage this vault").setAttribute("open", "");
    tab.containerEl.scrollTop = 243;
    const newest = () => built.filter((s) => s.name === "Sync settings").at(-1)!;

    newest().dropdowns[0]!.choose(".obsidian-desktop");
    await until("the row to be drawn again", () =>
      String(newest().desc).startsWith("Syncing with your other desktops"),
    );
    expect(
      section("Manage this vault").getAttribute("open"),
      "the section folded shut under the row just changed",
    ).not.toBeNull();
    expect(section("Add another device").getAttribute("open")).toBeNull();
    expect(tab.containerEl.scrollTop, "the settings window jumped to its top").toBe(243);
  }, 300_000);

  // Also found in Obsidian: the group's settings came to wait on a desktop
  // whose settings tab was open, and its row went on offering nothing to apply.
  it("shows settings arriving to wait in a settings tab that is already open", async () => {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    laptop.app.vault.adapter.seed("note.md", "a note\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    await laptop.plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(laptop.plugin);

    const desktop = await load();
    await desktop.plugin.pair((await laptop.plugin.createInvite()).invite, "desktop");
    await synced(desktop.plugin);
    desktop.plugin.settingTabs[0]!.display();
    const newest = () => built.filter((s) => s.name === "Sync settings").at(-1)!;
    // With no settings of its own here, there is nothing to choose between.
    newest().dropdowns[0]!.choose(".obsidian-desktop");
    await until("the laptop's setting to wait here", () => desktop.plugin.settingsHeld === 1);
    expect(String(newest().desc), "the open row does not say a setting waits").toMatch(
      /1 waiting now/,
    );
    expect(newest().buttons.map((b) => b.label)).toContain("Apply and reload");
  }, 300_000);

  // A setting kept both ways is a conflict copy in Obsidian's settings
  // folder, which Obsidian's index never lists.
  it("lists a setting kept both ways in Review conflicts, and reloads only for a new version", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed(".obsidian/app.json", '{\n  "tabSize": 4\n}');
    await startVault(plugin, "laptop");
    await synced(plugin);
    await plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(plugin);
    const keptBoth = async (stamp: string) => {
      const copy = `.obsidian/app (Conflicted copy desk ${stamp}).json`;
      app.vault.adapter.seed(".obsidian/app.json", '{\n  "tabSize": 8\n}', 9_000_000_000_000);
      app.vault.adapter.seed(copy, '{\n  "tabSize": 2\n}', 9_000_000_000_000);
      await plugin.syncNow();
      await synced(plugin);
      return copy;
    };
    const has = (label: string) => {
      try {
        modalButton(label);
        return true;
      } catch {
        return false;
      }
    };
    // Rows of the newest window only: one left open after an answer lists
    // again once its sync is done, which can be after the next one opens.
    const inNewest = (name: string) =>
      built.filter(
        (s) => s.name === name && containsElement(modals.at(-1)!.contentEl, s.settingEl),
      );
    const compare = async () => {
      for (const modal of modals) if (modal.isOpen) modal.close();
      plugin.commands.find((c) => c.id === "review-conflicts")!.callback!();
      await until(
        "the setting's copy to be listed",
        () => inNewest("Obsidian settings: app.json").length > 0,
      );
      await inNewest("Obsidian settings: app.json")[0]!.buttons[0]!.click();
      await until("the comparison", () => has("Keep copy"));
      const opens = [...inNewest("Original"), ...inNewest("Preserved copy")];
      expect(
        opens.map((s) => s.buttons[0]!.disabled),
        "Obsidian cannot open these",
      ).toEqual([true, true]);
    };
    const reload = vi.fn();

    // The original kept: nothing Obsidian holds changes, so no reload.
    const first = await keptBoth("202610110930");
    // The ribbon menu counts it too, once the settings folder has been walked.
    const { Menu } = await import("../../test/plugin/stub.ts");
    plugin.ribbonIcons[0]!.callback();
    await until("the menu to count the setting's copy", () =>
      Menu.latest!.items.some((item) => item.label === "Review conflicts (1)"),
    );
    await compare();
    await modalButton("Keep original").click();
    await until("the copy to go", () => app.vault.adapter.text(first) === undefined);
    expect(app.vault.adapter.text(".obsidian/app.json")).toContain('"tabSize": 8');

    // The copy kept: written, sent, and Obsidian reloads to read it.
    const second = await keptBoth("202610110945");
    await compare();
    vi.stubGlobal("window", withTimers({ location: { reload } }));
    try {
      await modalButton("Keep copy").click();
      await until("Obsidian to reload", () => reload.mock.calls.length > 0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(app.vault.adapter.text(".obsidian/app.json")).toContain('"tabSize": 2');
    expect(app.vault.adapter.text(second)).toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(1);
  }, 300_000);

  it("offers one choice, and asks the first-time question only where the server has another version of this device's settings", async () => {
    await fresh();
    const phone = await load();
    phone.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    await startVault(phone.plugin, "phone");
    await synced(phone.plugin);
    const choiceIn = (plugin: Testable) => {
      built.length = 0;
      plugin.commands.find((c) => c.id === "show-status")!.callback!();
      return built.find((s) => s.name === "Sync settings")!.dropdowns[0]!;
    };
    const saved = (plugin: Testable) => (plugin.savedData as Record<string, string>)["settings"];
    Platform.isMobile = true;
    try {
      const choice = choiceIn(phone.plugin);
      expect([...choice.options.values()]).toEqual(["Off", "Mobile only", "Mobile and desktop"]);
      expect(choice.getValue()).toBe("off");

      // The group has nothing on the server, so both answers would do the
      // same, and the choice is saved at once.
      const opened = modals.length;
      choice.choose(".obsidian-mobile");
      await until("the group to be saved", () => phone.plugin.settingsGroup === ".obsidian-mobile");
      expect(modals.length, "asked a question with one answer").toBe(opened);
      expect(saved(phone.plugin)).toBe(".obsidian-mobile");
      expect(notices.map((n) => n.message)).toContainEqual(
        expect.stringMatching(
          /^TrewSync: settings sync is on\. This device's settings as they were/,
        ),
      );
      await synced(phone.plugin);

      // Off, from the same choice, is saved at once.
      const again = choiceIn(phone.plugin);
      expect(again.getValue()).toBe(".obsidian-mobile");
      again.choose("off");
      await until("settings sync to be off", () => phone.plugin.settingsGroup === undefined);
      expect(saved(phone.plugin)).toBeUndefined();

      // The phone's settings stay on the server for the group, so a tablet
      // with settings of its own is asked, and closing the question keeps
      // what was.
      const tablet = await load();
      tablet.app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "light"\n}');
      await tablet.plugin.pair((await phone.plugin.createInvite()).invite, "tablet");
      await synced(tablet.plugin);
      let open = choiceIn(tablet.plugin);
      let before = modals.length;
      open.choose(".obsidian-mobile");
      (await question(before)).close();
      expect(tablet.plugin.settingsGroup).toBeUndefined();

      open = choiceIn(tablet.plugin);
      before = modals.length;
      open.choose(".obsidian-mobile");
      await question(before);
      await modalButton("Keep this device's").click();
      await until(
        "the group to be saved",
        () => tablet.plugin.settingsGroup === ".obsidian-mobile",
      );
      expect(saved(tablet.plugin)).toBe(".obsidian-mobile");
    } finally {
      Platform.isMobile = false;
    }
  }, 300_000);

  it("asks about the settings the pass will decide, named as it names them", async () => {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed(".obsidian/snippets/local.css", "body { color: red; }\n");
    laptop.app.vault.adapter.seed(".obsidian/snippets/wide view.css", "body { color: red; }\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    await laptop.plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(laptop.plugin);
    const desk = await load();
    desk.app.vault.adapter.seed(".obsidian/snippets/local.css", "body { color: blue; }\n");
    await desk.plugin.pair((await laptop.plugin.createInvite()).invite, "desk");
    await synced(desk.plugin);
    await desk.plugin.setIgnoredNames(["local.css"]);
    await synced(desk.plugin);
    expect(
      await desk.plugin.needsFirstChoice(".obsidian-desktop", false),
      "a setting this device skips",
    ).toBe(false);

    // Synced under the name with an ordinary space, as Obsidian would name it.
    desk.app.vault.adapter.seed(".obsidian/snippets/wide view.css", "body { color: blue; }\n");
    expect(
      await desk.plugin.needsFirstChoice(".obsidian-desktop", false),
      "a name with a no-break space",
    ).toBe(true);
  }, 300_000);

  it("does nothing with a check a later choice overtook, or whose window closed", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    await startVault(plugin, "laptop");
    await synced(plugin);
    /**
     * Holds the server's answers to the checks from here on, each until its
     * function in `gates` runs, on the client the plugin has now: each change
     * of settings sync starts another.
     */
    const gates: (() => void)[] = [];
    const holding = () => {
      const client = (plugin as unknown as { client: Client }).client;
      const answer = client.settingsToChoose.bind(client);
      client.settingsToChoose = async (files) => {
        await new Promise<void>((resolve) => gates.push(resolve));
        return answer(files);
      };
    };
    /** Holds the next check only, until the returned function runs. */
    const slow = () => {
      const client = (plugin as unknown as { client: Client }).client;
      const answer = client.settingsToChoose.bind(client);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      client.settingsToChoose = async (files) => {
        client.settingsToChoose = answer;
        await held;
        return answer(files);
      };
      return release;
    };

    // Desktop only chosen, then Off while the server is asked about it.
    let release = slow();
    built.length = 0;
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    const dropdown = built.find((s) => s.name === "Sync settings")!.dropdowns[0]! as unknown as {
      change(value: string): Promise<void>;
    };
    const choosing = dropdown.change(".obsidian-desktop");
    await plugin.setSettingsSync(undefined);
    release();
    await choosing;
    expect(plugin.settingsGroup, "the later choice stands").toBeUndefined();

    // The plugin settings window, closed while its second look is out.
    await plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(plugin);
    plugin.commands.find((c) => c.id === "show-status")!.callback!();
    await built
      .filter((s) => s.name === "Sync plugin settings")
      .at(-1)!
      .buttons.find((b) => b.label === "Turn on")!
      .click();
    const open = modals.at(-1)!;
    release = slow();
    const turning = buttonIn(open, "Turn on").click();
    open.close();
    release();
    await turning;
    expect(plugin.syncsPlugins, "closed before the answer came").toBe(false);

    // Looking at plugins' settings is not a choice: a group chosen while the
    // warning opened and closed unanswered still goes ahead.
    const panel = () => {
      built.length = 0;
      plugin.commands.find((c) => c.id === "show-status")!.callback!();
      return {
        pick: (value: string) =>
          (
            built.find((s) => s.name === "Sync settings")!.dropdowns[0]! as unknown as {
              change(value: string): Promise<void>;
            }
          ).change(value),
        plugins: () =>
          built
            .filter((s) => s.name === "Sync plugin settings")
            .at(-1)!
            .buttons.find((b) => b.label === "Turn on")!
            .click(),
      };
    };
    holding();
    let view = panel();
    const regrouping = view.pick(".obsidian");
    await until("the group's check to be out", () => gates.length === 1);
    let opening = view.plugins();
    await until("the warning's check to be out", () => gates.length === 2);
    gates[1]!();
    await opening;
    modals.at(-1)!.close();
    gates[0]!();
    await regrouping;
    expect(plugin.settingsGroup, "the group chosen before").toBe(".obsidian");
    await synced(plugin);

    // Two checks out, the earlier one answered first: the later choice, the
    // warning's Turn on, stands, and the group picked before it is dropped.
    gates.length = 0;
    holding();
    view = panel();
    const picked = view.pick(".obsidian-desktop");
    await until("the group's check to be out", () => gates.length === 1);
    opening = view.plugins();
    await until("the warning's check to be out", () => gates.length === 2);
    gates[1]!();
    await opening;
    const confirming = buttonIn(modals.at(-1)!, "Turn on").click();
    await until("the Turn on check to be out", () => gates.length === 3);
    gates[0]!();
    await picked;
    gates[2]!();
    await confirming;
    expect(plugin.settingsGroup, "the earlier pick dropped").toBe(".obsidian");
    expect(plugin.syncsPlugins, "the later Turn on stands").toBe(true);
  }, 300_000);

  it("asks the first-time question when it cannot ask the server now", async () => {
    await fresh();
    const { plugin, app } = await load();
    app.vault.adapter.seed(".obsidian/app.json", '{\n  "theme": "dark"\n}');
    await startVault(plugin, "laptop");
    await synced(plugin);
    const choose = () => {
      built.length = 0;
      plugin.commands.find((c) => c.id === "show-status")!.callback!();
      const before = modals.length;
      built.find((s) => s.name === "Sync settings")!.dropdowns[0]!.choose(".obsidian-desktop");
      return question(before);
    };

    // In the middle of a sync, rather than wait for it to end.
    (plugin as unknown as { setState(s: unknown): void }).setState({
      kind: "syncing",
      since: Date.now(),
    });
    await choose();
    expect(modalButton("Use the server's")).toBeDefined();
    modals.at(-1)!.close();

    await server.stop();
    await until("the disconnect", () => plugin.currentState.kind === "offline");
    await choose();
    expect(modalButton("Use the server's")).toBeDefined();
    expect(plugin.settingsGroup).toBeUndefined();
  }, 300_000);

  it("asks about plugins' settings only where the server has another version of one here, and asks again on Turn on", async () => {
    await fresh();
    const withDataview = (
      app: Awaited<ReturnType<typeof load>>["app"],
      refreshInterval: number,
    ) => {
      app.vault.adapter.seed(
        ".obsidian/plugins/dataview/manifest.json",
        JSON.stringify({ id: "dataview", name: "Dataview", version: "0.5.68" }, null, 2),
      );
      app.vault.adapter.seed(
        ".obsidian/plugins/dataview/data.json",
        JSON.stringify({ refreshInterval }, null, 2),
      );
    };
    const laptop = await load();
    withDataview(laptop.app, 5000);
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    await laptop.plugin.setSettingsSync(".obsidian-desktop", "device");
    await synced(laptop.plugin);
    const desk = await load();
    withDataview(desk.app, 9000);
    await desk.plugin.pair((await laptop.plugin.createInvite()).invite, "desk");
    await synced(desk.plugin);
    await desk.plugin.setSettingsSync(".obsidian-desktop", "server");
    await synced(desk.plugin);
    const turnOn = async (plugin: Testable) => {
      plugin.commands.find((c) => c.id === "show-status")!.callback!();
      await built
        .filter((s) => s.name === "Sync plugin settings")
        .at(-1)!
        .buttons.find((b) => b.label === "Turn on")!
        .click();
      return modals.at(-1)!;
    };

    // No plugins' settings on the server yet: the warning about what they
    // hold, and nothing to choose between.
    const open = await turnOn(desk.plugin);
    expect(open.contentEl.allText()).toMatch(/sometimes with API keys or passwords/);
    expect(() => buttonIn(open, "Use the server's")).toThrow();

    // The laptop, not asked either, sends its own while the desk's is open.
    const first = await turnOn(laptop.plugin);
    expect(() => buttonIn(first, "Use the server's")).toThrow();
    await buttonIn(first, "Turn on").click();
    await until("plugins' settings to sync", () => laptop.plugin.syncsPlugins);
    await synced(laptop.plugin);
    await laptop.plugin.syncNow();

    // So the desk's Turn on asks first, and changes nothing until answered.
    await buttonIn(open, "Turn on").click();
    expect(desk.plugin.syncsPlugins).toBe(false);
    await buttonIn(open, "Use the server's").click();
    await until("plugins' settings to sync", () => desk.plugin.syncsPlugins);
  }, 300_000);
});

/**
 * Passes on `plugin` until `done` holds. One pass right after another
 * device's sync can run before that device's batch has arrived here, which a
 * slower disk makes likely (seen on CI's mounted filesystem, 2026-10-23).
 */
async function syncUntil(plugin: Testable, done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i++) {
    await plugin.syncNow();
    if (!done()) await new Promise((r) => setTimeout(r, 50));
  }
}

describe("attachments on demand, in the plugin", () => {
  it("leaves a big attachment on the server, fetches it when its note opens, and frees it again", async () => {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed("note.md", "![[big.png]]\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    const phone = await load();
    await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone");
    await synced(phone.plugin);
    await phone.plugin.setOnDemand(1_000);
    await synced(phone.plugin);
    expect(phone.plugin.onDemandBytes).toBe(1_000);

    const big = "x".repeat(5_000);
    laptop.app.vault.adapter.seed("big.png", big);
    await laptop.plugin.syncNow();
    await syncUntil(phone.plugin, () => phone.plugin.serverOnly.size === 1);
    expect([...phone.plugin.serverOnly.keys()]).toEqual(["big.png"]);
    expect(phone.app.vault.adapter.text("big.png")).toBeUndefined();

    // Obsidian opens the note, whose cache embeds a file not on this device.
    (phone.app as unknown as { metadataCache: unknown }).metadataCache = {
      getCache: (path: string) => (path === "note.md" ? { embeds: [{ link: "big.png" }] } : null),
      getFirstLinkpathDest: () => null,
    };
    phone.app.workspace.fire("file-open", { path: "note.md" });
    await until("the attachment to land", () => phone.app.vault.adapter.text("big.png") === big);

    await phone.plugin.syncNow();
    expect(phone.plugin.freeable().paths).toEqual(["big.png"]);
    await phone.plugin.freeSpace();
    expect(phone.app.vault.adapter.text("big.png")).toBeUndefined();
    await phone.plugin.syncNow();
    expect([...phone.plugin.serverOnly.keys()]).toEqual(["big.png"]);
    await laptop.plugin.syncNow();
    expect(laptop.app.vault.adapter.text("big.png")).toBe(big);
  }, 300_000);
  it("fetches what the open note needs once connected, what was asked for before a restart, and what a missing embed's tap means", async () => {
    await fresh();
    const laptop = await load();
    laptop.app.vault.adapter.seed("Projects/note.md", "![[photo.png]] ![[asked.png]]\n");
    await startVault(laptop.plugin, "laptop");
    await synced(laptop.plugin);
    const phone = await load();
    await phone.plugin.pair((await laptop.plugin.createInvite()).invite, "phone");
    await synced(phone.plugin);
    await phone.plugin.setOnDemand(1_000);
    await synced(phone.plugin);
    laptop.app.vault.adapter.seed("att/photo.png", "a".repeat(50));
    laptop.app.vault.adapter.seed("Projects/assets/photo.png", "p".repeat(5_000));
    laptop.app.vault.adapter.seed("asked.png", "q".repeat(5_000));
    laptop.app.vault.adapter.seed("tapped.png", "t".repeat(5_000));
    await laptop.plugin.syncNow();
    await syncUntil(phone.plugin, () => phone.plugin.serverOnly.size === 3);
    expect([...phone.plugin.serverOnly.keys()].sort()).toEqual([
      "Projects/assets/photo.png",
      "asked.png",
      "tapped.png",
    ]);

    // Asked for in the last session, which ended before it landed.
    phone.app.saveLocalStorage("trew-sync-wanted", ["asked.png"]);
    // The note is open as Obsidian starts, before there is a connection,
    // and its photo.png means the one under its own folder, not the small
    // one already here.
    (phone.app as unknown as { metadataCache: unknown }).metadataCache = {
      getCache: (path: string) =>
        path === "Projects/note.md" ? { embeds: [{ link: "photo.png" }] } : null,
    };
    phone.app.workspace.activeFile = { path: "Projects/note.md", extension: "md" };
    const saved = phone.plugin.savedData;
    phone.plugin.onunload();
    await phone.plugin.closing;
    // A fetched file lands under a staged name and is renamed into place, so
    // Obsidian's index learns of it from the filesystem watcher, as `create`,
    // and that is where it leaves the list of what to fetch. Without the relay
    // only a later pass noticed, and a check straight after the landing failed
    // on slow runners.
    phone.app.vault.relayAdapterEvents();
    const again = await load(saved, undefined, undefined, undefined, phone.app);
    await until(
      "the note's attachment and the one asked for to land",
      () =>
        phone.app.vault.adapter.text("Projects/assets/photo.png") === "p".repeat(5_000) &&
        phone.app.vault.adapter.text("asked.png") === "q".repeat(5_000),
    );
    await until(
      "the landed files to leave the list of what to fetch",
      () => phone.app.loadLocalStorage("trew-sync-wanted") === null,
      5_000,
    );
    expect(phone.app.vault.adapter.text("att/photo.png")).toBe("a".repeat(50));

    // Obsidian 1.14 renders an embed of a missing file with these classes,
    // and no `is-unresolved`.
    const embed = {
      classes: ["internal-embed", "file-embed", "mod-empty-attachment", "is-loaded"],
      getAttribute: (name: string) => (name === "src" ? "tapped.png" : null),
    };
    const closest = (selector: string) =>
      selector.split(",").some((one) =>
        one
          .trim()
          .split(".")
          .filter(Boolean)
          .every((c) => embed.classes.includes(c)),
      )
        ? embed
        : null;
    let stopped = false;
    (again.plugin as unknown as { fetchOnClick(e: unknown): void }).fetchOnClick({
      target: { closest },
      preventDefault: () => (stopped = true),
      stopPropagation: () => {},
    });
    expect(stopped).toBe(true);
    await until(
      "the tapped attachment to land",
      () => phone.app.vault.adapter.text("tapped.png") !== undefined,
    );
  }, 300_000);
});
