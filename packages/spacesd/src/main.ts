import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SpacesDaemon } from "./server/daemon";

function resolveSpacesBinary(): string | null {
  const explicit = process.env.SPACES_BIN?.trim();
  if (explicit && existsSync(explicit)) {
    return explicit;
  }
  const repoRoot = path.resolve(import.meta.dir, "../../..");
  const candidates = [
    path.join(repoRoot, "target", "release", "spaces"),
    path.join(repoRoot, "spaces"),
    path.join(repoRoot, "target", "debug", "spaces"),
    path.join(os.homedir(), ".local", "bin", "spaces"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return cand;
    }
  }
  return Bun.which("spaces");
}

export function runSpacesDaemonMain(): void {
  const spacesDir =
    process.env.SPACES_DIR?.trim() || path.join(os.homedir(), ".spaces");
  const daemon = new SpacesDaemon({ spacesDir, enableDaemonWatchers: true });
  const endpoint = daemon.start();
  console.log(
    JSON.stringify({
      event: "spacesd_started",
      pid: endpoint.pid,
      boot_id: endpoint.boot_id,
      socket: endpoint.socket,
    }),
  );

  let shuttingDown = false;
  let ptyHostProc: ReturnType<typeof Bun.spawn> | null = null;
  let respawnTimer: ReturnType<typeof setTimeout> | null = null;

  const spawnPtyHost = (): void => {
    if (shuttingDown) {
      return;
    }
    const spacesBin = resolveSpacesBinary();
    if (!spacesBin) {
      console.error(
        JSON.stringify({
          event: "pty_host_missing_binary",
          message: "could not locate spaces binary for __pty-host",
        }),
      );
      return;
    }
    const hostEnv: Record<string, string | undefined> = {
      ...process.env,
      SPACES_DIR: spacesDir,
    };
    const inheritedTerm = hostEnv.TERM?.trim() ?? "";
    if (!inheritedTerm || inheritedTerm.toLowerCase() === "dumb") {
      delete hostEnv.TERM;
    }
    const proc = Bun.spawn([spacesBin, "--spaces-dir", spacesDir, "__pty-host"], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      env: hostEnv,
    });
    ptyHostProc = proc;
    console.log(
      JSON.stringify({
        event: "pty_host_started",
        pid: proc.pid,
        bin: spacesBin,
      }),
    );
    void proc.exited.then((code) => {
      if (ptyHostProc === proc) {
        ptyHostProc = null;
      }
      if (shuttingDown) {
        return;
      }
      console.error(
        JSON.stringify({
          event: "pty_host_exited",
          code,
        }),
      );
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        spawnPtyHost();
      }, 500);
    });
  };

  spawnPtyHost();

  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
    if (ptyHostProc) {
      try {
        ptyHostProc.kill("SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      ptyHostProc = null;
    }
    void daemon.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  runSpacesDaemonMain();
}
