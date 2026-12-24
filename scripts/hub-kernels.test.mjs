import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

for (const script of ["embed_text.py", "florence2_extract.py"]) {
  test(`${script} disables Hub kernel downloads even when enabled by its caller`, () => {
    const result = spawnSync("python3", ["-I", "-c", [
      "import os, runpy, sys",
      "os.environ['USE_HUB_KERNELS'] = 'YES'",
      "runpy.run_path(sys.argv[1])",
      "print(os.environ['USE_HUB_KERNELS'])",
    ].join("\n"), `worker/scripts/${script}`], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "NO");
  });
}
