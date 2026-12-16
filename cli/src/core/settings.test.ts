import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  readSettings,
  writeSettings,
  ensureHookRegistration,
  hookCommandEvents,
  hookCommandRegistered,
  hookRegistrationLegacy,
  hookRegistrationPresent,
  syncHookRegistrations,
  settingsPath,
  detectIndent,
  type HookRegistration,
} from "./settings.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-settings-"));
}

const REG_INJECT: HookRegistration = {
  event: "SessionStart",
  command: ".claude/hooks/inject-ontology.sh",
};

const REG_VALIDATE: HookRegistration = {
  event: "PostToolUse",
  matcher: "Edit",
  command: ".claude/hooks/prisma-validate.sh",
};

// ---------------------------------------------------------------------------

describe("readSettings / writeSettings", () => {
  it("returns empty object when settings.json missing", () => {
    expect(readSettings(tmpProject())).toEqual({});
  });

  it("roundtrips through write + read", () => {
    const root = tmpProject();
    const data = { hooks: {}, permissions: { allow: ["Bash"] } };
    writeSettings(root, data);
    expect(readSettings(root)).toEqual(data);
  });

  it("creates .claude/ directory if missing", () => {
    const root = tmpProject();
    writeSettings(root, {});
    expect(fs.existsSync(settingsPath(root))).toBe(true);
  });

  it("throws on malformed JSON (does not silently swallow)", () => {
    const root = tmpProject();
    fs.mkdirSync(path.join(root, ".claude"));
    fs.writeFileSync(settingsPath(root), "{not json");
    expect(() => readSettings(root)).toThrow();
  });
});

// ---------------------------------------------------------------------------

describe("ensureHookRegistration — create", () => {
  it("inserts SessionStart hook (no matcher) into empty settings", () => {
    const { settings, status } = ensureHookRegistration({}, REG_INJECT);
    expect(status).toBe("create");
    expect(hookRegistrationPresent(settings, REG_INJECT)).toBe(true);
    expect(settings).toEqual({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh',
              },
            ],
          },
        ],
      },
    });
  });

  it("inserts PostToolUse hook with matcher", () => {
    const { settings, status } = ensureHookRegistration({}, REG_VALIDATE);
    expect(status).toBe("create");
    expect(hookRegistrationPresent(settings, REG_VALIDATE)).toBe(true);
  });

  it("preserves unrelated keys (permissions, env, ...)", () => {
    const initial = {
      permissions: { allow: ["Bash(npm test)"], deny: [] },
      env: { DEBUG: "true" },
    };
    const { settings } = ensureHookRegistration(initial, REG_INJECT);
    expect(settings.permissions).toEqual(initial.permissions);
    expect(settings.env).toEqual(initial.env);
  });

  it("appends to existing matcher group instead of duplicating it", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [
              { type: "command", command: ".claude/hooks/existing.sh" },
            ],
          },
        ],
      },
    };
    const { settings } = ensureHookRegistration(initial, REG_VALIDATE);
    const entries = (settings.hooks as Record<string, unknown>)
      .PostToolUse as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect((entries[0]!.hooks as unknown[])).toHaveLength(2);
  });

  it("creates a separate matcher group for a different matcher", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: ".claude/hooks/edit.sh" }],
          },
        ],
      },
    };
    const reg: HookRegistration = {
      event: "PostToolUse",
      matcher: "Bash",
      command: ".claude/hooks/bash.sh",
    };
    const { settings } = ensureHookRegistration(initial, reg);
    const entries = (settings.hooks as Record<string, unknown>)
      .PostToolUse as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------

