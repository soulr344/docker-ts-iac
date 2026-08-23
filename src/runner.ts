import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import yaml from "js-yaml";

import type {
  ComposeFile,
  ComposeNetwork,
  ComposeVolume,
} from "./compose-types";

export type RunOptions = {
  /**
   * Compose project namespace shared by related services. Defaults to
   * COMPOSE_PROJECT_NAME or a sanitized form of the current directory name.
   * Services run under the same project behave as if defined in one
   * docker-compose file.
   */
  projectName?: string;
  /** Print the equivalent docker command without executing it. */
  dryRun?: boolean;
};

/** Matches compose's own fallback: the (sanitized) working directory name. */
function defaultProjectName(): string {
  const env = process.env.COMPOSE_PROJECT_NAME;
  if (env) {
    return env;
  }

  const cleaned = basename(process.cwd())
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return cleaned || "docker-iac";
}

const COMPOSE_DIR = join(tmpdir(), "docker-iac");

export function resolveProjectName(options: RunOptions): string {
  return options.projectName ?? defaultProjectName();
}

export function isDryRun(options: RunOptions): boolean {
  return options.dryRun ?? process.env.DOCKER_IAC_DRY_RUN === "true";
}

/** Recursively drops undefined values so js-yaml doesn't emit null keys. */
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefined);
  }

  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        result[key] = stripUndefined(item);
      }
    }
    return result;
  }

  return value;
}

function composeToYaml(compose: ComposeFile): string {
  return yaml.dump(stripUndefined(compose), { noRefs: true, lineWidth: -1 });
}

/**
 * Serializes the compose model to a stable YAML file keyed by `fileKey`.
 * Relative paths inside the model must already be absolutized by the caller.
 */
export function writeComposeFile(
  projectName: string,
  fileKey: string,
  compose: ComposeFile,
): string {
  mkdirSync(COMPOSE_DIR, { recursive: true });
  const file = join(COMPOSE_DIR, `${projectName}.${fileKey}.yml`);
  writeFileSync(file, composeToYaml(compose), "utf-8");

  return file;
}

export async function runCompose(
  args: Array<string>,
  options: RunOptions,
): Promise<void> {
  const command = ["docker", "compose", ...args];

  if (isDryRun(options)) {
    console.info(`[docker-iac dry-run] ${command.join(" ")}`);
    return;
  }

  await exec(command);
}

/**
 * Creates any external networks/volumes referenced by the model that don't
 * exist yet (compose fails on missing external resources). Non-external
 * resources are created by compose itself.
 */
export async function ensureExternalResources(compose: ComposeFile): Promise<void> {
  for (const [key, network] of Object.entries(compose.networks ?? {})) {
    if (network.external === true) {
      await ensureResource("network", network.name ?? key);
    }
  }

  for (const [key, volume] of Object.entries(compose.volumes ?? {})) {
    if (volume.external === true) {
      await ensureResource("volume", volume.name ?? key);
    }
  }
}

async function exec(command: Array<string>): Promise<void> {
  const proc = Bun.spawn(command, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(
      `docker-iac: command failed with exit code ${exitCode}: ${command.join(" ")}`,
    );
  }
}

/** Runs a docker command and returns its trimmed stdout. Throws on failure. */
export async function captureDocker(args: Array<string>): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `docker-iac: docker ${args.join(" ")} failed: ${stderr.trim()}`,
    );
  }

  return stdout.trim();
}

/** Runs a docker command with inherited stdio. Throws on failure. */
export async function execDocker(args: Array<string>): Promise<void> {
  await exec(["docker", ...args]);
}

/** Best-effort docker command — failures are swallowed (cleanup paths). */
export async function cleanupDocker(args: Array<string>): Promise<void> {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
}

async function ensureResource(kind: "network" | "volume", name: string): Promise<void> {
  const inspect = Bun.spawn(["docker", kind, "inspect", name], {
    stdout: "ignore",
    stderr: "ignore",
  });

  if ((await inspect.exited) === 0) {
    return;
  }

  console.info(`[docker-iac] creating external ${kind} "${name}"`);
  await exec(["docker", kind, "create", name]);
}
