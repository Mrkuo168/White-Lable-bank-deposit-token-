import type { ContractExecutor } from "../ports/contract-spec.js";
import { CollateralService, ContractRegistry, EscrowService, MandateService, SwapService } from "../assets/reference/contracts.js";

/**
 * L3 可程式化支付引擎: the L2 reference contracts wired to this platform's
 * executor (every token move = a CONTRACT_CALL intent through the orchestrator).
 */
export class ContractKindRegistry extends ContractRegistry {
  readonly escrow: EscrowService;
  readonly swap: SwapService;
  readonly mandate: MandateService;
  readonly collateral: CollateralService;

  constructor(exec: ContractExecutor) {
    super(exec);
    this.escrow = new EscrowService(this);
    this.swap = new SwapService(this);
    this.mandate = new MandateService(this);
    this.collateral = new CollateralService(this);
  }
}