describe("ensureHookRegistration — noop", () => {
  it("returns noop when registration already present", () => {
    const initial = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh',
              },
            ],
          },
        ],
      },
    };
    const { status } = ensureHookRegistration(initial, REG_INJECT);
    expect(status).toBe("noop");
  });

  it("noop when same command already in matcher group", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [
              {
                type: "command",
                command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prisma-validate.sh',
              },
            ],
          },
        ],
      },
    };
    const { status } = ensureHookRegistration(initial, REG_VALIDATE);
    expect(status).toBe("noop");
  });

  it("keeps user matchers and rewrites a bare command left under one", () => {
    const quoted = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prisma-validate.sh';
    const initial = {
      hooks: {
        PostToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: quoted }] },
          {
            matcher: "Read",
            hooks: [
              { type: "command", command: ".claude/hooks/prisma-validate.sh" },
            ],
          },
        ],
      },
    };
    const widened: HookRegistration = {
      ...REG_VALIDATE,
      matcher: "Edit|Write|NotebookEdit",
      legacyMatchers: ["Edit"],
    };
    const { settings, status } = ensureHookRegistration(initial, widened);
    expect(status).toBe("migrate");
    const entries = (settings.hooks as Record<string, unknown>)
      .PostToolUse as Array<{ matcher: string }>;
    expect(entries.map((e) => e.matcher)).toEqual([
      "Bash",
      "Read",
      "Edit|Write|NotebookEdit",
    ]);
    const read = (entries[1] as unknown as { hooks: Array<{ command: string }> })
      .hooks;
    expect(read.map((h) => h.command)).toEqual([quoted]);
  });

  it("migrates only existing legacy forms for migrate-only registrations", () => {
    const migrateOnly: HookRegistration = { ...REG_INJECT, migrateOnly: true };
    expect(ensureHookRegistration({}, migrateOnly).status).toBe("noop");
    const legacy = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: ".claude/hooks/inject-ontology.sh" },
            ],
          },
        ],
      },
    };
    expect(hookRegistrationLegacy(legacy, REG_INJECT)).toBe(true);
    const { settings, status } = ensureHookRegistration(legacy, migrateOnly);
    expect(status).toBe("migrate");
    expect(hookRegistrationPresent(settings, REG_INJECT)).toBe(true);
    expect(hookRegistrationLegacy(settings, REG_INJECT)).toBe(false);
  });

  it("keeps the user's matcher when migrating a user-modified hook", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [
              { type: "command", command: ".claude/hooks/prisma-validate.sh" },
            ],
          },
        ],
      },
    };
    const reg: HookRegistration = {
      ...REG_VALIDATE,
      matcher: "Edit|Write|NotebookEdit",
      legacyMatchers: ["Edit"],
      migrateOnly: true,
    };
    const { settings, status } = ensureHookRegistration(initial, reg);
    expect(status).toBe("migrate");
    expect(settings.hooks).toEqual({
      PostToolUse: [
        {
          matcher: "Edit",
          hooks: [
            {
              type: "command",
              command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prisma-validate.sh',
            },
          ],
        },
      ],
    });
  });

  it("replaces a legacy relative command and drops the emptied group", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [
              { type: "command", command: ".claude/hooks/prisma-validate.sh" },
            ],
          },
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "user-hook.sh" }],
          },
        ],
      },
    };
    const widened: HookRegistration = {
      ...REG_VALIDATE,
      matcher: "Edit|Write|NotebookEdit",
      legacyMatchers: ["Edit"],
    };
    const { settings, status } = ensureHookRegistration(initial, widened);
    expect(status).toBe("migrate");
    expect(settings.hooks).toEqual({
      PostToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "user-hook.sh" }],
        },
        {
          matcher: "Edit|Write|NotebookEdit",
          hooks: [
            {
              type: "command",
              command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prisma-validate.sh',
            },
          ],
        },
      ],
    });
    expect(ensureHookRegistration(settings, widened).status).toBe("noop");
  });


});

// ---------------------------------------------------------------------------

