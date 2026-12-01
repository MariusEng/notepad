import { createRoot } from "react-dom/client";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import "./theme/tokens.css";
import "./styles.css";
import { App } from "./App";
import { initTheme } from "./theme/theme";
import { loadSettings, useSettings } from "./settings";
import { installKeymap } from "./keymap";
import {
  closeTab,
  formatActive,
  newDatabase,
  newTab,
  openFiles,
  openHelp,
  openShortcuts,
  saveTab,
  showEncodingMenu,
  toggleSource,
} from "./actions";
import { openAbout } from "./About";
import { checkForUpdates, startAutoUpdates } from "./updates";
import { openMacroDialog, playLast, toggleRecording } from "./editors/macro";
import { macroRecord } from "./editors/macroBus";
import { openSaveAsPicker, openTypePicker } from "./TypePicker";
import {
  openDialog,
  openRepoFolder,
  followActiveTab,
  restoreRepos,
  showBranchMenu,
  syncNow,
  syncOnFocus,
  toggleAutoCommit,
  toggleSidebar,
} from "./git/actions";
import { openFolder, restoreFolders } from "./sidebar/actions";
import { activeEditor } from "./editors/handle";
import { startUnloading } from "./tabs/unload";
import { backend, type OpenRequest } from "./lib/backend";
import { useTabs } from "./tabs/store";
import { LANGUAGES } from "./editors/languages";
import {
  checkExternalChanges,
  loadRestoredBigFiles,
  restoreSession,
  saveSessionNow,
  startSessionAutosave,
} from "./session/session";

initTheme(); // from the localStorage cache, before first render

/** Hot exit: no "save changes?" prompts, everything is restored on next launch. */
async function quit() {
  await saveSessionNow();
  await backend.quit();
}

const MENU: Record<string, () => unknown> = {
  new: () => newTab(),
  new_of_type: openTypePicker,
  open: () => openFiles(),
  save: () => saveTab(),
  save_as: () => openSaveAsPicker(),
  close_tab: () => closeTab(),
  quit,
  find: () => activeEditor()?.find(),
  find_replace: () => activeEditor()?.find(true),
  find_next: () => activeEditor()?.findNext?.(1),
  find_prev: () => activeEditor()?.findNext?.(-1),
  find_selection: () => activeEditor()?.useSelectionForFind?.(),
  select_column: () => {
    const ed = activeEditor();
    if (!ed?.selectColumn?.()) useTabs.getState().notify("Select Column works in CSV and log files (with columns).");
    else macroRecord({ t: "selectColumn" });
  },
  format: formatActive,
  macro_record: toggleRecording,
  macro_play: playLast,
  macro_macros: openMacroDialog,
  new_database: newDatabase,
  open_folder: openFolder,
  open_repo: openRepoFolder,
  new_repo: () => openDialog({ kind: "newRepo" }),
  clone_repo: () => openDialog({ kind: "clone" }),
  git_accounts: () => openDialog({ kind: "accounts" }),
  sync_repo: () => syncNow(),
  switch_branch: () => showBranchMenu(),
  new_branch: () => openDialog({ kind: "newBranch" }),
  help: openHelp,
  shortcuts: openShortcuts,
  encoding: () => showEncodingMenu(),
  about: openAbout,
  check_updates: () => checkForUpdates(true),
  install_cli: installCli,
  toggle_sidebar: toggleSidebar,
  toggle_autocommit: toggleAutoCommit,
  close_split: () => useTabs.getState().closeSplit(),
  toggle_source: () => toggleSource(),
  next_tab: () => useTabs.getState().cycle(1),
  prev_tab: () => useTabs.getState().cycle(-1),
  theme_system: () => useSettings.getState().setTheme("system"),
  theme_light: () => useSettings.getState().setTheme("light"),
  theme_dark: () => useSettings.getState().setTheme("dark"),
  toggle_format_bar: () => useSettings.getState().toggleFormatBar(),
  toggle_word_wrap: toggleWordWrap,
};

/** View → Word Wrap: flips what the active tab shows now (its type's default until the first toggle) and applies
 *  that to every text editor. Formatted Markdown and HTML preview always wrap. */
function toggleWordWrap() {
  const { tabs, activeId, notify } = useTabs.getState();
  const tab = tabs.find((t) => t.id === activeId);
  const current = useSettings.getState().wordWrap ?? (tab ? LANGUAGES[tab.language]?.wrap : true) ?? true;
  useSettings.getState().setWordWrap(!current);
  notify(current ? "Word wrap off: long lines scroll sideways." : "Word wrap on: long lines wrap at the window edge.");
}

/** Commands whose shortcut may arrive twice on Windows: as a menu accelerator and through the page's key handler
 *  (see keymap.ts). A repeat within 400 ms counts once. Other commands (e.g. Find Next held down) aren't limited. */
const BOTH_PATHS = new Set(["new", "new_of_type", "toggle_word_wrap"]);
const lastRun = new Map<string, number>();
function runMenu(id: string) {
  if (BOTH_PATHS.has(id)) {
    const now = Date.now();
    if (now - (lastRun.get(id) ?? 0) < 400) return;
    lastRun.set(id, now);
  }
  MENU[id]?.();
}

/** Notepad → Install Command Line Tool… (macOS). */
async function installCli() {
  const { notify } = useTabs.getState();
  try {
    const path = await backend.installCli();
    notify(`Installed ${path}. In a terminal: notepad file.txt`);
  } catch (e) {
    if (String(e) !== "Cancelled.") notify(`Could not install the notepad command: ${e}`, "error");
  }
}

/** A preview shows an existing file only; other requests may name a file that saving creates. */
async function openRequested(files: OpenRequest[]) {
  for (const { path, preview } of files) await openFiles([path], preview ? { preview: true } : { create: true });
}

async function start() {
  await loadSettings();

  installKeymap(runMenu);
  listen<string>("menu", (e) => runMenu(e.payload));

  // Files opened from Finder/Explorer, the command line, or dropped onto the window.
  // (`create`: `notepad new.md` from a terminal opens a file that doesn't exist yet.)
  listen("open-files", async () => openRequested(await backend.takePendingOpen()));
  getCurrentWebview().onDragDropEvent((e) => {
    if (e.payload.type === "drop") openFiles(e.payload.paths);
  });

  await restoreSession();
  startSessionAutosave();
  startUnloading();
  followActiveTab();
  void restoreRepos();
  void restoreFolders();

  const win = getCurrentWindow();
  // Closing the window quits the app; save the session first (the handler is awaited).
  win.onCloseRequested(async () => {
    await saveSessionNow();
  });
  // Pick up edits made by other programs when you come back to the app.
  win.onFocusChanged(({ payload: focused }) => {
    if (focused) {
      checkExternalChanges();
      syncOnFocus();
    }
  });

  const pending = await backend.takePendingOpen();
  await openRequested(pending);
  if (useTabs.getState().tabs.length === 0) newTab();

  createRoot(document.getElementById("root")!).render(<App />);
  loadRestoredBigFiles();
  startAutoUpdates();
}

// The window starts hidden (tauri.conf.json) so it never shows unthemed content.
// Show it directly once started (not via requestAnimationFrame: WebKit doesn't run
// animation frames for hidden windows), and also if startup fails part-way.
start()
  .catch((e) => console.error("startup failed", e))
  .finally(() => {
    getCurrentWindow().show().catch(() => {});
    getCurrentWindow().setFocus().catch(() => {});
  });
