import { isAbsolute, resolve } from "node:path";

import type { ComposeVolume } from "./compose-types";

export type MountMode = "ro" | "rw";

/** Storage drivers — "local" covers most cases, plugins pass arbitrary names. */
export type VolumeDriver = "local" | (string & Record<never, never>);

export type VolumeConfig = {
  /**
   * Real volume name. Declared as `name:` in the generated compose model so
   * the resource keeps the same name across separate compose invocations
   * instead of being project-prefixed.
   */
  name: string;
  driver?: VolumeDriver;
  driver_opts?: Record<string, string>;
  /** When true the volume is expected to pre-exist; created if missing. */
  external?: boolean;
};

export class Volume {
  readonly name: string;
  readonly driver?: VolumeDriver;
  readonly driverOpts?: Record<string, string>;
  readonly external: boolean;

  constructor(config: VolumeConfig) {
    this.name = config.name;
    this.driver = config.driver;
    this.driverOpts = config.driver_opts;
    this.external = config.external ?? false;
  }

  /** Inline bind-mount helper: `Volume.bind("./Caddyfile", "/etc/caddy/Caddyfile", "ro")`. */
  static bind(source: string, target: string, mode?: MountMode): VolumeMount {
    return new VolumeMount(source, target, mode);
  }

  /** Mounts this volume into a container at `target`. */
  mount(target: string, mode?: MountMode): VolumeMount {
    return new VolumeMount(this, target, mode);
  }

  toCompose(): ComposeVolume {
    const volume: ComposeVolume = { name: this.name };
    if (this.driver) {
      volume.driver = this.driver;
    }
    if (this.driverOpts) {
      volume.driver_opts = this.driverOpts;
    }
    if (this.external) {
      volume.external = true;
    }
    return volume;
  }
}

/** Matches host-relative paths (`./x`, `../x`, `.`, `..`) in mount sources. */
const RELATIVE_PATH_PATTERN = /^(?:\.{1,2}(?:\/|$))/;

/**
 * A single entry of a service's `volumes:` list. Sources may be a Volume
 * instance or an inline compose short-syntax source — absolute and
 * `./`/`../` paths are bind mounts, anything else names a volume.
 */
export class VolumeMount {
  constructor(
    readonly source: Volume | string,
    readonly target: string,
    readonly mode?: MountMode,
  ) {}

  /**
   * Compose short-syntax mount string. Relative host paths are resolved
   * against `cwd` so the generated compose file can live anywhere.
   */
  toString(cwd: string): string {
    const source =
      typeof this.source === "string"
        ? resolveSource(this.source, cwd)
        : this.source.name;

    return [source, this.target, this.mode]
      .filter((part) => part !== undefined)
      .join(":");
  }
}

function resolveSource(source: string, cwd: string): string {
  if (isAbsolute(source) || !RELATIVE_PATH_PATTERN.test(source)) {
    return source;
  }

  return resolve(cwd, source);
}
