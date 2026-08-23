import type { ComposeNetwork } from "./compose-types";

/** Compose network drivers — arbitrary custom plugins via the string branch. */
export type NetworkDriver =
  | "bridge"
  | "host"
  | "none"
  | "overlay"
  | "macvlan"
  | (string & Record<never, never>);

export type NetworkConfig = {
  /**
   * Real network name. Declared as `name:` in the generated compose model so
   * the resource keeps the same name across separate compose invocations
   * instead of being project-prefixed.
   */
  name: string;
  driver?: NetworkDriver;
  /** When true the network is expected to pre-exist; created if missing. */
  external?: boolean;
};

export class Network {
  readonly name: string;
  readonly driver?: string;
  readonly external: boolean;

  constructor(config: NetworkConfig) {
    this.name = config.name;
    this.driver = config.driver;
    this.external = config.external ?? false;
  }

  toCompose(): ComposeNetwork {
    const network: ComposeNetwork = { name: this.name };
    if (this.driver) {
      network.driver = this.driver;
    }
    if (this.external) {
      network.external = true;
    }
    return network;
  }
}
