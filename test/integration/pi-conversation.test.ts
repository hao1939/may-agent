import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("managed Pi resumes accepted owner history across processes and cannot cross reset", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-owner-"));
  try {
    const worker = join(import.meta.dir, "../fixtures/pi-conversation-worker.ts");
    for (const key of ["A", "C", "D", "E", "F", "G", "H", "I", "J"]) {
      const result = execFileSync(process.execPath, ["--no-env-file", worker, root, key], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(result).toContain(`settled ${key}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
