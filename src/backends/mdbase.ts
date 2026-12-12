import type { MdbaseConfig } from "../config.js";
import { AxiError } from "../errors.js";
import type {
  Dep,
  Hold,
  State,
  Task,
  TaskInput,
  TaskLink,
  TaskQuery,
  TaskUpdateResult,
} from "../model.js";
import type { Capabilities, Store } from "../store.js";
import { MdbaseCli } from "./mdbase-cli.js";

const ITEMS = "13-engenharia/ops/items";
const SUMMARY = "## Summary";
const LINKS = "## Links";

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

function renderBody(body: string | undefined, links: TaskLink[]): string {
  let out = `${SUMMARY}\n\n${body ?? ""}\n`;
  if (links.length > 0) {
    out += `\n${LINKS}\n\n${links.map((l) => `- ${l.kind}: ${l.url}`).join("\n")}\n`;
  }
  return out;
}

function parseBody(text: string): string | undefined {
  const start = text.indexOf(`${SUMMARY}\n\n`);
  if (start === -1) return text.trim() === "" ? undefined : text.trim();
  const rest = text.slice(start + SUMMARY.length + 2);
  const end = rest.indexOf(`\n${LINKS}\n`);
  const body = (end === -1 ? rest : rest.slice(0, end)).replace(/\n+$/, "");
  return body === "" ? undefined : body;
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
    if (this.find(input.id)) {
      throw new AxiError(`Task "${input.id}" already exists`, "CONFLICT");
    }
    const repo = opsRepo(input.repo, this.config.org);
    const path = notePath(input.id, input.repo, this.config.org);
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
      ops_id: `local:${repo ?? "firstmate"}:task:${input.id}`,
      provider: "local",
      kind: "task",
      key: path,
      external_ref: path,
      sync_state: "clean",
      title: input.title,
      tags: ["ops"],
      firstmate_id: input.id,
      firstmate: extra,
    };
    if (repo !== undefined) fields.repo = repo;

    this.cli.call([
      "create",
      "--path",
      path,
      "--fields",
      JSON.stringify(fields),
      "--body",
      renderBody(input.body, extra.links),
    ]);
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
    const state = input.state ?? "queued";
    if (state === "in_flight") this.tasks("start", path);
    if (state === "done") this.tasks("stop", path, "--status", "concluido");
    if (input.hold) this.tasks("set-status", path, "--status", "pausa");

    const created = await this.get(input.id);
    if (!created) {
      throw new AxiError(`Task "${input.id}" was written but cannot be read back`, "BACKEND_ERROR");
    }
    return created;
  }

  private tasks(verb: string, path: string, ...rest: string[]): void {
    const args = ["tasks", verb, path, ...rest];
    if (verb === "start" || verb === "stop") {
      args.push("--responsavel", this.config.responsavel);
    }
    this.cli.call(args);
  }

  // -- changing (Task 5) -----------------------------------------------------

  async update(): Promise<TaskUpdateResult> {
    throw new AxiError("update is not implemented yet", "UNSUPPORTED");
  }

  async remove(): Promise<Task> {
    throw new AxiError("remove is not implemented yet", "UNSUPPORTED");
  }

  async transition(): Promise<Task> {
    throw new AxiError("transition is not implemented yet", "UNSUPPORTED");
  }

  async addDep(): Promise<boolean> {
    throw new AxiError("addDep is not implemented yet", "UNSUPPORTED");
  }

  async removeDep(): Promise<boolean> {
    throw new AxiError("removeDep is not implemented yet", "UNSUPPORTED");
  }

  async updatePublicFollowup(): Promise<Task> {
    throw new AxiError(
      "The mdbase backend does not support public follow-ups",
      "UNSUPPORTED",
      ["Keep Relay off for a home whose backlog lives in mdbase"],
    );
  }
}
