import { isAbsolute, resolve } from "node:path";

import type {
  ComposeBuild,
  ComposeDeploy,
  ComposeFile,
  ComposeHealthcheck,
  ComposeNetwork,
  ComposeService,
  ComposeUlimit,
  ComposeVolume,
} from "./compose-types";
import type { Network } from "./network";
import {
  captureDocker,
  cleanupDocker,
  ensureExternalResources,
  execDocker,
  isDryRun,
  resolveProjectName,
  runCompose,
  writeComposeFile,
  type RunOptions,
} from "./runner";
import type { VolumeMount } from "./volume";

/**
 * Compose restart policies. The string branch keeps forms like
 * "on-failure:5" valid while preserving autocomplete for the common ones.
 */
export type RestartPolicy =
  | "no"
  | "always"
  | "unless-stopped"
  | "on-failure"
  | (string & Record<never, never>);

/** Signals accepted by stop_signal (must be trappable, unlike SIGKILL). */
export type StopSignal =
  | "SIGTERM"
  | "SIGINT"
  | "SIGQUIT"
  | "SIGHUP"
  | (string & Record<never, never>);

export type ServiceConfig = {
  /**
   * Compose service key. Used to address the service in docker commands and
   * to reference it from other services' depends_on.
   */
  id: string;
  image?: string;
  build?: ComposeBuild;
  container_name?: string;
  restart?: RestartPolicy;
  command?: string | Array<string>;
  env_file?: string | Array<string>;
  environment?: Record<string, string> | Array<string>;
  ports?: Array<string>;
  networks?: Array<Network | string>;
  volumes?: Array<VolumeMount>;
  depends_on?: Array<Service | string>;
  healthcheck?: ComposeHealthcheck;
  deploy?: ComposeDeploy;
  ulimits?: Record<string, ComposeUlimit>;
  stop_signal?: StopSignal;
  stop_grace_period?: string;
};

export type LogsOptions = RunOptions & {
  /** Stream output (`docker compose logs -f`). */
  follow?: boolean;
  /** Number of lines to show from the end of the logs. */
  tail?: number;
};

export type PortSpec = {
  hostPort: string;
  containerPort: string;
  proto: "tcp" | "udp";
};

export type ExposeOptions = RunOptions & {
  /** Address bound on the host for temporary exposures. Default 127.0.0.1. */
  hostIp?: string;
};

const SOCAT_IMAGE = "alpine/socat";
const DEFAULT_HOST_IP = "127.0.0.1";

/** Matches `[hostIp:]hostPort:containerPort[/proto]`. */
const PORT_SPEC_PATTERN = /^(?:([^:\s]+):)?(\d+):(\d+)(?:\/(tcp|udp))?$/i;

export class Service {
  readonly id: string;
  private readonly config: ServiceConfig;

