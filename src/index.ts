/**
 * Docker IAC — imperative, class-based alternative to hand-written compose
 * files. Define networks, volumes and services as objects, then run them:
 *
 *   const network = new Network({ name: "sn-app" });
 *   const volume = new Volume({ name: "sn-database-data" });
 *
 *   const database = new Service({
 *     id: "database",
 *     build: { context: ".", dockerfile: "docker/Dockerfile.postgres" },
 *     networks: [network],
 *     volumes: [volume.mount("/var/lib/postgresql/data")],
 *   });
 *
 *   await database.buildAndRun();
 */
export { Compose, type ComposeConfig, type DownOptions } from "./compose";
export { Network, type NetworkConfig, type NetworkDriver } from "./network";
export {
  Service,
  type ExposeOptions,
  type LogsOptions,
  type PortSpec,
  type RestartPolicy,
  type ServiceConfig,
  type StopSignal,
} from "./service";
export type { RunOptions } from "./runner";
export {
  Volume,
  VolumeMount,
  type MountMode,
  type VolumeConfig,
  type VolumeDriver,
} from "./volume";
