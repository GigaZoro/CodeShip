import { describe, expect, it } from "vite-plus/test";

import { removeInheritedClaudeSession } from "./inheritedClaudeSession.ts";

describe("removeInheritedClaudeSession", () => {
  it("drops what Claude Desktop exports to the T3.CodeShip it restarts, in any case", () => {
    const environment: NodeJS.ProcessEnv = {
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
      CLAUDE_CODE_DESKTOP_APP_VERSION: "6.28899.2",
      CLAUDE_PID: "32144",
      claude_code_session_id: "host-session",
      CLAUDE_CODE_MESSAGING_TOKEN: "token",
    };

    removeInheritedClaudeSession(environment);

    expect(environment).toEqual({});
  });

  it("drops what a Claude Code session exports to the commands it runs", () => {
    const environment: NodeJS.ProcessEnv = {
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_CHILD_NOTES_DIR: "/tmp/claude-1001/session/started",
      CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: "0",
      CLAUDE_CODE_SESSION_ATTENDED: "0",
      CLAUDE_CODE_MESSAGING_SOCKET: "/run/user/1001/cc-socks/1.sock",
      CLAUDE_CODE_EXECPATH: "/home/user/.local/share/claude/versions/2.1.346",
      CLAUDE_EFFORT: "xhigh",
      CLAUDE_AGENT_SDK_VERSION: "0.3.321",
      AI_AGENT: "claude-code_2-1-346_agent",
    };

    removeInheritedClaudeSession(environment);

    expect(environment).toEqual({});
  });

  it("drops the IDE link a VS Code terminal gives the commands run in it", () => {
    const environment: NodeJS.ProcessEnv = { CLAUDE_CODE_SSE_PORT: "51234" };

    removeInheritedClaudeSession(environment);

    expect(environment).toEqual({});
  });

  it("keeps the user's own Claude configuration and everything else", () => {
    const environment: NodeJS.ProcessEnv = {
      CLAUDE_CONFIG_DIR: "C:\\claude",
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000",
      PATH: "C:\\bin",
    };
    const configured = { ...environment };

    removeInheritedClaudeSession(environment);

    expect(environment).toEqual(configured);
  });
});
