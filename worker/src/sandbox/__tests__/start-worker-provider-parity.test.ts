import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveSandboxProviderId } from "../registry.js";

// scripts/start-worker.sh skips its own parser sandbox probe, and lets a vm-only image start, only when it resolves the
// remote VM provider (modal). It must resolve the provider exactly as the worker does, or a value the two read
// differently could skip the shell probe for a provider the worker treats as local.
describe("start-worker.sh resolves the parser sandbox provider as registry.ts does", () => {
  const script = fileURLToPath(new URL("../../../../scripts/start-worker.sh", import.meta.url));
  const shell = (env: Record<string, string>) => {
    const result = spawnSync("bash", [script, "--parser-sandbox-provider"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", ...env },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    // Only the newline the script adds: String#trim also strips Unicode spaces the shell (rightly) keeps.
    return result.stdout.replace(/\n$/, "");
  };
  const node = (env: Record<string, string>) => {
    try {
      return resolveSandboxProviderId(env, "linux");
    } catch {
      return "unknown";
    }
  };

  const providers = ["", "modal", " Modal\t", "MODAL", " modal", "modal ", "bubblewrap", "landlock", "none", " None ", "modal2", "mоdal"];
  const environments: Array<Record<string, string>> = [
    { NODE_ENV: "production" },
    { NODE_ENV: "production", DOCSLURP_PROFILE: "service" },
    { NODE_ENV: "development" },
    { NODE_ENV: "development", DOCSLURP_PROFILE: "service" },
    { NODE_ENV: "test" },
    { NODE_ENV: "" },
    { NODE_ENV: "staging" },
  ];

  it.each(providers)("DOCSLURP_PARSER_SANDBOX=%j", (provider) => {
    for (const base of environments) {
      const env = { ...base, DOCSLURP_PARSER_SANDBOX: provider };
      const expected = node(env);
      const resolved = shell(env);
      // The shell names the development default "local-default" (bubblewrap on Linux, none elsewhere); both are local.
      const shellAsNode = resolved === "local-default" ? "bubblewrap" : resolved;
      if (expected === "unknown") {
        // The worker refuses an unknown provider at startup; the shell must not read it as the remote one.
        expect(resolved, JSON.stringify(env)).not.toBe("modal");
      } else {
        expect(shellAsNode, JSON.stringify(env)).toBe(expected);
      }
      expect(resolved === "modal", JSON.stringify(env)).toBe(expected === "modal");
    }
  });
});