describe("hand-written CLAUDE_PROJECT_DIR commands", () => {
  const sessionStart = (command: string) => ({
    hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] },
  });

  it("treats common spellings as the same hook command", () => {
    for (const command of [
      "$CLAUDE_PROJECT_DIR/.claude/hooks/inject-ontology.sh",
      '"$CLAUDE_PROJECT_DIR/.claude/hooks/inject-ontology.sh"',
      "${CLAUDE_PROJECT_DIR}/.claude/hooks/inject-ontology.sh",
      '"${CLAUDE_PROJECT_DIR}"/.claude/hooks/inject-ontology.sh',
      '"${CLAUDE_PROJECT_DIR}/.claude/hooks/inject-ontology.sh"',
      '  "$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh  ',
    ]) {
      expect(hookRegistrationPresent(sessionStart(command), REG_INJECT)).toBe(
        true,
      );
    }
    expect(
      hookRegistrationPresent(
        sessionStart("$CLAUDE_PROJECT_DIR/.claude/hooks/inject-ontology.sh --flag"),
        REG_INJECT,
      ),
    ).toBe(false);
  });

  it("does not accept unquoted spellings when the project root has spaces", () => {
    const unquoted = sessionStart(
      "$CLAUDE_PROJECT_DIR/.claude/hooks/inject-ontology.sh",
    );
    expect(
      hookRegistrationPresent(unquoted, REG_INJECT, {
        projectRoot: "/Users/me/My Projects/app",
      }),
    ).toBe(false);
    const { settings, status } = ensureHookRegistration(unquoted, REG_INJECT, {
      projectRoot: "/Users/me/My Projects/app",
    });
    expect(status).toBe("create");
    expect(hookRegistrationPresent(settings, REG_INJECT)).toBe(true);
  });

  it("removes a bare entry of a user-modified hook when the current form exists", () => {
    const quoted = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prisma-validate.sh';
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [
              { type: "command", command: ".claude/hooks/prisma-validate.sh" },
            ],
          },
          {
            matcher: "Edit|Write|NotebookEdit",
            hooks: [{ type: "command", command: quoted }],
          },
        ],
      },
    };
    const { settings, status } = ensureHookRegistration(initial, {
      ...REG_VALIDATE,
      matcher: "Edit|Write|NotebookEdit",
      legacyMatchers: ["Edit"],
      migrateOnly: true,
    });
    expect(status).toBe("migrate");
    expect(settings.hooks).toEqual({
      PostToolUse: [
        {
          matcher: "Edit|Write|NotebookEdit",
          hooks: [{ type: "command", command: quoted }],
        },
      ],
    });
  });

  it("treats a hand-written spelling under a legacy matcher as superseded", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [
              {
                type: "command",
                command: '"$CLAUDE_PROJECT_DIR/.claude/hooks/prisma-validate.sh"',
              },
            ],
          },
        ],
      },
    };
    const { settings } = ensureHookRegistration(initial, {
      ...REG_VALIDATE,
      matcher: "Edit|Write|NotebookEdit",
      legacyMatchers: ["Edit"],
    });
    const entries = (settings.hooks as Record<string, unknown>)
      .PostToolUse as Array<{ matcher: string }>;
    expect(entries.map((e) => e.matcher)).toEqual(["Edit|Write|NotebookEdit"]);
  });

  it("does not duplicate a hand-written registration on apply", () => {
    const handWritten = sessionStart(
      "$CLAUDE_PROJECT_DIR/.claude/hooks/inject-ontology.sh",
    );
    const { settings, status } = ensureHookRegistration(handWritten, REG_INJECT, {
      projectRoot: "/Users/me/app",
    });
    expect(status).toBe("noop");
    expect(settings).toBe(handWritten);
  });

  it("reports the events where a moved hook is registered", () => {
    const settings = {
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command: "$CLAUDE_PROJECT_DIR/.claude/hooks/prisma-validate.sh",
              },
            ],
          },
        ],
      },
    };
    expect(hookCommandRegistered(settings, REG_VALIDATE)).toBe(false);
    expect(hookCommandEvents(settings, REG_VALIDATE)).toEqual(["Stop"]);
  });
});

