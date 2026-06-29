/**
 * Zellij Terminal Adapter
 *
 * Implements the TerminalAdapter interface for Zellij terminal multiplexer.
 *
 * Two Zellij-specific quirks are handled here:
 *
 * 1. **Stale server environment.**  A `zellij run` pane inherits the
 *    environment of the long-running zellij *server* process, not the
 *    environment of the client that invokes the command.  If the server was
 *    started days or weeks ago it may be missing API keys, PATH entries, and
 *    other variables that the lead agent's shell has.  Passing only `PI_`
 *    variables via `env` (as the other adapters do) is therefore not enough;
 *    we write the *full* caller environment to a temp file and source it in
 *    the new pane so teammates start with the same environment as the lead.
 *
 * 2. **Pane opens in the focused tab.**  `zellij run` has no `--tab` or
 *    `--pane` targeting option — it always opens the new pane in the
 *    session's *focused* tab (the tab the user is currently looking at),
 *    which is not necessarily the tab where the lead agent lives.  We parse
 *    `zellij action dump-layout` (KDL) to find the lead's tab (matched by
 *    cwd) and the currently focused tab, switch to the lead's tab before
 *    spawning, then switch back to the user's original tab.
 */

import { TerminalAdapter, SpawnOptions, execCommand } from "../utils/terminal-adapter";
import { parse as parseKdl } from "@bgotink/kdl";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Quote bare boolean keywords in zellij's non-standard KDL output.
 *
 * Zellij's `dump-layout` emits `true`/`false` as bare values (e.g.
 * `hide_floating_panes=true`, `start_suspended true`), which is invalid in
 * the KDL specification — bare booleans must be written as `#true`/`#false`.
 * Both available KDL parsers reject bare booleans, so we quote them before
 * parsing.
 */
function fixKdlBooleans(input: string): string {
  return input
    .replace(/=true\b/g, '="true"')
    .replace(/=false\b/g, '="false"')
    .replace(/(\s)true\b/g, '$1"true"')
    .replace(/(\s)false\b/g, '$1"false"');
}

export class ZellijAdapter implements TerminalAdapter {
  readonly name = "zellij";

  detect(): boolean {
    // Zellij is available if ZELLIJ env is set and not in tmux
    return !!process.env.ZELLIJ && !process.env.TMUX;
  }

  /**
   * Parse `zellij action dump-layout` to find which tab contains the lead
   * agent's pane and which tab is currently focused.
   *
   * We identify the lead's tab by matching a pane whose cwd equals leadCwd.
   * Non-floating panes are preferred over floating ones (the lead is usually
   * in a regular pane).
   *
   * @param leadCwd - The working directory of the lead agent's pane.
   * @returns `{ leadTab, focusedTab }` — tab names, or null if not found.
   */
  private findTabs(leadCwd: string): { leadTab: string | null; focusedTab: string | null } {
    try {
      const dump = execCommand("zellij", ["action", "dump-layout"]);
      if (dump.status !== 0) return { leadTab: null, focusedTab: null };

      const doc = parseKdl(fixKdlBooleans(dump.stdout));
      const layoutNode = doc.nodes.find((n) => n.name.name === "layout");
      if (!layoutNode?.children) return { leadTab: null, focusedTab: null };

      // Layout-level cwd is a child node: `cwd "/path"`
      const cwdNode = layoutNode.children.nodes.find((n) => n.name.name === "cwd");
      const layoutCwd = (cwdNode?.getArguments()?.[0] as string) ?? "";

      // Normalise the lead cwd for comparison (resolve symlinks).
      let normalisedLeadCwd = leadCwd;
      try { normalisedLeadCwd = fs.realpathSync(leadCwd); } catch {}

      let leadTab: string | null = null;
      let leadTabFloating = true; // prefer non-floating
      let focusedTab: string | null = null;

      const tabs = layoutNode.children.nodes.filter((n) => n.name.name === "tab");

      const checkPane = (pane: any, tabName: string, isFloating: boolean): void => {
        const cwd = pane.getProperty("cwd") as string | undefined;
        if (!cwd) return;
        const fullCwd = path.resolve(layoutCwd, cwd);
        let normalisedCwd = fullCwd;
        try { normalisedCwd = fs.realpathSync(fullCwd); } catch {}
        if (normalisedCwd === normalisedLeadCwd) {
          // Prefer non-floating; take the first match at each level.
          if (leadTab === null || (leadTabFloating && !isFloating)) {
            leadTab = tabName;
            leadTabFloating = isFloating;
          }
        }
      };

      for (const tab of tabs) {
        const tabName = (tab.getProperty("name") as string) ?? "(unnamed)";
        if (tab.getProperty("focus") === "true") focusedTab = tabName;
        if (!tab.children) continue;

        // Regular panes first (preferred).
        for (const pane of tab.children.nodes.filter((n) => n.name.name === "pane")) {
          checkPane(pane, tabName, false);
        }

        // Floating panes.
        const floatingNode = tab.children.nodes.find((n) => n.name.name === "floating_panes");
        if (floatingNode?.children) {
          for (const pane of floatingNode.children.nodes.filter((n) => n.name.name === "pane")) {
            checkPane(pane, tabName, true);
          }
        }
      }

      return { leadTab, focusedTab };
    } catch {
      return { leadTab: null, focusedTab: null };
    }
  }

