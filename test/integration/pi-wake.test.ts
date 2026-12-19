import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executionTranscript, readSessionMessages, readSessionMessagesTail } from "../../src/lib/persistence.js";
import { createSessionRouteHandlers } from "../../src/app/http/session-routes.js";
import { closeDb, getDb } from "../../src/lib/db/connection.js";
import { runDbMaintenancePass } from "../../src/lib/db/maintenance.js";

test("opted-in Pi session spans workers but audit reads stay inside the requested attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-wake-"));
  try {
    const ids: Record<string, string> = {};
    const deadline = AbortSignal.timeout(50000);
    for (const key of ["A", "C", "D", "D2", "E", "F", "G", "H", "I", "J", "K", "L"]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--no-env-file", join(import.meta.dir, "../fixtures/pi-wake.ts"), root, key],
        { timeout: 12000, signal: deadline },
      );
      ids[key] = JSON.parse(stdout.trim().split("\n").at(-1)!).id;
    }
    const first = executionTranscript(root, ids.A)!;
    const second = executionTranscript(root, ids.C)!;
    expect(statSync(first.path).ino).toBe(statSync(second.path).ino);
    expect(first.end).toBe(second.start);
    expect(JSON.stringify(readSessionMessages(root, ids.A))).not.toContain("note-C");
    expect(JSON.stringify(readSessionMessagesTail(root, ids.C, 100))).not.toContain("note-A");
    const api = createSessionRouteHandlers({
      stateDir: root,
      getDb: () => {
        throw Error("unexpected query");
      },
      json: (data, status) => Response.json(data, { status }),
    });
    const raw = (id: string, n: number) => api.handleRawLog(id, new URL(`http://fixture/?line=${n}`));
    expect(raw(ids.A, second.firstLine).status).toBe(404);
    expect(raw(ids.C, first.firstLine + 1).status).toBe(404);
    expect(raw(ids.C, second.firstLine).status).toBe(200);
    expect(await api.handleTranscript(ids.C).text()).not.toContain("note-A");
    expect(readSessionMessages(root, ids.A)).toHaveLength(3);
    const db = getDb(root);
    db.prepare("UPDATE sessions SET startedAt=1 WHERE sessionId=?").run(ids.A);
    runDbMaintenancePass(root);
    expect(existsSync(first.path)).toBe(false);
    expect(statSync(second.path).nlink).toBe(3);
    expect(readSessionMessages(root, ids.C)).toHaveLength(3);
    db.prepare("UPDATE sessions SET startedAt=1").run();
    runDbMaintenancePass(root);
    expect(existsSync(second.path)).toBe(false);
  } finally {
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
