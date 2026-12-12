import { beforeEach, describe, expect, it } from "vitest";
import { MdbaseCli } from "../../src/backends/mdbase-cli.js";
import {
  MdbaseStore,
  notePath,
  opsRepo,
  stateFromStatus,
} from "../../src/backends/mdbase.js";
import { AxiError } from "../../src/errors.js";
import { FakeMdbase, MDBASE_CONFIG } from "../helpers-mdbase.js";

let fake: FakeMdbase;
let store: MdbaseStore;
beforeEach(() => {
  fake = new FakeMdbase();
  store = new MdbaseStore(MDBASE_CONFIG, new MdbaseCli(MDBASE_CONFIG, fake.runner));
});

const SKILLS_PATH = "13-engenharia/ops/items/madamelabs-skills/task-skills-a7.md";

describe("mapping helpers", () => {
  it("opsRepo prefixes a bare name with the org", () => {
    expect(opsRepo("skills", "MadameLabs")).toBe("MadameLabs/skills");
    expect(opsRepo("kunchenguid/firstmate", "MadameLabs")).toBe("kunchenguid/firstmate");
    expect(opsRepo(undefined, "MadameLabs")).toBeUndefined();
  });

  it("notePath puts a repo item under its slug and a bare item under firstmate", () => {
    expect(notePath("skills-a7", "skills", "MadameLabs")).toBe(SKILLS_PATH);
    expect(notePath("hold-x1", undefined, "MadameLabs")).toBe(
      "13-engenharia/ops/items/firstmate/task-hold-x1.md",
    );
  });

  it("stateFromStatus maps TaskNotes statuses to the three states", () => {
    expect(stateFromStatus("backlog")).toBe("queued");
    expect(stateFromStatus("to-do")).toBe("queued");
    expect(stateFromStatus("pausa")).toBe("queued");
    expect(stateFromStatus("em-andamento")).toBe("in_flight");
    expect(stateFromStatus("concluido")).toBe("done");
    expect(stateFromStatus("cancelado")).toBe("done");
  });
});

