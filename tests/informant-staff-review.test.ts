import { expect, test } from "bun:test";
import { join } from "node:path";

const repositoryRoot = join(import.meta.dir, "..");

test("Staff Review Informant job pins its owner-trusted runtime and PR identity", async () => {
  const source = await Bun.file(
    join(repositoryRoot, ".informant/jobs/staffReview.toml"),
  ).text();
  const job = Bun.TOML.parse(source) as {
    name: string;
    command: string;
    optional: boolean;
    timeout_minutes: number;
    runs_on: string[];
    secrets: string[];
    mounts: Array<{ source: string; target: string; write_back: boolean }>;
    environment: Record<string, string>;
    triggers: unknown[];
    container: { image: string; prepare: string };
  };

  expect(job.name).toBe("Staff Review");
  expect(job.optional).toBe(true);
  expect(job.timeout_minutes).toBe(60);
  expect(job.triggers).toHaveLength(1);
  expect(job.runs_on).toContain("mount:pi-auth");
  expect(job.secrets).toEqual(["GITHUB_TOKEN"]);
  expect(job.mounts).toEqual([
    {
      source: "pi-auth",
      target: "/mnt/informant-pi",
      write_back: false,
    },
  ]);
  expect(job.command).toContain('case "$pr_number" in');
  expect(job.command).toContain("pi install npm:@vessup/pi-kit@0.1.2");
  expect(job.command).toContain(
    '--extension "$PI_CODING_AGENT_DIR/npm/node_modules/@vessup/pi-kit/extensions/subagents.ts"',
  );
  expect(job.command).toContain('head_sha="$1"');
  expect(job.command).toContain('base_sha="$2"');
  expect(job.command).toContain('if [ "$head_sha" != "$INFORMANT_SHA" ]');
  expect(job.command).toContain(
    'if [ "$1" != "$head_sha" ] || [ "$2" != "$base_sha" ]',
  );
  expect(job.command).toContain(
    'staff review post --slug "$slug" --pr "$pr_number"',
  );
  expect(job.command).not.toContain("staff-review-findings.json");
  expect(job.container.image).toBe("docker.io/oven/bun:1.3.10");
  expect(job.container.prepare).toContain(
    "@earendil-works/pi-coding-agent@0.84.1",
  );
});
