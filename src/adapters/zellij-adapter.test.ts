/**
 * Zellij Adapter Tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ZellijAdapter } from "./zellij-adapter";
import * as terminalAdapter from "../utils/terminal-adapter";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Build a dump-layout KDL string with the given layout cwd and tabs.
 *
 * Each tab is `{ name, focused, panes: [{cwd, floating}] }`.
 * Panes default to non-floating; set `floating: true` for floating panes.
 */
function buildLayout(layoutCwd: string, tabs: Array<{
  name: string;
  focused?: boolean;
  panes?: Array<{ cwd?: string; floating?: boolean }>;
}>): string {
  const tabSections = tabs.map((tab) => {
    const focus = tab.focused ? ' focus=true' : '';
    const regularPanes = (tab.panes ?? [])
      .filter((p) => !p.floating)
      .map((p) => {
        const cwd = p.cwd ? ` cwd="${p.cwd}"` : "";
        return `        pane${cwd} {}`;
      })
      .join("\n");
    const floatingPanes = (tab.panes ?? [])
      .filter((p) => p.floating)
      .map((p) => {
        const cwd = p.cwd ? ` cwd="${p.cwd}"` : "";
        return `            pane${cwd} {}`;
      })
      .join("\n");
    const floatingBlock = floatingPanes
      ? `\n        floating_panes {\n${floatingPanes}\n        }`
      : "";
    return `    tab name="${tab.name}"${focus} {\n${regularPanes}${floatingBlock}\n    }`;
  }).join("\n");

  return `layout {
    cwd "${layoutCwd}"
${tabSections}
}`;
}

/**
 * Find the temp env file written by the adapter during a spawn call.
 * Since execCommand is mocked, the shell command that sources and deletes
 * the file never runs, so the file persists on disk and we can read it.
 */
