import type { BuildDrift } from "../turns/index.js";
import { OwnBuild } from "./own-build.js";

/**
 * An instance's build as the workflow sets of its candidate profiles run under it (#1665, ADR-0048): the same build id, rank and
 * snapshot — a profile changes no code — and no life of its own. The instance registers it, beats it and retires it.
 */
export class LentBuild extends OwnBuild {
  constructor(private readonly host: OwnBuild) {
    super(host.sources);
  }

  override get ref(): OwnBuild["ref"] {
    return this.host.ref;
  }

  override register(): Promise<readonly BuildDrift[]> {
    return Promise.resolve([]);
  }

  override beat(): Promise<void> {
    return Promise.resolve();
  }

  override retire(): Promise<void> {
    return Promise.resolve();
  }

  override keepSnapshot(): Promise<void> {
    return this.host.keepSnapshot();
  }

  override refreshedRank(force?: boolean): Promise<number> {
    return this.host.refreshedRank(force);
  }

  override stamp(...call: Parameters<OwnBuild["stamp"]>): ReturnType<OwnBuild["stamp"]> {
    return this.host.stamp(...call);
  }
}
