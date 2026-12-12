import type { MdbaseConfig } from "../config.js";
import { AxiError } from "../errors.js";
import type {
  Dep,
  Hold,
  State,
  Task,
  TaskInput,
  TaskLink,
  TaskPatch,
  TaskQuery,
  TaskUpdateChange,
  TaskUpdateResult,
  TransitionOpts,
} from "../model.js";
import type { Capabilities, Store } from "../store.js";
import { MdbaseCli, MdbaseError } from "./mdbase-cli.js";

const ITEMS = "13-engenharia/ops/items";
const SUMMARY = "## Summary";
const LINKS = "## Links";
const ARCHIVE = "## Archive";
/** mdbase error codes that mean "read the note again and retry once". */
const RETRYABLE = new Set(["conflict", "write_held"]);

/** What firstmate keeps about a task that has no column in the ops note. */
interface FirstmateField {
  kind?: string;
  repo?: string;
  links: TaskLink[];
  deps: Dep[];
  hold?: Hold;
  priority?: number;
  meta?: Record<string, unknown>;
  created?: string;
  closed?: string;
  /** Bodies replaced with `archiveBody`, oldest first. */
  archive?: string[];
}

interface MdbaseRecord {
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
  revision: string;
}

/** "skills" -> "<org>/skills"; an owner/name stays as is; no repo stays absent. */
export function opsRepo(repo: string | undefined, org: string): string | undefined {
  if (repo === undefined || repo === "") return undefined;
  return repo.includes("/") ? repo : `${org}/${repo}`;
}

/** Where the ops note of a firstmate task lives inside the collection. */
export function notePath(id: string, repo: string | undefined, org: string): string {
  const full = opsRepo(repo, org);
  const folder = full ? full.replace("/", "-").toLowerCase() : "firstmate";
  return `${ITEMS}/${folder}/task-${id}.md`;
}

/** TaskNotes status -> the three tasks-axi states. */
export function stateFromStatus(status: string | undefined): State {
  if (status === "em-andamento") return "in_flight";
  if (status === "concluido" || status === "cancelado") return "done";
  return "queued";
}

function renderBody(
  body: string | undefined,
  links: TaskLink[],
  archive: string[] = [],
): string {
  let out = `${SUMMARY}\n\n${body ?? ""}\n`;
  if (links.length > 0) {
    out += `\n${LINKS}\n\n${links.map((l) => `- ${l.kind}: ${l.url}`).join("\n")}\n`;
  }
  if (archive.length > 0) {
    out += `\n${ARCHIVE}\n\n${archive.join("\n\n---\n\n")}\n`;
  }
  return out;
}

function parseBody(text: string): string | undefined {
  const start = text.indexOf(`${SUMMARY}\n\n`);
  if (start === -1) return text.trim() === "" ? undefined : text.trim();
  const rest = text.slice(start + SUMMARY.length + 2);
  const ends = [`\n${LINKS}\n`, `\n${ARCHIVE}\n`]
    .map((marker) => rest.indexOf(marker))
    .filter((i) => i !== -1);
  const end = ends.length === 0 ? -1 : Math.min(...ends);
  const body = (end === -1 ? rest : rest.slice(0, end)).replace(/\n+$/, "");
  return body === "" ? undefined : body;
}

function extraOf(rec: MdbaseRecord): FirstmateField {
  return (rec.frontmatter.firstmate ?? { links: [], deps: [] }) as FirstmateField;
}

function isPromoted(rec: MdbaseRecord): boolean {
  const tags = rec.frontmatter.tags;
  return Array.isArray(tags) && tags.includes("task") && rec.frontmatter.status !== undefined;
}