describe("hookRegistrationPresent", () => {
  it("returns false on empty settings", () => {
    expect(hookRegistrationPresent({}, REG_INJECT)).toBe(false);
  });

  it("returns false when matcher matches but command differs", () => {
    const initial = {
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: ".claude/hooks/other.sh" }],
          },
        ],
      },
    };
    expect(hookRegistrationPresent(initial, REG_VALIDATE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("syncHookRegistrations", () => {
  let root: string;
  beforeEach(() => {
    root = tmpProject();
  });

  it("creates settings.json with multiple registrations", () => {
    const { results, changed } = syncHookRegistrations(root, [
      REG_INJECT,
      REG_VALIDATE,
    ]);
    expect(changed).toBe(true);
    expect(results.map((r) => r.status)).toEqual(["create", "create"]);
    const written = readSettings(root);
    expect(hookRegistrationPresent(written, REG_INJECT)).toBe(true);
    expect(hookRegistrationPresent(written, REG_VALIDATE)).toBe(true);
  });

  it("noop when re-running with same registrations", () => {
    syncHookRegistrations(root, [REG_INJECT]);
    const second = syncHookRegistrations(root, [REG_INJECT]);
    expect(second.changed).toBe(false);
    expect(second.results[0]!.status).toBe("noop");
  });

  it("does not touch unrelated settings.json keys", () => {
    writeSettings(root, {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: {
        // pre-existing user hook
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: ".claude/hooks/user.sh" }],
          },
        ],
      },
    });
    syncHookRegistrations(root, [REG_INJECT]);
    const after = readSettings(root) as Record<string, Record<string, unknown>>;
    expect(after.permissions).toEqual({ allow: ["Bash(npm test)"] });
    // User's PreToolUse hook still present
    const pre = (after.hooks!.PreToolUse as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect((pre.hooks as unknown[])[0]).toEqual({
      type: "command",
      command: ".claude/hooks/user.sh",
    });
    // Our SessionStart hook added
    expect(after.hooks!.SessionStart).toBeDefined();
  });

  it("returns unchanged=false when no registrations supplied", () => {
    const { changed, results } = syncHookRegistrations(root, []);
    expect(changed).toBe(false);
    expect(results).toEqual([]);
    expect(fs.existsSync(settingsPath(root))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("detectIndent", () => {
  it("detects 2-space indent", () => {
    expect(detectIndent('{\n  "a": 1\n}')).toBe(2);
  });

  it("detects 4-space indent", () => {
    expect(detectIndent('{\n    "a": 1\n}')).toBe(4);
  });

  it("detects tab indent", () => {
    expect(detectIndent('{\n\t"a": 1\n}')).toBe("\t");
  });

  it("returns fallback when no indented line", () => {
    expect(detectIndent("{}")).toBe(2);
    expect(detectIndent('{"a":1}')).toBe(2);
  });

  it("respects custom fallback", () => {
    expect(detectIndent("{}", 4)).toBe(4);
  });

  it("returns first detected indent on mixed input", () => {
    // Tab on first indented line wins, even if later lines use spaces.
    expect(detectIndent('{\n\t"a": 1,\n  "b": 2\n}')).toBe("\t");
  });
});

// ---------------------------------------------------------------------------

describe("writeSettings — indent preservation", () => {
  function tmp(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-indent-"));
  }

  it("preserves 4-space indent across rewrites", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    const fp = settingsPath(root);
    fs.writeFileSync(
      fp,
      '{\n    "permissions": {\n        "allow": [\n            "Bash:*"\n        ]\n    }\n}\n',
    );
    const data = readSettings(root);
    writeSettings(root, data);
    const text = fs.readFileSync(fp, "utf8");
    // 4-space line at depth 1: exactly 4 leading spaces, then key.
    expect(text).toMatch(/^    "permissions"/m);
    // 2-space line would be exactly 2 leading spaces — must NOT appear.
    expect(text).not.toMatch(/^  "permissions"/m);
  });

  it("preserves tab indent", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    const fp = settingsPath(root);
    fs.writeFileSync(fp, '{\n\t"permissions": {\n\t\t"allow": []\n\t}\n}\n');
    const data = readSettings(root);
    writeSettings(root, data);
    const text = fs.readFileSync(fp, "utf8");
    expect(text).toMatch(/^\t"permissions"/m);
  });

  it("defaults to 2-space for new files", () => {
    const root = tmp();
    writeSettings(root, { hooks: {} });
    const text = fs.readFileSync(settingsPath(root), "utf8");
    expect(text).toMatch(/^  "hooks"/m);
  });

  it("syncHookRegistrations preserves user's 4-space indent", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    const fp = settingsPath(root);
    fs.writeFileSync(
      fp,
      '{\n    "permissions": {\n        "allow": [\n            "Bash:*"\n        ]\n    }\n}\n',
    );
    syncHookRegistrations(root, [
      {
        event: "SessionStart",
        command: ".claude/hooks/inject-ontology.sh",
      },
    ]);
    const text = fs.readFileSync(fp, "utf8");
    expect(text).toMatch(/^    "hooks"/m);
    expect(text).toMatch(/^        "SessionStart"/m);
  });
});

describe("writeSettings - file kind and permissions", () => {
  function tmp(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-settings-kind-"));
  }

  it("writes through a symlinked settings file and keeps the link", () => {
    if (process.platform === "win32") return;
    const root = tmp();
    const dotfiles = tmp();
    const target = path.join(dotfiles, "settings.json");
    fs.writeFileSync(target, "{}\n");
    fs.chmodSync(target, 0o600);
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.symlinkSync(target, settingsPath(root));

    writeSettings(root, { hooks: {} });

    expect(fs.lstatSync(settingsPath(root)).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(settingsPath(root))).toBe(target);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ hooks: {} });
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(root, ".claude"))).toEqual(["settings.json"]);
  });

  it("keeps the permissions of a regular settings file", () => {
    if (process.platform === "win32") return;
    const root = tmp();
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(settingsPath(root), "{}\n");
    fs.chmodSync(settingsPath(root), 0o600);

    writeSettings(root, { hooks: {} });

    const stat = fs.lstatSync(settingsPath(root));
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(root, ".claude"))).toEqual(["settings.json"]);
  });
});
