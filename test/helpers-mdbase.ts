import type { MdbaseRunner } from "../src/backends/mdbase-cli.js";
import type { MdbaseConfig } from "../src/config.js";

export const MDBASE_CONFIG: MdbaseConfig = {
  root: "/base",
  responsavel: "arthur",
  marca: "Madame_Labs",
  projeto: "frota-de-agentes-no-herdr",
  org: "MadameLabs",
  bin: "mdbase",
};

export interface FakeRecord {
  frontmatter: Record<string, unknown>;
  body: string;
  revision: string;
  timerOpen: boolean;
}

/**
 * An in-memory mdbase collection answering the CLI calls the mdbase backend
 * makes, in the JSON shapes the real CLI prints: bare objects for `read` and
 * `query`, `{"ok":true,"result":...}` for writes, and
 * `{"error":{"code":"conflict","reason":"revision"}}` for a stale revision.
 */
export class FakeMdbase {
  readonly records = new Map<string, FakeRecord>();
  readonly calls: string[][] = [];
  /** Answer this many upcoming `update` calls with a revision conflict. */
  conflicts = 0;
  /** Answer this many upcoming writes (`update` or `tasks ...`) with write_held. */
  held = 0;
  /** Fail the next call to this `tasks` verb once (for example "promote"). */
  failNext: string | undefined;
  private counter = 0;

  readonly runner: MdbaseRunner = (args) => {
    this.calls.push(args);
    const clean = args.slice(0, args.indexOf("-C"));
    try {
      return { status: 0, stdout: JSON.stringify(this.handle(clean)), stderr: "" };
    } catch (error) {
      return { status: 1, stdout: (error as Error).message, stderr: "" };
    }
  };

  /** The calls whose first words match, for example `["tasks", "stop"]`. */
  callsOf(...words: string[]): string[][] {
    return this.calls.filter((c) => words.every((w, i) => c[i] === w));
  }

  private nextRevision(): string {
    this.counter += 1;
    return `rev-${this.counter}`;
  }

  private flag(args: string[], name: string): string | undefined {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  }

  private record(path: string): FakeRecord {
    const rec = this.records.get(path);
    if (!rec) {
      throw new Error(JSON.stringify({ error: { code: "not_found", message: path } }));
    }
    return rec;
  }

  private view(path: string, rec: FakeRecord) {
    return {
      path,
      id: path,
      frontmatter: structuredClone(rec.frontmatter),
      body: rec.body,
      revision: rec.revision,
      types: (rec.frontmatter.tags as string[] | undefined)?.includes("task")
        ? ["ops", "task"]
        : ["ops"],
    };
  }

  private ok(result: unknown) {
    return { ok: true, result };
  }

  private handle(args: string[]): unknown {
    const [cmd, sub] = args;
    if (cmd === "create") {
      const path = this.flag(args, "--path")!;
      if (this.records.has(path)) {
        throw new Error(JSON.stringify({ error: { code: "exists", message: path } }));
      }
      const fields = JSON.parse(this.flag(args, "--fields") ?? "{}");
      const rec: FakeRecord = {
        frontmatter: { tags: ["ops"], ...fields },
        body: this.flag(args, "--body") ?? "",
        revision: this.nextRevision(),
        timerOpen: false,
      };
      this.records.set(path, rec);
      return this.ok({ path, revision: rec.revision });
    }
    if (cmd === "read") {
      return this.view(args[1], this.record(args[1]));
    }
    if (cmd === "update") {
      const rec = this.record(args[1]);
      if (this.held > 0) {
        this.held -= 1;
        return { error: { code: "write_held", message: "held", reason: "held" } };
      }
      const expected = this.flag(args, "--if-revision");
      if (this.conflicts > 0) {
        this.conflicts -= 1;
        rec.revision = this.nextRevision();
      }
      if (expected !== undefined && expected !== rec.revision) {
        return {
          error: { code: "conflict", message: "changed", reason: "revision" },
        };
      }
      Object.assign(rec.frontmatter, JSON.parse(this.flag(args, "--fields") ?? "{}"));
      const body = this.flag(args, "--body");
      if (body !== undefined) rec.body = body;
      rec.revision = this.nextRevision();
      return this.ok({ path: args[1], revision: rec.revision });
    }
    if (cmd === "query") {
      const where = this.flag(args, "--where") ?? "";
      const byId = where.match(/^firstmate_id == "(.+)"$/);
      const records = [...this.records.entries()]
        .filter(([, rec]) =>
          byId
            ? rec.frontmatter.firstmate_id === byId[1]
            : rec.frontmatter.firstmate_id != null,
        )
        .map(([path, rec]) => this.view(path, rec));
      return { complete: true, has_more: false, records };
    }
    if (cmd === "tasks") {
      const path = args[2];
      const rec = this.record(path);
      if (this.failNext === sub) {
        this.failNext = undefined;
        return { ok: false, error: "daemon_gone", message: "connection reset" };
      }
      if (this.held > 0) {
        this.held -= 1;
        return { ok: false, error: "write_held", message: "held" };
      }
      if (sub === "promote") {
        const tags = rec.frontmatter.tags as string[];
        if (!tags.includes("task")) tags.push("task");
        rec.frontmatter.status = "backlog";
        rec.frontmatter.projects = [`[[${this.flag(args, "--projeto")}]]`];
      } else if (sub === "start") {
        // Like the real timer: a person with an open entry is left as is.
        if (!rec.timerOpen) {
          rec.timerOpen = true;
          rec.frontmatter.status = "em-andamento";
        }
      } else if (sub === "stop") {
        rec.timerOpen = false;
        rec.frontmatter.status = this.flag(args, "--status");
      } else if (sub === "set-status") {
        rec.frontmatter.status = this.flag(args, "--status");
      } else if (sub === "block" || sub === "unblock") {
        const by = `[[${this.flag(args, "--by")}]]`;
        const list = (rec.frontmatter.blockedBy as string[] | undefined) ?? [];
        rec.frontmatter.blockedBy =
          sub === "block" ? [...new Set([...list, by])] : list.filter((b) => b !== by);
      } else {
        throw new Error(`fake mdbase: unknown tasks ${sub}`);
      }
      rec.revision = this.nextRevision();
      return this.ok({ path, revision: rec.revision, changed: true });
    }
    throw new Error(`fake mdbase: unknown command ${cmd}`);
  }
}
