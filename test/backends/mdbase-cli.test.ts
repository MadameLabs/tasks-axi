import { describe, expect, it } from "vitest";
import { MdbaseCli, type MdbaseRunner } from "../../src/backends/mdbase-cli.js";
import type { MdbaseConfig } from "../../src/config.js";
import { AxiError } from "../../src/errors.js";

const CONFIG: MdbaseConfig = {
  root: "/base",
  responsavel: "arthur",
  marca: "Madame_Labs",
  projeto: "frota-de-agentes-no-herdr",
  org: "MadameLabs",
  bin: "mdbase",
};

function runner(stdout: string, status = 0, stderr = "") {
  const calls: string[][] = [];
  const run: MdbaseRunner = (args) => {
    calls.push(args);
    return { status, stdout, stderr };
  };
  return { run, calls };
}

function caught(fn: () => unknown): AxiError {
  try {
    fn();
  } catch (error) {
    return error as AxiError;
  }
  throw new Error("expected an error");
}

describe("MdbaseCli", () => {
  it("adds root, json and yes to every call", () => {
    const { run, calls } = runner('{"ok":true,"result":{}}');
    new MdbaseCli(CONFIG, run).call(["tasks", "start", "a.md"]);
    expect(calls[0]).toEqual(["tasks", "start", "a.md", "-C", "/base", "--json", "--yes"]);
  });

  it("unwraps ok envelope", () => {
    const { run } = runner('{"ok":true,"result":{"path":"a.md"}}');
    expect(new MdbaseCli(CONFIG, run).call(["create"])).toEqual({ path: "a.md" });
  });

  it("returns a bare JSON result as is", () => {
    const { run } = runner('{"complete":true,"records":[]}');
    expect(new MdbaseCli(CONFIG, run).call(["query"])).toEqual({
      complete: true,
      records: [],
    });
  });

  it("maps still opening to BACKEND_UNAVAILABLE", () => {
    const { run } = runner("", 1, "error: collection still opening");
    const error = caught(() => new MdbaseCli(CONFIG, run).call(["query"]));
    expect(error).toBeInstanceOf(AxiError);
    expect(error.code).toBe("BACKEND_UNAVAILABLE");
    expect(error.suggestions.join(" ")).toContain("mdbase-next-daemon");
  });

  it("maps ok:false to BACKEND_ERROR with the mdbase code", () => {
    const { run } = runner('{"ok":false,"error":"write_held","message":"x"}', 1);
    const error = caught(() => new MdbaseCli(CONFIG, run).call(["update"]));
    expect(error.code).toBe("BACKEND_ERROR");
    expect(error.message).toContain("write_held");
  });

  it("maps the {error:{code}} shape to BACKEND_ERROR with the mdbase code", () => {
    const { run } = runner(
      '{"error":{"code":"conflict","message":"the record changed","reason":"revision"}}',
    );
    const error = caught(() => new MdbaseCli(CONFIG, run).call(["update"]));
    expect(error.code).toBe("BACKEND_ERROR");
    expect((error as AxiError & { mdbaseCode?: string }).mdbaseCode).toBe("conflict");
  });

  it("exposes the mdbase error code on BACKEND_ERROR", () => {
    const { run } = runner('{"ok":false,"error":"revision_conflict","message":"x"}', 1);
    const error = caught(() => new MdbaseCli(CONFIG, run).call(["update"]));
    expect((error as AxiError & { mdbaseCode?: string }).mdbaseCode).toBe(
      "revision_conflict",
    );
  });

  it("missing binary is BACKEND_UNAVAILABLE", () => {
    const run: MdbaseRunner = () => {
      throw Object.assign(new Error("spawn mdbase ENOENT"), { code: "ENOENT" });
    };
    const error = caught(() => new MdbaseCli(CONFIG, run).call(["query"]));
    expect(error.code).toBe("BACKEND_UNAVAILABLE");
  });
});
