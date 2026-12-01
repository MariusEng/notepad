import { useEffect, useRef } from "react";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldKeymap, indentOnInput, indentUnit } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { findAndReplace, findStep, openFind, useSelectionForFind } from "./FindPanel";
import { selectColumn } from "./languages/columns";
import { LANGUAGES } from "./languages";
import { cmHighlight, cmTheme } from "./cmTheme";
import { registerEditor } from "./handle";
import { setValidation } from "./validation";
import { columnSelection } from "./blockSelect";
import { macroRecorder } from "./macro";
import { useTabs, type Tab } from "../tabs/store";
import { useSettings } from "../settings";

function selectColumnNotify(view: EditorView): boolean {
  const r = selectColumn(view);
  if (r === "too-many") useTabs.getState().notify("That column has too many lines to select at once (over 200,000). Select fewer lines first.", "error");
  return r !== false;
}

/** Uncontrolled: it reads the tab once on mount. The parent remounts it (via `key`)
 *  when the tab, its language or its version changes. */
export function CodeEditor({ tab }: { tab: Tab }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const { edit, update, setStatus } = useTabs.getState();
    const lang = LANGUAGES[tab.language];
    const language = new Compartment();
    const lint = new Compartment();
    const wrapping = new Compartment();
    const wrapFor = (on: boolean | null) => ((on ?? lang.wrap) ? EditorView.lineWrapping : []);
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    // Copying a big document into the store on every keystroke would be slow; do it when typing pauses
    // (and whenever something needs the text: see flushEdits).
    const large = tab.content.length > 2_000_000;
    let editTimer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    // eslint-disable-next-line prefer-const
    let view!: EditorView;
    const flush = () => {
      clearTimeout(editTimer);
      if (!pending) return;
      pending = false;
      edit(tab.id, view.state.doc.toString());
    };

    const reportStatus = (state: EditorState) => {
      // Only the focused pane drives the status bar.
      if (useTabs.getState().activeId !== tab.id) return;
      const sel = state.selection.main;
      const line = state.doc.lineAt(sel.head);
      setStatus({ line: line.number, col: sel.head - line.from + 1, selected: Math.abs(sel.to - sel.from) });
    };

    const state = EditorState.create({
      doc: tab.content,
      selection: EditorSelection.cursor(Math.min(tab.cursor, tab.content.length)),
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        columnSelection(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        findAndReplace(),
        macroRecorder(),
        indentUnit.of(tab.language === "yaml" || tab.language === "json" ? "  " : "    "),
        // Ctrl+Space selects the column in CSV and log files (Excel's shortcut, on macOS too).
        keymap.of([{ key: "Ctrl-Space", run: (v) => selectColumnNotify(v) }]),
        keymap.of([...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
        wrapping.of(wrapFor(useSettings.getState().wordWrap)),
        cmTheme,
        cmHighlight,
        language.of([]),
        lint.of([]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            if (!large) edit(tab.id, u.state.doc.toString());
            else {
              if (!useTabs.getState().tabs.find((t) => t.id === tab.id)?.dirty) update(tab.id, { dirty: true });
              pending = true;
              clearTimeout(editTimer);
              editTimer = setTimeout(flush, 600);
            }
          }
          if (u.docChanged || u.selectionSet) {
            reportStatus(u.state);
            update(tab.id, { cursor: u.state.selection.main.head });
          }
        }),
        EditorView.domEventHandlers({
          // Alt/Option + double-click on a CSV or log field selects its whole column.
          dblclick(e, view) {
            if (!e.altKey) return false;
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos === null) return false;
            e.preventDefault();
            return selectColumn(view, pos) === true;
          },
          focus(_e, view) {
            reportStatus(view.state);
          },
          scroll(_e, view) {
            clearTimeout(scrollTimer);
            scrollTimer = setTimeout(() => update(tab.id, { scroll: view.scrollDOM.scrollTop }), 250);
          },
        }),
      ],
    });

    view = new EditorView({ state, parent: host.current! });
    reportStatus(view.state);
    // View → Word Wrap applies to open editors at once (no remount, so cursor and history stay).
    const unwatchWrap = useSettings.subscribe((s, prev) => {
      if (s.wordWrap !== prev.wordWrap) view.dispatch({ effects: wrapping.reconfigure(wrapFor(s.wordWrap)) });
    });

    // Restore scroll after layout, and load the language grammar lazily.
    requestAnimationFrame(() => {
      view.scrollDOM.scrollTop = tab.scroll;
      if (useTabs.getState().activeId === tab.id) view.focus();
    });
    let cancelled = false;
    lang.load(tab.content).then((ext) => {
      if (!cancelled) view.dispatch({ effects: language.reconfigure(ext) });
    });
    // JSON and XML: syntax check while typing (underlined, a marker in the gutter, the status bar).
    if (lang.validate) {
      Promise.all([lang.validate(), import("@codemirror/lint")]).then(([check, { linter, lintGutter }]) => {
        if (cancelled) return;
        const MAX = 30_000_000;
        const source = linter(
          (v) => {
            const text = v.state.doc.toString();
            if (text.length > MAX) {
              setValidation(tab.id, { errors: 0, warnings: 0, first: null, skipped: true });
              return [];
            }
            const problems = check(text);
            const first = problems.find((p) => p.severity === "error") ?? problems[0] ?? null;
            const pos = first ? v.state.doc.lineAt(Math.min(first.from, v.state.doc.length)) : null;
            setValidation(tab.id, {
              errors: problems.filter((p) => p.severity === "error").length,
              warnings: problems.filter((p) => p.severity === "warning").length,
              first: first && pos ? { ...first, line: pos.number, col: first.from - pos.from + 1 } : null,
            });
            const len = v.state.doc.length;
            return problems.map((p) => ({
              from: Math.min(p.from, len),
              to: Math.min(Math.max(p.to, p.from), len),
              severity: p.severity,
              message: p.message,
            }));
          },
          { delay: tab.content.length > 5_000_000 ? 1500 : 400 },
        );
        view.dispatch({ effects: lint.reconfigure([source, lintGutter()]) });
      });
    }

    const unregister = registerEditor(tab.id, {
      flush,
      focus: () => view.focus(),
      find: (replace) => openFind(view, !!replace),
      findNext: (dir) => findStep(view, dir),
      useSelectionForFind: () => useSelectionForFind(view),
      selectColumn: () => selectColumnNotify(view),
      view: () => view,
      select: (from, to) => {
        const len = view.state.doc.length;
        view.dispatch({
          selection: EditorSelection.range(Math.min(from, len), Math.min(to, len)),
          scrollIntoView: true,
        });
        view.focus();
      },
      replaceAll: (text) => {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          selection: EditorSelection.cursor(Math.min(view.state.selection.main.head, text.length)),
        });
        return true;
      },
    });

    return () => {
      cancelled = true;
      unwatchWrap();
      clearTimeout(scrollTimer);
      flush();
      unregister();
      view.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div className="code-editor" ref={host} />;
}
