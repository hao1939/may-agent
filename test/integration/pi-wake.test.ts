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


test("fresh B1 and default resume preserve three-wake results", async () => {
  const runSequence = async (mode: "fresh" | "resume" | "reset-third") => {
    const freshControl = mode === "fresh";
    const root = mkdtempSync(join(tmpdir(), `pi-${mode}-`));
    try {
      const results: Array<{
        id: string;
        piId?: string;
        summary: string;
        freshControl: boolean;
      }> = [];

      for (const key of ["A", "C", "D"]) {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          ["--no-env-file", join(import.meta.dir, "../fixtures/pi-wake.ts"), root, key],
          {
            timeout: 12000,
            env: {
              ...process.env,
              PI_WAKE_CONTROL: mode,
            },
          },
        );

        results.push(JSON.parse(stdout.trim().split("\\n").at(-1)!));
      }

      return results;
    } finally {
      closeDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  };

  const fresh = await runSequence("fresh");
  const resumed = await runSequence("resume");
  const resetThird = await runSequence("reset-third");

  expect(fresh.map(x => x.summary)).toEqual(resumed.map(x => x.summary));
  expect(resetThird.map(x => x.summary)).toEqual(fresh.map(x => x.summary));
  expect(fresh.map(x => x.summary)).toEqual([
    "answer-A",
    "answer-C",
    "answer-D",
  ]);

  // Fresh B1 creates a new independent Pi session on every wake.
  expect(fresh.every(x => !!x.piId)).toBe(true);
  expect(new Set(fresh.map(x => x.piId)).size).toBe(3);

  // Compatible continuation retains the same Pi session.
  expect(resumed.every(x => !!x.piId)).toBe(true);
  expect(new Set(resumed.map(x => x.piId)).size).toBe(1);

  // First two wakes resume; explicit policy resets only the third.
  expect(resetThird[0]!.piId).toBe(resetThird[1]!.piId);
  expect(resetThird[2]!.piId).not.toBe(resetThird[1]!.piId);
  expect(resetThird.every(x => !!x.piId)).toBe(true);

  expect(new Set(fresh.map(x => x.id)).size).toBe(3);
  expect(new Set(resumed.map(x => x.id)).size).toBe(3);
}, 60000);