  constructor(config: ServiceConfig) {
    this.id = config.id;
    this.config = config;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  /**
   * Builds the image and starts the container through Docker Compose —
   * equivalent to `docker compose up -d --build <id>` with the service
   * defined in a compose file. Referenced networks/volumes are declared
   * (external ones are created if missing); dependency services referenced
   * via depends_on are included in the model for validation but not started.
   */
  async buildAndRun(options: RunOptions = {}): Promise<void> {
    await this.up(["-d", "--build"], options);
  }

  /**
   * Forces the container to be recreated even if its definition did not
   * change — `up -d --build --force-recreate <id>`.
   */
  async runForceRecreate(options: RunOptions = {}): Promise<void> {
    await this.up(["-d", "--build", "--force-recreate"], options);
  }

  /** Skips recreation of an already-running container that is up to date. */
  async runNoRecreate(options: RunOptions = {}): Promise<void> {
    await this.up(["-d", "--build", "--no-recreate"], options);
  }

  /** Pulls the image without starting anything (`compose pull <id>`). */
  async pull(options: RunOptions = {}): Promise<void> {
    await this.action(["pull", this.id], options);
  }

  /** Restarts the running container (`compose restart <id>`). */
  async restart(options: RunOptions = {}): Promise<void> {
    await this.action(["restart", this.id], options);
  }

  /** Stops the container without removing it (`compose stop <id>`). */
  async stop(options: RunOptions = {}): Promise<void> {
    await this.action(["stop", this.id], options);
  }

  /** Suspends all processes in the container (`compose pause <id>`). */
  async pause(options: RunOptions = {}): Promise<void> {
    await this.action(["pause", this.id], options);
  }

  /** Resumes a paused container (`compose unpause <id>`). */
  async resume(options: RunOptions = {}): Promise<void> {
    await this.action(["unpause", this.id], options);
  }

  /** Stops and removes the container (`compose rm -sf <id>`). */
  async remove(options: RunOptions = {}): Promise<void> {
    await this.action(["rm", "-sf", this.id], options);
  }

  /** Prints container logs (`compose logs [-f] [--tail N] <id>`). */
  async logs(options: LogsOptions = {}): Promise<void> {
    const args = ["logs"];
    if (options.follow) {
      args.push("-f");
    }
    if (options.tail !== undefined) {
      args.push("--tail", String(options.tail));
    }
    args.push(this.id);

    await this.action(args, options);
  }

  /**
   * Runs a command inside the running container
   * (`compose exec <id> <command...>`).
   */
  async exec(command: Array<string>, options: RunOptions = {}): Promise<void> {
    await this.action(["exec", this.id, ...command], options);
  }

  /**
   * Temporarily publishes ports for the duration of `during` — without
   * touching the running container. A throwaway socat sidecar attached to
   * the service's network forwards host traffic to the container, so there
   * is no restart and no downtime; forwarders are removed afterwards. Ports
   * that are already published on the container are skipped.
   */
  async withExposedPorts<T>(
    ports: string | Array<string>,
    during: () => T,
    options: ExposeOptions = {},
  ): Promise<T> {
    const specs = toArray(ports).map(parsePortSpec);
    const unsupported = specs.filter((spec) => spec.proto === "udp");
    if (unsupported.length > 0) {
      throw new Error(
        `docker-iac: withExposedPorts only supports tcp, got: ${unsupported
          .map((spec) => `${spec.hostPort}:${spec.containerPort}/udp`)
          .join(", ")}`,
      );
    }

    const projectName = resolveProjectName(options);
    const file = writeComposeFile(
      projectName,
      this.id,
      this.toComposeFile(process.cwd()),
    );

    if (isDryRun(options)) {
      for (const spec of specs) {
        console.info(
          `[docker-iac dry-run] forward ${options.hostIp ?? DEFAULT_HOST_IP}:${spec.hostPort} -> ${this.id}:${spec.containerPort} while the callback runs`,
        );
      }

      return await during();
    }

    const containerId = await captureDocker([
      "compose",
      "-p",
      projectName,
      "-f",
      file,
      "ps",
      "-q",
      this.id,
    ]);
    if (!containerId) {
      throw new Error(
        `docker-iac: service "${this.id}" is not running in project "${projectName}"`,
      );
    }

    // First network of the container; the socat sidecar joins it so the
    // compose service name resolves as a forward target.
    const network = await captureDocker([
      "inspect",
      "-f",
      "{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{break}}{{end}}",
      containerId,
    ]);

    const hostIp = options.hostIp ?? DEFAULT_HOST_IP;
    const forwarders: Array<string> = [];

    try {
      for (const spec of specs) {
        let published = false;
        try {
          published =
            (
              await captureDocker([
                "port",
                containerId,
                `${spec.containerPort}/${spec.proto}`,
              ])
            ).length > 0;
        } catch {
          published = false;
        }
        if (published) {
          continue;
        }

        const name = `${projectName}-${this.id}-fwd-${spec.hostPort}`;
        await execDocker([
          "run",
          "-d",
          "--rm",
          "--name",
          name,
          "--network",
          network,
          "-p",
          `${hostIp}:${spec.hostPort}:${spec.containerPort}`,
          SOCAT_IMAGE,
          `TCP-LISTEN:${spec.hostPort},fork,reuseaddr`,
          `TCP:${this.id}:${spec.containerPort}`,
        ]);
        forwarders.push(name);
      }

      return await during();
    } finally {
      for (const name of forwarders) {
        await cleanupDocker(["rm", "-f", name]);
      }
    }
  }

  // ── Mutations (applied on the next run) ────────────────────────────────

  /** Publishes ports; duplicates are ignored. Chainable. */
  exposePorts(ports: string | Array<string>): this {
    const additions = toArray(ports);
    const existing = this.config.ports ?? [];
    this.config.ports = [...existing, ...additions.filter((p) => !existing.includes(p))];

    return this;
  }

  /**
   * Stops publishing ports. Without arguments every port is unpublished.
   * Chainable.
   */
  unexposePorts(ports?: string | Array<string>): this {
    if (ports === undefined) {
      this.config.ports = undefined;

      return this;
    }

    const removals = new Set(toArray(ports));
    this.config.ports = (this.config.ports ?? []).filter((p) => !removals.has(p));

    return this;
  }

  /** Attaches networks (instances or plain names); deduplicated by name. */
  addNetworks(networks: Network | string | Array<Network | string>): this {
    const existing = this.config.networks ?? [];
    const names = new Set(existing.map((n) => (typeof n === "string" ? n : n.name)));
    const additions = toArray(networks).filter(
      (n) => !names.has(typeof n === "string" ? n : n.name),
    );
    this.config.networks = [...existing, ...additions];

    return this;
  }

  /**
   * Detaches networks by name (instance or plain string). Without arguments
   * every network is detached.
   */
  removeNetworks(networks?: string | Array<string>): this {
    if (networks === undefined) {
      this.config.networks = undefined;

      return this;
    }

    const removals = new Set(toArray(networks));
    this.config.networks = (this.config.networks ?? []).filter((entry) =>
      typeof entry === "string" ? !removals.has(entry) : !removals.has(entry.name),
    );

    return this;
  }

  /** Mounts volumes/bind mounts; remounting a target replaces its entry. */
  addVolumes(mounts: VolumeMount | Array<VolumeMount>): this {
    const additions = toArray(mounts);
    const targets = new Set(additions.map((m) => m.target));
    this.config.volumes = [
      ...(this.config.volumes ?? []).filter((m) => !targets.has(m.target)),
      ...additions,
    ];

    return this;
  }

  /**
   * Unmounts by container target path. Without arguments everything is
   * unmounted.
   */
  removeVolumes(targets?: string | Array<string>): this {
    if (targets === undefined) {
      this.config.volumes = undefined;

      return this;
    }

    const removals = new Set(toArray(targets));
    this.config.volumes = (this.config.volumes ?? []).filter(
      (m) => !removals.has(m.target),
    );

    return this;
  }

  /** Adds startup dependencies (Service instances or plain ids). */
  addDependsOn(services: Service | string | Array<Service | string>): this {
    const existing = this.config.depends_on ?? [];
    const keys = new Set(existing.map((d) => (typeof d === "string" ? d : d.id)));
    const additions = toArray(services).filter(
      (d) => !keys.has(typeof d === "string" ? d : d.id),
    );
    this.config.depends_on = [...existing, ...additions];

    return this;
  }

  /** Removes dependencies by id. Without arguments removes them all. */
  removeDependsOn(ids?: string | Array<string>): this {
    if (ids === undefined) {
      this.config.depends_on = undefined;

      return this;
    }

    const removals = new Set(toArray(ids));
    this.config.depends_on = (this.config.depends_on ?? []).filter((d) =>
      typeof d === "string" ? !removals.has(d) : !removals.has(d.id),
    );

    return this;
  }

  /** Merges environment variables into the current set (array form becomes a map). */
  setEnvironment(entries: Record<string, string>): this {
    this.config.environment = { ...this.envRecord(), ...entries };

    return this;
  }

  /** Removes environment variables by key. */
  unsetEnvironment(keys: string | Array<string>): this {
    const record = this.envRecord();
    for (const key of toArray(keys)) {
      delete record[key];
    }
    this.config.environment = record;

    return this;
  }

  setImage(image: string): this {
    this.config.image = image;

    return this;
  }

  setBuild(build: ComposeBuild): this {
    this.config.build = build;

    return this;
  }

  setCommand(command: string | Array<string>): this {
    this.config.command = command;

    return this;
  }

  setContainerName(name: string): this {
    this.config.container_name = name;

    return this;
  }

  setRestart(restart: RestartPolicy): this {
    this.config.restart = restart;

    return this;
  }

  setHealthcheck(healthcheck: ComposeHealthcheck): this {
    this.config.healthcheck = healthcheck;

    return this;
  }

  setStopSignal(signal: StopSignal): this {
    this.config.stop_signal = signal;

    return this;
  }

  // ── Model ──────────────────────────────────────────────────────────────

  /**
   * The full compose model for this service: itself plus its transitive
   * depends_on services, and every referenced Network/Volume instance
   * declared at top level. Relative paths are resolved against `cwd`.
   */
  toComposeFile(cwd: string): ComposeFile {
    return Service.collectModel([this], cwd);
  }

  /**
   * Aggregates the given services plus their transitive depends_on into
   * compose maps: every service keyed by id, and every referenced
   * Network/Volume instance declared at top level. Relative paths are
   * resolved against `cwd`.
   */
  static collectModel(
    roots: Array<Service>,
    cwd: string,
  ): Pick<ComposeFile, "services" | "networks" | "volumes"> {
    const ordered: Array<Service> = [];
    const seen = new Set<string>();

    const visit = (service: Service): void => {
      if (seen.has(service.id)) {
        return;
      }
      seen.add(service.id);

      for (const dep of service.config.depends_on ?? []) {
        if (dep instanceof Service) {
          visit(dep);
        }
      }

      ordered.push(service);
    };

    for (const root of roots) {
      visit(root);
    }

    const services: Record<string, ComposeService> = {};
    const networks: Record<string, ComposeNetwork> = {};
    const volumes: Record<string, ComposeVolume> = {};

    for (const service of ordered) {
      services[service.id] = service.toComposeService(cwd);

      for (const entry of service.config.networks ?? []) {
        if (typeof entry === "string") {
          networks[entry] = {};
        } else {
          networks[entry.name] = entry.toCompose();
        }
      }

      for (const mount of service.config.volumes ?? []) {
        if (typeof mount.source !== "string") {
          volumes[mount.source.name] = mount.source.toCompose();
        }
      }
    }

    return { services, networks, volumes };
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private async up(extraArgs: Array<string>, options: RunOptions): Promise<void> {
    const projectName = resolveProjectName(options);
    const compose = this.toComposeFile(process.cwd());
    const file = writeComposeFile(projectName, this.id, compose);

    if (!isDryRun(options)) {
      await ensureExternalResources(compose);
    }

    await runCompose(["-p", projectName, "-f", file, "up", ...extraArgs], options);
  }

  private async action(args: Array<string>, options: RunOptions): Promise<void> {
    const projectName = resolveProjectName(options);
    const file = writeComposeFile(
      projectName,
      this.id,
      this.toComposeFile(process.cwd()),
    );

    await runCompose(["-p", projectName, "-f", file, ...args], options);
  }

  private envRecord(): Record<string, string> {
    const env = this.config.environment;
    if (!env) {
      return {};
    }
    if (!Array.isArray(env)) {
      return { ...env };
    }

    const record: Record<string, string> = {};
    for (const entry of env) {
      const separator = entry.indexOf("=");
      const key = separator === -1 ? entry : entry.slice(0, separator);
      record[key] = separator === -1 ? "" : entry.slice(separator + 1);
    }

    return record;
  }

  private toComposeService(cwd: string): ComposeService {
    const { config } = this;
    const service: ComposeService = {};

    if (config.image) {
      service.image = config.image;
    }
    if (config.build) {
      service.build = absolutizeBuild(config.build, cwd);
    }
    if (config.container_name) {
      service.container_name = config.container_name;
    }
    if (config.restart) {
      service.restart = config.restart;
    }
    if (config.command) {
      service.command = config.command;
    }
    if (config.env_file) {
      service.env_file = absolutizePaths(config.env_file, cwd);
    }
    if (config.environment) {
      service.environment = config.environment;
    }
    if (config.ports) {
      service.ports = config.ports;
    }
    if (config.healthcheck) {
      service.healthcheck = config.healthcheck;
    }
    if (config.deploy) {
      service.deploy = config.deploy;
    }
    if (config.ulimits) {
      service.ulimits = config.ulimits;
    }
    if (config.stop_signal) {
      service.stop_signal = config.stop_signal;
    }
    if (config.stop_grace_period) {
      service.stop_grace_period = config.stop_grace_period;
    }

    const { networks, volumes, depends_on } = config;
    if (networks?.length) {
      service.networks = networks.map((entry) =>
        typeof entry === "string" ? entry : entry.name,
      );
    }
    if (volumes?.length) {
      service.volumes = volumes.map((mount) => mount.toString(cwd));
    }
    if (depends_on?.length) {
      service.depends_on = depends_on.map((dep) =>
        typeof dep === "string" ? dep : dep.id,
      );
    }

    return service;
  }
}

function toArray<T>(value: T | Array<T>): Array<T> {
  return Array.isArray(value) ? value : [value];
}

function parsePortSpec(spec: string): PortSpec {
  const match = PORT_SPEC_PATTERN.exec(spec.trim());
  if (!match) {
    throw new Error(`docker-iac: invalid port specification "${spec}"`);
  }

  return {
    hostPort: match[2] ?? "",
    containerPort: match[3] ?? "",
    proto: (match[4]?.toLowerCase() as "tcp" | "udp") ?? "tcp",
  };
}

function absolutizeBuild(build: ComposeBuild, cwd: string): ComposeBuild {
  return {
    ...build,
    context: isAbsolute(build.context) ? build.context : resolve(cwd, build.context),
  };
}

function absolutizePaths(
  files: string | Array<string>,
  cwd: string,
): string | Array<string> {
  const absolutize = (file: string): string =>
    isAbsolute(file) ? file : resolve(cwd, file);

  return typeof files === "string" ? absolutize(files) : files.map(absolutize);
}