function findEnvFile(): { path: string; content: string } {
  const tmpdir = os.tmpdir();
  const files = fs.readdirSync(tmpdir)
    .filter((f) => f.startsWith("pi-team-env-"))
    .map((f) => ({ f, full: path.join(tmpdir, f), mtime: fs.statSync(path.join(tmpdir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (files.length === 0) throw new Error("No pi-team-env file found in tmpdir");
  const latest = files[0];
  return { path: latest.full, content: fs.readFileSync(latest.full, "utf-8") };
}

/**
 * Clean up any leftover pi-team-env files from previous tests.
 */
function cleanupEnvFiles(): void {
  const tmpdir = os.tmpdir();
  try {
    for (const f of fs.readdirSync(tmpdir)) {
      if (f.startsWith("pi-team-env-")) {
        try { fs.unlinkSync(path.join(tmpdir, f)); } catch {}
      }
    }
  } catch {}
}

describe("ZellijAdapter", () => {
  let adapter: ZellijAdapter;
  let mockExecCommand: ReturnType<typeof vi.spyOn>;
  const originalZellij = process.env.ZELLIJ;

  beforeEach(() => {
    adapter = new ZellijAdapter();
    mockExecCommand = vi.spyOn(terminalAdapter, "execCommand");
    process.env.ZELLIJ = "0";
    cleanupEnvFiles();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupEnvFiles();
    if (originalZellij === undefined) delete process.env.ZELLIJ;
    else process.env.ZELLIJ = originalZellij;
  });

  it("should have the correct name", () => {
    expect(adapter.name).toBe("zellij");
  });

  it("should detect zellij when ZELLIJ is set and TMUX is not", () => {
    delete process.env.TMUX;
    expect(adapter.detect()).toBe(true);
  });

  it("should not detect zellij when TMUX is set", () => {
    process.env.TMUX = "/tmp/tmux-1000/default,123,0";
    expect(adapter.detect()).toBe(false);
    delete process.env.TMUX;
  });

  it("should write the full environment to a temp file and source it in the pane", () => {
    // dump-layout returns no tabs → no tab switching.
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: 'layout {\n    cwd "/"\n}', stderr: "", status: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    const paneId = adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: {
        PI_TEAM_NAME: "team-1",
        PI_AGENT_NAME: "agent-1",
        API_KEY: "secret",
        PATH: "/usr/bin:/bin",
      },
    });

    expect(paneId).toBe("zellij_agent-1");

    // The env file should have been written with the full environment.
    const { content } = findEnvFile();
    expect(content).toContain('export PI_TEAM_NAME="team-1"');
    expect(content).toContain('export PI_AGENT_NAME="agent-1"');
    expect(content).toContain('export API_KEY="secret"');
    expect(content).toContain('export PATH="/usr/bin:/bin"');

    // The zellij run command should source the env file, remove it, then exec.
    const runCall = mockExecCommand.mock.calls.find(
      (c) => c[0] === "zellij" && c[1][0] === "run"
    );
    expect(runCall).toBeDefined();
    const runArgs = runCall![1];
    expect(runArgs).toContain("--close-on-exit");
    expect(runArgs).toContain("--name");
    expect(runArgs).toContain("agent-1");
    expect(runArgs).toContain("--cwd");
    expect(runArgs).toContain("/tmp/project");

    // The last args should be "sh" "-c" <innerCmd>
    const shIdx = runArgs.indexOf("sh");
    expect(runArgs[shIdx]).toBe("sh");
    expect(runArgs[shIdx + 1]).toBe("-c");
    const innerCmd = runArgs[shIdx + 2] as string;
    expect(innerCmd).toContain(". ");
    expect(innerCmd).toContain("rm -f");
    expect(innerCmd).toContain("exec pi");
  });

  it("should clean up the env file when spawn fails", () => {
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: 'layout {\n    cwd "/"\n}', stderr: "", status: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "zellij error", status: 1 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    expect(() =>
      adapter.spawn({
        name: "agent-1",
        cwd: "/tmp/project",
        command: "pi",
        env: { PI_TEAM_NAME: "team-1", PI_AGENT_NAME: "agent-1" },
      })
    ).toThrow(/zellij spawn failed/);

    // The env file should have been deleted on failure.
    const tmpdir = os.tmpdir();
    const leftover = fs.readdirSync(tmpdir).filter((f) => f.startsWith("pi-team-env-"));
    expect(leftover).toHaveLength(0);
  });

  it("should switch to the lead's tab before spawning and switch back afterwards", () => {
    const leadCwd = process.cwd();
    const layoutCwd = path.dirname(leadCwd);
    const relativeLeadCwd = path.relative(layoutCwd, leadCwd);

    const dumpLayout = buildLayout(layoutCwd, [
      { name: "other-tab", focused: true, panes: [{ cwd: "somewhere-else" }] },
      { name: "lead-tab", panes: [{ cwd: relativeLeadCwd }] },
    ]);

    const execCalls: string[][] = [];
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      execCalls.push(args);
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: dumpLayout, stderr: "", status: 0 };
      }
      if (args[0] === "action" && args[1] === "go-to-tab-name") {
        return { stdout: "", stderr: "", status: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: { PI_TEAM_NAME: "team-1", PI_AGENT_NAME: "agent-1" },
    });

    // First: dump-layout to find tabs.
    expect(execCalls[0]).toEqual(["action", "dump-layout"]);
    // Second: switch to lead-tab.
    expect(execCalls[1]).toEqual(["action", "go-to-tab-name", "lead-tab"]);
    // Third: zellij run.
    expect(execCalls[2][0]).toBe("run");
    // Fourth: switch back to other-tab.
    expect(execCalls[3]).toEqual(["action", "go-to-tab-name", "other-tab"]);
  });

  it("should not switch tabs when the lead is already in the focused tab", () => {
    const leadCwd = process.cwd();
    const layoutCwd = path.dirname(leadCwd);
    const relativeLeadCwd = path.relative(layoutCwd, leadCwd);

    const dumpLayout = buildLayout(layoutCwd, [
      { name: "lead-tab", focused: true, panes: [{ cwd: relativeLeadCwd }] },
    ]);

    const execCalls: string[][] = [];
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      execCalls.push(args);
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: dumpLayout, stderr: "", status: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: { PI_TEAM_NAME: "team-1", PI_AGENT_NAME: "agent-1" },
    });

    // Only dump-layout and run — no tab switching.
    expect(execCalls).toHaveLength(2);
    expect(execCalls[0]).toEqual(["action", "dump-layout"]);
    expect(execCalls[1][0]).toBe("run");
  });

  it("should not switch tabs when dump-layout fails", () => {
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: "", stderr: "error", status: 1 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: { PI_TEAM_NAME: "team-1", PI_AGENT_NAME: "agent-1" },
    });

    // No go-to-tab-name calls should have been made.
    const tabSwitchCalls = mockExecCommand.mock.calls.filter(
      (c) => c[1][0] === "action" && c[1][1] === "go-to-tab-name"
    );
    expect(tabSwitchCalls).toHaveLength(0);
  });

  it("should prefer non-floating panes over floating panes when finding the lead tab", () => {
    const leadCwd = process.cwd();
    const layoutCwd = path.dirname(leadCwd);
    const relativeLeadCwd = path.relative(layoutCwd, leadCwd);

    // lead cwd appears in both a floating pane in "floating-tab" and a
    // regular pane in "regular-tab". The regular pane should win.
    const dumpLayout = buildLayout(layoutCwd, [
      { name: "focused-tab", focused: true, panes: [{ cwd: "elsewhere" }] },
      { name: "floating-tab", panes: [{ cwd: relativeLeadCwd, floating: true }] },
      { name: "regular-tab", panes: [{ cwd: relativeLeadCwd }] },
    ]);

    const execCalls: string[][] = [];
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      execCalls.push(args);
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: dumpLayout, stderr: "", status: 0 };
      }
      if (args[0] === "action" && args[1] === "go-to-tab-name") {
        return { stdout: "", stderr: "", status: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: { PI_TEAM_NAME: "team-1", PI_AGENT_NAME: "agent-1" },
    });

    // Should switch to "regular-tab" (non-floating match), not "floating-tab".
    expect(execCalls[1]).toEqual(["action", "go-to-tab-name", "regular-tab"]);
    // Should switch back to "focused-tab".
    expect(execCalls[3]).toEqual(["action", "go-to-tab-name", "focused-tab"]);
  });

  it("should use floating pane cwd when no regular pane matches", () => {
    const leadCwd = process.cwd();
    const layoutCwd = path.dirname(leadCwd);
    const relativeLeadCwd = path.relative(layoutCwd, leadCwd);

    const dumpLayout = buildLayout(layoutCwd, [
      { name: "focused-tab", focused: true, panes: [{ cwd: "elsewhere" }] },
      { name: "float-tab", panes: [{ cwd: relativeLeadCwd, floating: true }] },
    ]);

    const execCalls: string[][] = [];
    mockExecCommand.mockImplementation((_bin: string, args: string[]) => {
      execCalls.push(args);
      if (args[0] === "action" && args[1] === "dump-layout") {
        return { stdout: dumpLayout, stderr: "", status: 0 };
      }
      if (args[0] === "action" && args[1] === "go-to-tab-name") {
        return { stdout: "", stderr: "", status: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "", stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    });

    adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: { PI_TEAM_NAME: "team-1", PI_AGENT_NAME: "agent-1" },
    });

    // Should switch to "float-tab" (floating match).
    expect(execCalls[1]).toEqual(["action", "go-to-tab-name", "float-tab"]);
  });

  it("should skip ZELLIJ and ZELLIJ_* vars from the env file", () => {
    mockExecCommand.mockImplementation(() => {
      return { stdout: 'layout {\n    cwd "/"\n}', stderr: "", status: 0 };
    });

    adapter.spawn({
      name: "agent-1",
      cwd: "/tmp/project",
      command: "pi",
      env: {
        PI_TEAM_NAME: "team-1",
        ZELLIJ: "0",
        ZELLIJ_PANE_ID: "55",
        ZELLIJ_SESSION_NAME: "mysession",
        TERM: "xterm-256color",
        API_KEY: "secret",
      },
    });

    const { content } = findEnvFile();
    expect(content).not.toContain("ZELLIJ");
    expect(content).not.toContain("TERM");
    expect(content).toContain("API_KEY");
    expect(content).toContain("PI_TEAM_NAME");
  });
});
