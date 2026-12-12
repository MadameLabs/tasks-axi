import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTasksContext } from "../src/context.js";

let dir: string;
let home: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tasks-axi-ctx-"));
  home = mkdtempSync(join(tmpdir(), "tasks-axi-ctx-home-"));
  mkdirSync(join(home, ".tasks-axi"), { recursive: true });
  writeFileSync(
    join(home, ".tasks-axi", "config.toml"),
    [
      "[mdbase]",
      'root = "/base"',
      'responsavel = "arthur"',
      'marca = "Madame_Labs"',
      'projeto = "frota-de-agentes-no-herdr"',
      'org = "MadameLabs"',
    ].join("\n"),
  );
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("resolveTasksContext", () => {
  it("selects MdbaseStore when backend is mdbase", () => {
    const ctx = resolveTasksContext({
      cwd: dir,
      home,
      env: { TASKS_AXI_BACKEND: "mdbase" },
    });
    expect(ctx.store.capabilities().backend).toBe("mdbase");
  });

  it("an unknown backend is still UNSUPPORTED and names both backends", () => {
    expect(() =>
      resolveTasksContext({ cwd: dir, home, env: { TASKS_AXI_BACKEND: "sqlite" } }),
    ).toThrow(/markdown.*mdbase|mdbase.*markdown/);
  });
});
