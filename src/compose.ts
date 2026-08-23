import type { ComposeFile } from "./compose-types";
import {
  ensureExternalResources,
  isDryRun,
  resolveProjectName,
  runCompose,
  writeComposeFile,
  type RunOptions,
} from "./runner";
import { Service } from "./service";

export type ComposeConfig = {
  /**
   * Project namespace for this stack (passed to `docker compose -p`).
   * Defaults to COMPOSE_PROJECT_NAME or the current directory name;
   * overridden per invocation by RunOptions.projectName.
   */
  name?: string;
  /**
   * Legacy top-level version field. Obsolete in Compose v2 (emits a warning
   * and is ignored); kept for older tooling that still requires it.
   */
  version?: string;
  services: Array<Service>;
};

export type DownOptions = RunOptions & {
  /** Also remove named volumes declared by the stack. Binds stay untouched. */
  removeVolumes?: boolean;
};

/**
 * A runnable stack: a group of services executed through a single
 * `docker compose up`, exactly like one docker-compose file. depends_on
 * between members is honored by Compose itself, so startup order comes for
 * free — no manual sequencing needed.
 */
export class Compose {
  private readonly config: ComposeConfig;

  constructor(config: ComposeConfig) {
    this.config = config;
  }

  /**
   * Builds every image and starts the whole stack in one shot — equivalent
   * to `docker compose up -d --build`. Referenced networks/volumes are
   * declared in the model; external ones are created if missing.
   */
  async buildAndRun(options: RunOptions = {}): Promise<void> {
    const projectName = this.resolveProjectName(options);
    const compose = this.toComposeFile(process.cwd());
    const file = writeComposeFile(projectName, "compose", compose);

    if (!isDryRun(options)) {
      await ensureExternalResources(compose);
    }

    await runCompose(["-p", projectName, "-f", file, "up", "-d", "--build"], options);
  }

  /** Stops every container in the stack without removing them. */
  async stop(options: RunOptions = {}): Promise<void> {
    const projectName = this.resolveProjectName(options);
    const file = writeComposeFile(
      projectName,
      "compose",
      this.toComposeFile(process.cwd()),
    );

    await runCompose(["-p", projectName, "-f", file, "stop"], options);
  }

  /**
   * Stops and removes the stack's containers and networks (`docker compose
   * down`). External networks/volumes and bind-mount hosts are never touched.
   */
  async down(options: DownOptions = {}): Promise<void> {
    const projectName = this.resolveProjectName(options);
    const file = writeComposeFile(
      projectName,
      "compose",
      this.toComposeFile(process.cwd()),
    );
    const args = ["-p", projectName, "-f", file, "down"];

    if (options.removeVolumes) {
      args.push("-v");
    }

    await runCompose(args, options);
  }

  /** The complete compose model for the stack. */
  toComposeFile(cwd: string): ComposeFile {
    return {
      ...(this.config.version ? { version: this.config.version } : {}),
      ...Service.collectModel(this.config.services, cwd),
    };
  }

  private resolveProjectName(options: RunOptions): string {
    return options.projectName ?? this.config.name ?? resolveProjectName(options);
  }
}