function retryable(error: unknown): boolean {
  return error instanceof MdbaseError && RETRYABLE.has(error.mdbaseCode);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * A tasks-axi backend that keeps each firstmate task as an ops note of the
 * Madame Labs mdbase collection (`13-engenharia/ops/items/<repo-slug>/`),
 * promoted to a TaskNotes task with its own timer. Status, timer and project
 * change only through `mdbase tasks`; other fields through `mdbase update`.
 */
export class MdbaseStore implements Store {
  private readonly cli: MdbaseCli;

  constructor(
    private readonly config: MdbaseConfig,
    cli?: MdbaseCli,
  ) {
    this.cli = cli ?? new MdbaseCli(config);
  }

  capabilities(): Capabilities {
    return {
      backend: "mdbase",
      deps: true,
      prune: false,
      comments: false,
      fullTextSearch: false,
      realtimeSync: false,
      customStates: false,
      serverMintsIds: false,
      publicFollowups: false,
    };
  }

  // -- reading ---------------------------------------------------------------

  private find(id: string): MdbaseRecord | null {
    const out = this.cli.call<{ records: MdbaseRecord[] }>([
      "query",
      "--types",
      "ops",
      "--where",
      `firstmate_id == "${id}"`,
      "--include-body",
    ]);
    return out.records[0] ?? null;
  }

  private all(): MdbaseRecord[] {
    return this.cli.call<{ records: MdbaseRecord[] }>([
      "query",
      "--types",
      "ops",
      "--where",
      "firstmate_id != null",
      "--include-body",
    ]).records;
  }

  private toTask(rec: MdbaseRecord): Task {
    const fm = rec.frontmatter;
    const extra = (fm.firstmate ?? { links: [], deps: [] }) as FirstmateField;
    const status = fm.status as string | undefined;
    const task: Task = {
      id: String(fm.firstmate_id),
      title: String(fm.title ?? ""),
      state: stateFromStatus(status),
      links: extra.links ?? [],
      deps: extra.deps ?? [],
    };
    const body = parseBody(rec.body);
    if (body !== undefined) task.body = body;
    if (extra.kind !== undefined) task.kind = extra.kind;
    if (extra.repo !== undefined) task.repo = extra.repo;
    if (extra.hold !== undefined) task.hold = extra.hold;
    if (extra.priority !== undefined) task.priority = extra.priority;
    if (extra.meta !== undefined) task.meta = extra.meta;
    if (extra.created !== undefined) task.created = extra.created;
    if (extra.closed !== undefined) task.closed = extra.closed;
    return task;
  }

  async get(id: string): Promise<Task | null> {
    const rec = this.find(id);
    return rec ? this.toTask(rec) : null;
  }

  async list(query: TaskQuery): Promise<{ items: Task[]; total: number }> {
    const items = this.all()
      .map((rec) => this.toTask(rec))
      .filter((t) => query.state === undefined || t.state === query.state)
      .filter((t) => query.repo === undefined || t.repo === query.repo)
      .filter((t) => query.kind === undefined || t.kind === query.kind);
    const total = items.length;
    return { items: query.limit === undefined ? items : items.slice(0, query.limit), total };
  }

  // -- creating --------------------------------------------------------------

  async create(input: TaskInput): Promise<Task> {
    const repo = opsRepo(input.repo, this.config.org);
    const path = notePath(input.id, input.repo, this.config.org);
    const existing = this.find(input.id);
    if (existing && isPromoted(existing)) {
      throw new AxiError(`Task "${input.id}" already exists`, "CONFLICT");
    }

    const extra: FirstmateField = {
      links: input.links ?? [],
      deps: input.deps ?? [],
      created: input.created ?? today(),
    };
    if (input.kind !== undefined) extra.kind = input.kind;
    if (input.repo !== undefined) extra.repo = input.repo;
    if (input.hold !== undefined) extra.hold = input.hold;
    if (input.priority !== undefined) extra.priority = input.priority;
    if (input.meta !== undefined) extra.meta = input.meta;
    if (input.closed !== undefined) extra.closed = input.closed;
    const fields: Record<string, unknown> = {
      title: input.title,
      firstmate_id: input.id,
      firstmate: extra,
    };
    if (repo !== undefined) fields.repo = repo;
    const body = renderBody(input.body, extra.links);

    const detached = existing ? undefined : this.readPath(path);
    if (existing) {
      // A previous create wrote the note but stopped before the promotion:
      // finish it instead of reporting the retry as a duplicate.
      this.promote(existing.path);
    } else if (detached && detached.frontmatter.firstmate_removed_id === input.id) {
      // The id was removed and comes back: reattach the same note.
      this.cli.call([
        "update",
        path,
        "--if-revision",
        detached.revision,
        "--fields",
        JSON.stringify({ ...fields, firstmate_removed_id: null }),
        "--body",
        body,
      ]);
      this.tasks("stop", path, "--status", "to-do");
    } else {
      try {
        this.cli.call([
          "create",
          "--path",
          path,
          "--fields",
          JSON.stringify({
            ops_id: `local:${repo ?? "firstmate"}:task:${input.id}`,
            provider: "local",
            kind: "task",
            key: path,
            external_ref: path,
            sync_state: "clean",
            tags: ["ops"],
            ...fields,
          }),
          "--body",
          body,
        ]);
      } catch (error) {
        if (error instanceof MdbaseError && error.mdbaseCode === "exists") {
          throw new AxiError(
            `A note already exists at ${path} for another task`,
            "CONFLICT",
          );
        }
        throw error;
      }
      this.promote(path);
    }

    const target = existing?.path ?? path;
    const state = input.state ?? "queued";
    if (state === "in_flight") this.tasks("start", target);
    if (state === "done") this.tasks("stop", target, "--status", "concluido");
    if (state === "queued" && input.hold) this.tasks("set-status", target, "--status", "pausa");

    const created = await this.get(input.id);
    if (!created) {
      throw new AxiError(`Task "${input.id}" was written but cannot be read back`, "BACKEND_ERROR");
    }
    return created;
  }

  private promote(path: string): void {
    this.cli.call([
      "tasks",
      "promote",
      path,
      "--responsavel",
      this.config.responsavel,
      "--marca",
      this.config.marca,
      "--projeto",
      this.config.projeto,
    ]);
  }

  /** The note at this path, or undefined when there is none. */
  private readPath(path: string): MdbaseRecord | undefined {
    try {
      return this.cli.call<MdbaseRecord>(["read", path]);
    } catch (error) {
      if (error instanceof MdbaseError) return undefined;
      throw error;
    }
  }

  /** A `mdbase tasks` verb, retried once when the note is held or changed. */
  private tasks(verb: string, path: string, ...rest: string[]): void {
    const args = ["tasks", verb, path, ...rest];
    if (verb === "start" || verb === "stop") {
      args.push("--responsavel", this.config.responsavel);
    }
    try {
      this.cli.call(args);
    } catch (error) {
      if (!retryable(error)) throw error;
      try {
        this.cli.call(args);
      } catch (again) {
        if (!retryable(again)) throw again;
        throw new AxiError(
          `mdbase tasks ${verb} could not write ${path}: the note is held or changing`,
          "CONFLICT",
          ["Retry in a moment; check `mdbase status` for a held note"],
        );
      }
    }
  }

  // -- changing --------------------------------------------------------------

  private require(id: string): MdbaseRecord {
    const rec = this.find(id);
    if (!rec) throw new AxiError(`Task "${id}" not found`, "NOT_FOUND");
    return rec;
  }

  /**
   * Write fields and body of a note at the revision it was read at. A stale
   * revision or a held note is read again and retried once; a second failure
   * is CONFLICT. `change` gets the task and its archived bodies.
   */
  private write(
    id: string,
    change: (
      task: Task,
      archive: string[],
    ) => { fields: Record<string, unknown>; body?: string } | null,
  ): Task | null {
    for (let attempt = 0; attempt < 2; attempt++) {
      const rec = this.require(id);
      const next = change(this.toTask(rec), [...(extraOf(rec).archive ?? [])]);
      if (next === null) return null;
      const args = ["update", rec.path, "--if-revision", rec.revision];
      args.push("--fields", JSON.stringify(next.fields));
      if (next.body !== undefined) args.push("--body", next.body);
      try {
        this.cli.call(args);
        return this.toTask(this.require(id));
      } catch (error) {
        if (retryable(error) && attempt === 0) continue;
        if (retryable(error)) {
          throw new AxiError(
            `Task "${id}" changed while it was being written`,
            "CONFLICT",
            ["Read the task again and retry"],
          );
        }
        throw error;
      }
    }
    throw new AxiError(`Task "${id}" could not be written`, "CONFLICT");
  }

  private fieldsOf(
    task: Task,
    archive: string[],
  ): { fields: Record<string, unknown>; body: string } {
    const extra: FirstmateField = { links: task.links, deps: task.deps };
    if (archive.length > 0) extra.archive = archive;
    if (task.kind !== undefined) extra.kind = task.kind;
    if (task.repo !== undefined) extra.repo = task.repo;
    if (task.hold !== undefined) extra.hold = task.hold;
    if (task.priority !== undefined) extra.priority = task.priority;
    if (task.meta !== undefined) extra.meta = task.meta;
    if (task.created !== undefined) extra.created = task.created;
    if (task.closed !== undefined) extra.closed = task.closed;
    const fields: Record<string, unknown> = { title: task.title, firstmate: extra };
    const repo = opsRepo(task.repo, this.config.org);
    if (repo !== undefined) fields.repo = repo;
    return { fields, body: renderBody(task.body, task.links, archive) };
  }

  async update(id: string, patch: TaskPatch): Promise<TaskUpdateResult> {
    const changed: TaskUpdateChange[] = [];
    let holdChange: "set" | "clear" | undefined;
    let stateBefore: State = "queued";
    const written = this.write(id, (task, archive) => {
      changed.length = 0;
      holdChange = undefined;
      stateBefore = task.state;
      const mark = (field: TaskUpdateChange) => {
        if (!changed.includes(field)) changed.push(field);
      };
      if (patch.title !== undefined && patch.title !== task.title) {
        task.title = patch.title;
        mark("title");
      }
      if (patch.body !== undefined && (patch.body || undefined) !== task.body) {
        if (patch.archiveBody && task.body !== undefined) {
          archive.push(task.body);
          mark("archive");
        }
        task.body = patch.body || undefined;
        mark("body");
      }
      for (const line of patch.addBodyLines ?? []) {
        const lines = task.body?.split("\n") ?? [];
        if (line !== "" && !lines.includes(line)) {
          task.body = task.body ? `${task.body}\n${line}` : line;
          mark("body");
        }
      }
      if (patch.repo !== undefined && patch.repo !== task.repo) {
        task.repo = patch.repo;
        mark("repo");
      }
      if (patch.kind !== undefined && patch.kind !== task.kind) {
        task.kind = patch.kind;
        mark("kind");
      }
      for (const link of patch.addLinks ?? []) {
        if (!task.links.some((l) => l.kind === link.kind && l.url === link.url)) {
          task.links = [...task.links, link];
          mark("links");
        }
      }
      if (patch.priority !== undefined && patch.priority !== task.priority) {
        task.priority = patch.priority;
        mark("priority");
      }
      if (patch.meta !== undefined) {
        const meta = { ...(task.meta ?? {}), ...patch.meta };
        if (JSON.stringify(meta) !== JSON.stringify(task.meta ?? {})) {
          task.meta = meta;
          mark("meta");
        }
      }
      if (patch.hold !== undefined) {
        const before = JSON.stringify(task.hold ?? null);
        const after = JSON.stringify(patch.hold);
        if (before !== after) {
          if (patch.hold === null) delete task.hold;
          else task.hold = patch.hold;
          holdChange = patch.hold === null ? "clear" : "set";
          mark("hold");
        }
      }
      return changed.length === 0 ? null : this.fieldsOf(task, archive);
    });

    // A hold only parks queued work (pausa); an item in flight keeps its
    // status and timer, as in the markdown backend where hold is a tag.
    const path = this.require(id).path;
    if (stateBefore === "queued" && holdChange === "set") {
      this.tasks("set-status", path, "--status", "pausa");
    }
    if (stateBefore === "queued" && holdChange === "clear") {
      this.tasks("set-status", path, "--status", "to-do");
    }
    const task = written === null ? this.toTask(this.require(id)) : await this.get(id);
    return { task: task as Task, changed: [...changed] };
  }

  async transition(id: string, to: State, opts: TransitionOpts = {}): Promise<Task> {
    const date = opts.date ?? today();
    this.write(id, (task, archive) => {
      const links = [...task.links];
      if (opts.pr !== undefined) links.push({ kind: "pr", url: opts.pr });
      if (opts.report !== undefined) links.push({ kind: "report", url: opts.report });
      task.links = links;
      if (opts.note) task.body = task.body ? `${task.body}\n${opts.note}` : opts.note;
      if (to === "done") task.closed = date;
      else delete task.closed;
      if (to === "in_flight" && !task.created) task.created = date;
      return this.fieldsOf(task, archive);
    });

    const path = this.require(id).path;
    if (to === "in_flight") this.tasks("start", path);
    if (to === "done") this.tasks("stop", path, "--status", "concluido");
    // Reopening closes the timer too: set-status alone would leave it running,
    // and a later start would then be a no-op.
    if (to === "queued") this.tasks("stop", path, "--status", "to-do");
    return this.toTask(this.require(id));
  }

  async remove(id: string): Promise<Task> {
    const rec = this.require(id);
    const task = this.toTask(rec);
    // Finished work stays concluido; only open work is cancelled.
    if (task.state !== "done") this.tasks("stop", rec.path, "--status", "cancelado");
    // Detach the note from firstmate (it stays in the collection as a
    // cancelled task); written directly because the note can no longer be
    // found by its firstmate id afterwards.
    const fresh = this.require(id);
    this.cli.call([
      "update",
      fresh.path,
      "--if-revision",
      fresh.revision,
      "--fields",
      JSON.stringify({ firstmate_id: null, firstmate_removed_id: id }),
    ]);
    return task;
  }

  private changeDep(id: string, dep: Dep, add: boolean): boolean {
    const rec = this.require(id);
    const task = this.toTask(rec);
    const has = task.deps.some((d) => d.type === dep.type && d.id === dep.id);
    if (has === add) return false;
    if (dep.type === "blocked-by") {
      const blocker = this.require(dep.id);
      this.tasks(add ? "block" : "unblock", rec.path, "--by", blocker.path);
    }
    this.write(id, (current, archive) => {
      current.deps = add
        ? [...current.deps, dep]
        : current.deps.filter((d) => !(d.type === dep.type && d.id === dep.id));
      return this.fieldsOf(current, archive);
    });
    return true;
  }

  async addDep(id: string, dep: Dep): Promise<boolean> {
    return this.changeDep(id, dep, true);
  }

  async removeDep(id: string, dep: Dep): Promise<boolean> {
    return this.changeDep(id, dep, false);
  }

  async updatePublicFollowup(): Promise<Task> {
    throw new AxiError(
      "The mdbase backend does not support public follow-ups",
      "UNSUPPORTED",
      ["Keep Relay off for a home whose backlog lives in mdbase"],
    );
  }
}
