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
