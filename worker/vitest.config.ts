import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "vitest/config";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// Test processes start without an inherited V8 compile cache, as the host starts parser commands (it strips NODE_*): the
// chart guest and the inline supervisor refuse one (cache-inherited), so a developer shell's NODE_COMPILE_CACHE would
// otherwise fail them. The pool's workers inherit this process's environment.
delete process.env.NODE_COMPILE_CACHE;

export default defineConfig({
  test: {
    // CI stops at the first failing test; local runs report every failure.
    bail: process.env.CI ? 1 : 0,
    environment: "node",
    include: ["src/**/*.test.ts", "../packages/estimate/test/production-parity.test.ts"],
    setupFiles: ["./src/test/setup.ts"],
  },
  resolve: {
    alias: {
      "@docslurp/shared/pricing-loader": path.resolve(__dirname, "../packages/shared/src/pricing-loader.ts"),
      "@docslurp/shared/error-reporting": path.resolve(__dirname, "../packages/shared/src/error-reporting.ts"),
      "@docslurp/shared/error-details": path.resolve(__dirname, "../packages/shared/src/error-details.ts"),
      "@docslurp/shared/env-flags": path.resolve(__dirname, "../packages/shared/src/env-flags.ts"),
      "@docslurp/shared/operator-config": path.resolve(__dirname, "../packages/shared/src/operator-config.ts"),
      "@docslurp/shared/page-table-routing": path.resolve(__dirname, "../packages/shared/src/page-table-routing.ts"),
      "@docslurp/shared/chart-export": path.resolve(__dirname, "../packages/shared/src/chart-export.ts"),
      "@docslurp/shared/file-sniff": path.resolve(__dirname, "../packages/shared/src/file-sniff.ts"),
      "@docslurp/shared/text-page-rule": path.resolve(__dirname, "../packages/shared/src/text-page-rule.ts"),
      "@docslurp/shared/observability": path.resolve(__dirname, "../packages/shared/src/observability.ts"),
      "@docslurp/shared/org-prompt-salt": path.resolve(__dirname, "../packages/shared/src/org-prompt-salt.ts"),
      "@docslurp/shared/lancedb-s3-cache": path.resolve(__dirname, "../packages/shared/src/lancedb-s3-cache.ts"),
      "@docslurp/shared/lancedb-s3-trace": path.resolve(__dirname, "../packages/shared/src/lancedb-s3-trace.ts"),
      "@docslurp/shared/lancedb-query-tuning": path.resolve(__dirname, "../packages/shared/src/lancedb-query-tuning.ts"),
      "@docslurp/shared/lancedb-session": path.resolve(__dirname, "../packages/shared/src/lancedb-session.ts"),
      "@docslurp/shared/lancedb-hydration": path.resolve(__dirname, "../packages/shared/src/lancedb-hydration.ts"),
      "@docslurp/shared/lancedb-ddb": path.resolve(__dirname, "../packages/shared/src/lancedb-ddb.ts"),
      "@docslurp/shared/temporal-payload": path.resolve(__dirname, "../packages/shared/src/temporal-payload.ts"),
      "@docslurp/shared/temporal-claim-s3": path.resolve(__dirname, "../packages/shared/src/temporal-claim-s3.ts"),
      "@docslurp/shared": path.resolve(__dirname, "../packages/shared/src/index.ts"),
    },
  },
});