  spawn(options: SpawnOptions): string {
    // --- Tab targeting ---
    // `zellij run` opens the pane in the session's focused tab (wherever the
    // user is looking), not the tab where the lead agent lives. Switch to the
    // lead's tab before spawning, then switch back.
    const { leadTab, focusedTab } = this.findTabs(process.cwd());
    const switchedTab = leadTab !== null && focusedTab !== null && leadTab !== focusedTab;
    if (switchedTab) {
      try { execCommand("zellij", ["action", "go-to-tab-name", leadTab!]); } catch {}
    }

    // --- Full environment propagation ---
    // Write the full caller environment to a temp file and source it in the
    // new pane. Zellij panes inherit the zellij *server's* environment (which
    // may be stale / missing API keys), so passing only PI_ vars via `env` is
    // not enough — we need the complete environment from options.env.
    const envFile = path.join(
      os.tmpdir(),
      `pi-team-env-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`,
    );
    const envLines = Object.entries(options.env)
      .filter(([, v]) => v !== undefined && v !== null)
      // Skip vars that the shell/terminal should provide natively.
      .filter(([k]) => !["TERM", "ZELLIJ", "ZELLIJ_PANE_ID", "ZELLIJ_SESSION_NAME"].includes(k))
      .map(([k, v]) => `export ${k}=${JSON.stringify(String(v))}`);
    fs.writeFileSync(envFile, envLines.join("\n") + "\n");

    const innerCmd = `. ${JSON.stringify(envFile)} && rm -f ${JSON.stringify(envFile)} && exec ${options.command}`;

    const zellijArgs = [
      "run",
      "--name", options.name,
      "--cwd", options.cwd,
      "--close-on-exit",
      "--",
      "sh", "-c", innerCmd,
    ];

    const result = execCommand("zellij", zellijArgs);

    // Switch back to the user's original tab.
    if (switchedTab) {
      try { execCommand("zellij", ["action", "go-to-tab-name", focusedTab!]); } catch {}
    }

    if (result.status !== 0) {
      // Clean up the env file if spawn failed.
      try { fs.unlinkSync(envFile); } catch {}
      throw new Error(`zellij spawn failed with status ${result.status}: ${result.stderr}`);
    }

    // Zellij doesn't return a pane ID, so we create a synthetic one
    return `zellij_${options.name}`;
  }

  kill(_paneId: string): void {
    // Zellij uses --close-on-exit, so panes close automatically
    // when the process exits. No explicit kill needed.
  }

  isAlive(paneId: string): boolean {
    // Zellij doesn't have a straightforward way to check if a pane is alive
    // For now, we assume alive if it's a zellij pane ID
    if (!paneId || !paneId.startsWith("zellij_")) {
      return false;
    }

    // Could potentially use `zellij list-sessions` or similar in the future
    return true;
  }

  setTitle(_title: string): void {
    // Zellij pane titles are set via --name at spawn time
    // No runtime title changing supported
  }

  /**
   * Zellij does not support spawning separate OS windows
   */
  supportsWindows(): boolean {
    return false;
  }

  /**
   * Not supported - throws error
   */
  spawnWindow(_options: SpawnOptions): string {
    throw new Error("Zellij does not support spawning separate OS windows. Use iTerm2 or WezTerm instead.");
  }

  /**
   * Not supported - no-op
   */
  setWindowTitle(_windowId: string, _title: string): void {
    // Not supported
  }

  /**
   * Not supported - no-op
   */
  killWindow(_windowId: string): void {
    // Not supported
  }

  /**
   * Not supported - always returns false
   */
  isWindowAlive(_windowId: string): boolean {
    return false;
  }
}
