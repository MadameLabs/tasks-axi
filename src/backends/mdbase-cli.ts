import { spawnSync } from "node:child_process";
import type { MdbaseConfig } from "../config.js";
import { AxiError } from "../errors.js";

/** Runs the mdbase executable with these arguments and reports what it printed. */
export type MdbaseRunner = (args: string[]) => {
  status: number;
  stdout: string;
  stderr: string;
};

/** An mdbase failure that carries mdbase's own error code (`write_held`, ...). */
export class MdbaseError extends AxiError {
  constructor(
    message: string,
    readonly mdbaseCode: string,
  ) {
    super(message, "BACKEND_ERROR", [
      "Read the note with `mdbase read <path> --json` and retry",
    ]);
  }
}

const DAEMON_HINT =
  "Restart the mdbase daemon: `systemctl --user restart mdbase-next-daemon`";

function unavailable(detail: string): AxiError {
  return new AxiError(`mdbase is unavailable: ${detail}`, "BACKEND_UNAVAILABLE", [
    DAEMON_HINT,
  ]);
}

/**
 * Calls the mdbase CLI against one collection. Every call carries
 * `-C <root> --json --yes`; the `{"ok":true,"result":...}` envelope is
 * unwrapped, and a bare JSON answer (as `query` prints) is returned as is.
 */
export class MdbaseCli {
  private readonly run: MdbaseRunner;

  constructor(
    private readonly config: MdbaseConfig,
    run?: MdbaseRunner,
  ) {
    this.run =
      run ??
      ((args) => {
        const out = spawnSync(config.bin, args, { encoding: "utf8" });
        if (out.error) throw out.error;
        return {
          status: out.status ?? 1,
          stdout: out.stdout ?? "",
          stderr: out.stderr ?? "",
        };
      });
  }

  call<T>(args: string[]): T {
    let out: ReturnType<MdbaseRunner>;
    try {
      out = this.run([...args, "-C", this.config.root, "--json", "--yes"]);
    } catch (error) {
      throw unavailable((error as Error).message);
    }

    let parsed: unknown;
    try {
      parsed = out.stdout.trim() === "" ? undefined : JSON.parse(out.stdout);
    } catch {
      parsed = undefined;
    }

    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      const envelope = parsed as {
        ok: boolean;
        result?: T;
        error?: string;
        message?: string;
      };
      if (envelope.ok) return envelope.result as T;
      const code = envelope.error ?? "unknown";
      if (/still opening/i.test(envelope.message ?? "")) {
        throw unavailable(envelope.message ?? code);
      }
      throw new MdbaseError(
        `mdbase ${args.slice(0, 2).join(" ")} failed: ${code}: ${envelope.message ?? ""}`.trim(),
        code,
      );
    }

    if (
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as { error: unknown }).error === "object"
    ) {
      const { code = "unknown", message = "", reason } = (
        parsed as { error: { code?: string; message?: string; reason?: string } }
      ).error;
      if (/still opening/i.test(message)) throw unavailable(message);
      throw new MdbaseError(
        `mdbase ${args.slice(0, 2).join(" ")} failed: ${code}${reason ? `/${reason}` : ""}: ${message}`,
        code,
      );
    }

    if (out.status !== 0 || parsed === undefined) {
      const detail = (out.stderr || out.stdout).trim() || `exit ${out.status}`;
      if (/still opening|connect|daemon|socket/i.test(detail)) {
        throw unavailable(detail);
      }
      throw new MdbaseError(
        `mdbase ${args.slice(0, 2).join(" ")} failed: ${detail}`,
        "unknown",
      );
    }
    return parsed as T;
  }
}
