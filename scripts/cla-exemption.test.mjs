import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";

// Execute the shipped workflow classifier. Its only network dependency is the
// GitHub commit-author query; substitute that response, never PR-owned code.
const workflow = readFileSync(new URL("../.github/workflows/cla.yml", import.meta.url), "utf8");
const block = workflow.match(/- name: Classify organization-owned contributions[\s\S]*?        run: \|\n([\s\S]*?)(?=      # Organization members)/)?.[1];
assert.ok(block, "CLA workflow classifier must remain testable");
const script = block.split("\n").map((line) => line.replace(/^          /, "")).join("\n");
for (const scenario of [
  { name: "payload organization member", association: "MEMBER", members: "", foreign: "0", expected: "true" },
  { name: "private member from verified list", association: "CONTRIBUTOR", members: "member,other", foreign: "0", expected: "true" },
  { name: "external author", association: "CONTRIBUTOR", members: "other", foreign: "0", expected: "false" },
  { name: "missing list fails closed", association: "CONTRIBUTOR", members: "", foreign: "0", expected: "false" },
  { name: "partial username is not a member", association: "CONTRIBUTOR", members: "member-extra", foreign: "0", expected: "false" },
  { name: "foreign commit author fails closed", association: "MEMBER", members: "member", foreign: "1", expected: "false" },
  { name: "manual verification fetches trusted metadata", association: "CONTRIBUTOR", members: "member", event: "workflow_dispatch", foreign: "0", expected: "true" },
  { name: "manual verification keeps external authors gated", association: "CONTRIBUTOR", members: "other", event: "workflow_dispatch", foreign: "0", expected: "false" },
  { name: "other event requires CLA service", association: "MEMBER", members: "member", event: "issue_comment", foreign: "0", expected: "false" },
]) {
  test(scenario.name, () => {
    const dir = mkdtempSync(join(tmpdir(), "cla-exemption-"));
    try {
      writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  *".user.login"*) printf '%s\\n' member ;;
  *".author_association"*) printf '%s\\n' CONTRIBUTOR ;;
  *) printf '%s\\n' "$MOCK_FOREIGN_COMMITS" ;;
esac
`, { mode: 0o700 });
      const output = join(dir, "output");
      execFileSync("bash", ["-e", "-c", script], { env: {
        ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: scenario.event ?? "pull_request_target", GITHUB_REPOSITORY: "example/core",
        PR_NUMBER: "1", PR_AUTHOR: "member", ASSOCIATION: scenario.association,
        ORG_MEMBERS: scenario.members, MOCK_FOREIGN_COMMITS: scenario.foreign,
      } });
      const result = readFileSync(output, "utf8").trim().split("\n").at(-1);
      assert.equal(result, `exempt=${scenario.expected}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

function checkBot(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cla-exemption-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  writeFileSync(join(dir, "gh"), `#!/bin/sh
if [ "$FAKE_GH_FAIL" = 1 ]; then exit 1; fi
case "$2" in
  */commits) printf '%s' "$FAKE_COMMITS" ;;
  *) printf '%s' "$FAKE_COUNT" ;;
esac
`, { mode: 0o755 });
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], { encoding: "utf8", env: {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output,
    GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REPOSITORY: "example/repo", PR_NUMBER: "101",
    PR_AUTHOR: "dependabot[bot]", ASSOCIATION: "NONE", ORG_MEMBERS: "owner", FAKE_COUNT: "1", FAKE_COMMITS: JSON.stringify([[{ author: { login: "dependabot[bot]" } }]]), ...overrides,
  } });
  return { status: result.status, output: readFileSync(output, "utf8") };
}

test("known bot with only permitted commits needs no CLA secret", (t) => {
  assert.deepEqual(checkBot(t), { status: 0, output: "exempt=false\nexempt=true\n" });
});

test("foreign author on any page retains CLA requirement", (t) => {
  assert.deepEqual(checkBot(t, { FAKE_COUNT: "2", FAKE_COMMITS: JSON.stringify([[{ author: { login: "dependabot[bot]" } }], [{ author: { login: "external" } }]]) }), { status: 0, output: "exempt=false\n" });
});

test("unknown bot and human external contributors are not exempted", (t) => {
  for (const PR_AUTHOR of ["unknown[bot]", "external"]) assert.equal(checkBot(t, { PR_AUTHOR }).output, "exempt=false\n");
});

test("GitHub inspection failure fails closed", (t) => {
  const result = checkBot(t, { FAKE_GH_FAIL: "1" });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, "exempt=false\n");
});

test("more than 250 commits or incomplete enumeration cannot be exempted", (t) => {
  for (const FAKE_COUNT of ["251", "2", "0"]) assert.equal(checkBot(t, { FAKE_COUNT }).output, "exempt=false\n");
});

test("bot PR may include a configured org member, but not unknown authors", (t) => {
  assert.equal(checkBot(t, { FAKE_COMMITS: JSON.stringify([[{ author: { login: "owner" } }]]) }).output, "exempt=false\nexempt=true\n");
  assert.equal(checkBot(t, { FAKE_COMMITS: JSON.stringify([[{ author: null }]]) }).output, "exempt=false\n");
});
