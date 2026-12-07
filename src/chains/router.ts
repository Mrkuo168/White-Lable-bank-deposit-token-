import { ChainAdapter, ChainKind, CHAINS, SignedInstruction, SubmitResult } from "./types.js";
import { ChainProfile } from "./profile.js";

export interface ChainRoute {
  adapter: ChainAdapter;
  profile: ChainProfile;
}

/**
 * Chain Router: dispatches on the CSI `chain` field. The control plane never
 * branches on the ledger itself; it asks the router for the route.
 */
export class ChainRouter {
  constructor(private readonly routes: Record<ChainKind, ChainRoute>) {}

  route(chain: ChainKind): ChainRoute {
    const r = this.routes[chain];
    if (!r) throw new Error(`No adapter registered for chain ${chain}`);
    return r;
  }

  submit(instruction: SignedInstruction): Promise<SubmitResult> {
    return this.route(instruction.chain).adapter.submit(instruction);
  }

  chains(): ChainKind[] {
    return CHAINS.filter((c) => this.routes[c]);
  }
}
