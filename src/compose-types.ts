/**
 * Typed subset of the Docker Compose specification, scoped to the fields
 * this library models.
 */

export type ComposeBuild = {
  context: string;
  dockerfile: string;
};

export type ComposeHealthcheck = {
  test: string | Array<string>;
  interval?: string;
  timeout?: string;
  retries?: number;
  start_period?: string;
};

export type ComposeDeployLimits = {
  memory?: string;
  cpus?: string;
};

export type ComposeDeploy = {
  resources?: {
    limits?: ComposeDeployLimits;
  };
};

export type ComposeUlimit = {
  soft: number;
  hard: number;
};

export type ComposeService = {
  image?: string;
  build?: ComposeBuild | string;
  command?: string | Array<string>;
  container_name?: string;
  depends_on?: Array<string>;
  deploy?: ComposeDeploy;
  env_file?: string | Array<string>;
  environment?: Record<string, string> | Array<string>;
  healthcheck?: ComposeHealthcheck;
  networks?: Array<string>;
  ports?: Array<string>;
  restart?: string;
  stop_grace_period?: string;
  stop_signal?: string;
  ulimits?: Record<string, ComposeUlimit>;
  volumes?: Array<string>;
};

export type ComposeVolume = {
  name?: string;
  driver?: string;
  driver_opts?: Record<string, string>;
  external?: boolean;
};

export type ComposeNetwork = {
  name?: string;
  driver?: string;
  external?: boolean;
};

export type ComposeFile = {
  name?: string;
  /** Obsolete in Compose v2 (ignored with a warning); kept for older tooling. */
  version?: string;
  services: Record<string, ComposeService>;
  volumes?: Record<string, ComposeVolume>;
  networks?: Record<string, ComposeNetwork>;
};