describe("MdbaseStore create and read", () => {
  it("create writes an ops note and promotes it", async () => {
    await store.create({ id: "skills-a7", title: "Ajustar roteamento", repo: "skills" });
    const rec = fake.records.get(SKILLS_PATH);
    expect(rec?.frontmatter).toMatchObject({
      provider: "local",
      kind: "task",
      repo: "MadameLabs/skills",
      ops_id: "local:MadameLabs/skills:task:skills-a7",
      firstmate_id: "skills-a7",
      title: "Ajustar roteamento",
    });
    const promote = fake.callsOf("tasks", "promote")[0];
    expect(promote).toContain(SKILLS_PATH);
    expect(promote).toEqual(
      expect.arrayContaining(["--projeto", "frota-de-agentes-no-herdr", "--marca", "Madame_Labs"]),
    );
  });

  it("create in_flight starts the timer", async () => {
    await store.create({ id: "skills-b2", title: "Já em andamento", repo: "skills", state: "in_flight" });
    const start = fake.callsOf("tasks", "start")[0];
    expect(start).toEqual(expect.arrayContaining(["--responsavel", "arthur"]));
    expect((await store.get("skills-b2"))?.state).toBe("in_flight");
  });

  it("create with an existing id is a CONFLICT and makes no second note", async () => {
    await store.create({ id: "skills-a7", title: "Primeira", repo: "skills" });
    await expect(
      store.create({ id: "skills-a7", title: "Repetida", repo: "skills" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect([...fake.records.keys()].filter((p) => p.includes("skills-a7"))).toHaveLength(1);
  });

  it("item without repo goes to items/firstmate and is listed", async () => {
    await store.create({ id: "hold-x1", title: "Decisão do capitão" });
    const rec = fake.records.get("13-engenharia/ops/items/firstmate/task-hold-x1.md");
    expect(rec).toBeDefined();
    expect(rec?.frontmatter.repo).toBeUndefined();
    const { items } = await store.list({});
    expect(items.map((t) => t.id)).toContain("hold-x1");
  });

  it("get round-trips title, body, links, priority and meta", async () => {
    await store.create({
      id: "skills-c3",
      title: "Com tudo",
      repo: "skills",
      body: "Notas do trabalho.\nSegunda linha.",
      links: [{ kind: "pr", url: "https://github.com/MadameLabs/skills/pull/9" }],
      priority: 2,
      meta: { harness: "agy" },
    });
    const task = await store.get("skills-c3");
    expect(task).toMatchObject({
      id: "skills-c3",
      title: "Com tudo",
      state: "queued",
      repo: "skills",
      body: "Notas do trabalho.\nSegunda linha.",
      links: [{ kind: "pr", url: "https://github.com/MadameLabs/skills/pull/9" }],
      priority: 2,
      meta: { harness: "agy" },
    });
  });

  it("get of an unknown id is null", async () => {
    expect(await store.get("nada-z9")).toBeNull();
  });

  it("list filters by state and repo", async () => {
    await store.create({ id: "skills-q1", title: "Na fila", repo: "skills" });
    await store.create({ id: "skills-f1", title: "Rodando", repo: "skills", state: "in_flight" });
    await store.create({ id: "site-q1", title: "Outro repo", repo: "madamelabs-site" });
    const queued = await store.list({ state: "queued" });
    expect(queued.items.map((t) => t.id).sort()).toEqual(["site-q1", "skills-q1"]);
    expect(queued.total).toBe(2);
    const skills = await store.list({ repo: "skills" });
    expect(skills.items.map((t) => t.id).sort()).toEqual(["skills-f1", "skills-q1"]);
  });

  it("capabilities describe the mdbase backend", () => {
    expect(store.capabilities()).toMatchObject({
      backend: "mdbase",
      deps: true,
      prune: false,
      publicFollowups: false,
      serverMintsIds: false,
    });
  });

  it("an unavailable mdbase surfaces as BACKEND_UNAVAILABLE", async () => {
    const down = new MdbaseStore(
      MDBASE_CONFIG,
      new MdbaseCli(MDBASE_CONFIG, () => ({
        status: 1,
        stdout: "",
        stderr: "collection still opening",
      })),
    );
    const error = await down.get("x-1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AxiError);
    expect((error as AxiError).code).toBe("BACKEND_UNAVAILABLE");
  });
});

describe("MdbaseStore changes", () => {
  const pathOf = (id: string) => `13-engenharia/ops/items/madamelabs-skills/task-${id}.md`;

  it("transition to done stops the timer in a separate call after the body write", async () => {
    await store.create({ id: "skills-d1", title: "Fazer", repo: "skills", state: "in_flight" });
    fake.calls.length = 0;
    const done = await store.transition("skills-d1", "done", {
      pr: "https://github.com/MadameLabs/skills/pull/12",
      note: "Entregue.",
    });
    const kinds = fake.calls.map((c) => c.slice(0, 2).join(" "));
    const writeAt = kinds.lastIndexOf("update " + pathOf("skills-d1"));
    const stopAt = kinds.indexOf("tasks stop");
    expect(writeAt).toBeGreaterThan(-1);
    expect(stopAt).toBeGreaterThan(writeAt);
    expect(fake.callsOf("tasks", "stop")[0]).toEqual(
      expect.arrayContaining(["--status", "concluido", "--responsavel", "arthur"]),
    );
    expect(done.state).toBe("done");
    expect(done.links).toContainEqual({
      kind: "pr",
      url: "https://github.com/MadameLabs/skills/pull/12",
    });
    expect(done.body).toContain("Entregue.");
    expect(done.closed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("done without an open timer still closes as concluido", async () => {
    await store.create({ id: "skills-d2", title: "Nunca iniciado", repo: "skills" });
    const done = await store.transition("skills-d2", "done");
    expect(done.state).toBe("done");
    expect(fake.records.get(pathOf("skills-d2"))?.frontmatter.status).toBe("concluido");
  });

  it("transition to in_flight starts the timer and back to queued sets to-do", async () => {
    await store.create({ id: "skills-d3", title: "Ida e volta", repo: "skills" });
    expect((await store.transition("skills-d3", "in_flight")).state).toBe("in_flight");
    expect(fake.records.get(pathOf("skills-d3"))?.timerOpen).toBe(true);
    expect((await store.transition("skills-d3", "queued")).state).toBe("queued");
    expect(fake.records.get(pathOf("skills-d3"))?.frontmatter.status).toBe("to-do");
  });

  it("update retries once on revision conflict", async () => {
    await store.create({ id: "skills-u1", title: "Antes", repo: "skills" });
    fake.conflicts = 1;
    const result = await store.update("skills-u1", { title: "Depois" });
    expect(result.changed).toEqual(["title"]);
    expect((await store.get("skills-u1"))?.title).toBe("Depois");
  });

  it("update gives CONFLICT after a second revision conflict", async () => {
    await store.create({ id: "skills-u2", title: "Antes", repo: "skills" });
    fake.conflicts = 2;
    await expect(store.update("skills-u2", { title: "Depois" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("update is idempotent", async () => {
    await store.create({ id: "skills-u3", title: "Igual", repo: "skills" });
    const patch = { title: "Novo", addBodyLines: ["linha"], priority: 1 };
    expect((await store.update("skills-u3", patch)).changed.sort()).toEqual([
      "body",
      "priority",
      "title",
    ]);
    expect((await store.update("skills-u3", patch)).changed).toEqual([]);
  });

  it("hold sets pausa and clearing it sets to-do", async () => {
    await store.create({ id: "skills-h1", title: "Esperando", repo: "skills" });
    await store.update("skills-h1", { hold: { reason: "decisão do Arthur", kind: "captain" } });
    expect(fake.records.get(pathOf("skills-h1"))?.frontmatter.status).toBe("pausa");
    expect((await store.get("skills-h1"))?.hold?.reason).toBe("decisão do Arthur");
    await store.update("skills-h1", { hold: null });
    expect(fake.records.get(pathOf("skills-h1"))?.frontmatter.status).toBe("to-do");
    expect((await store.get("skills-h1"))?.hold).toBeUndefined();
  });

  it("addDep blocked-by calls tasks block with both paths", async () => {
    await store.create({ id: "skills-b1", title: "Bloqueador", repo: "skills" });
    await store.create({ id: "skills-b2", title: "Bloqueado", repo: "skills" });
    expect(await store.addDep("skills-b2", { type: "blocked-by", id: "skills-b1" })).toBe(true);
    expect(fake.callsOf("tasks", "block")[0]).toEqual(
      expect.arrayContaining([pathOf("skills-b2"), "--by", pathOf("skills-b1")]),
    );
    expect((await store.get("skills-b2"))?.deps).toEqual([
      { type: "blocked-by", id: "skills-b1" },
    ]);
    expect(await store.addDep("skills-b2", { type: "blocked-by", id: "skills-b1" })).toBe(false);
    expect(await store.removeDep("skills-b2", { type: "blocked-by", id: "skills-b1" })).toBe(true);
    expect(fake.callsOf("tasks", "unblock")).toHaveLength(1);
    expect((await store.get("skills-b2"))?.deps).toEqual([]);
  });

  it("remove cancels and keeps the note", async () => {
    await store.create({ id: "skills-r1", title: "Abandonar", repo: "skills", state: "in_flight" });
    const removed = await store.remove("skills-r1");
    expect(removed.id).toBe("skills-r1");
    const rec = fake.records.get(pathOf("skills-r1"));
    expect(rec?.frontmatter.status).toBe("cancelado");
    expect(rec?.timerOpen).toBe(false);
    expect(await store.get("skills-r1")).toBeNull();
  });

  it("changes to an unknown id are NOT_FOUND", async () => {
    await expect(store.transition("nada-z9", "done")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(store.update("nada-z9", { title: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
