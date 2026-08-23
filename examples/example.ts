/**
 * Example: a small web stack expressed with the docker-ts-iac API.
 *
 * Runs in dry-run mode by default (prints commands, writes the generated
 * compose models to /tmp/docker-iac/). Execute against a real Docker engine:
 *
 *   DOCKER_IAC_DRY_RUN=false bun examples/example.ts
 */

import { Compose, Network, Service, Volume } from "../src/index";

// Dry-run by default so running this file never touches the Docker engine.
process.env.DOCKER_IAC_DRY_RUN ??= "true";

const appNetwork = new Network({ name: "app-network" });
const databaseVolume = new Volume({ name: "database-data" });

const database = new Service({
  id: "database",
  container_name: "app-database",
  image: "postgres:17-alpine",
  restart: "unless-stopped",
  ports: ["5432:5432"],
  environment: {
    POSTGRES_DB: "app",
    POSTGRES_USER: "postgres",
    POSTGRES_PASSWORD: "change-me",
  },
  volumes: [databaseVolume.mount("/var/lib/postgresql/data")],
  networks: [appNetwork],
  healthcheck: {
    test: ["CMD-SHELL", "pg_isready -U postgres"],
    interval: "10s",
    timeout: "5s",
    retries: 5,
    start_period: "10s",
  },
});

const server = new Service({
  id: "server",
  container_name: "app-server",
  build: { context: ".", dockerfile: "Dockerfile" },
  restart: "unless-stopped",
  networks: [appNetwork],
  depends_on: [database],
  stop_signal: "SIGTERM",
  stop_grace_period: "60s",
});

const stack = new Compose({
  name: "example-stack",
  services: [database, server],
});

await stack.buildAndRun();

// Individual service control — mutations are chainable and apply on the
// next run. Pass a matching projectName so the operation lands in the
// same compose project as the stack.
server.exposePorts(["3000:3000"]).setEnvironment({ TZ: "UTC" });
await server.runForceRecreate({ projectName: "example-stack" });

// Zero-downtime temporary exposure — a socat sidecar forwards the port only
// while the callback runs; the database container is never restarted.
await database.withExposedPorts(["5432:5432"], async () => {
  console.info("database reachable at 127.0.0.1:5432 (migrations could run here)");
}, { projectName: "example-stack" });

console.info("done — generated compose models are in /tmp/docker-iac/");
