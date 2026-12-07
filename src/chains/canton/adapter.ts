import { AdapterStatus, CHAIN, ChainAdapter, INTENT, SignedInstruction, SubmitResult } from "../types.js";
import { CreatedEvent, LedgerApiError, LedgerClient, LedgerTransaction } from "./ledgerClient.js";
import { fromDamlDecimal, toDamlDecimal } from "./decimal.js";
import { ChainProfile } from "../profile.js";
import { SignerRoles, verifyCsi } from "../verify.js";

export interface CantonLiveConfig {
  ledger: LedgerClient;
  /** Daml package name of the DepositToken DAR (package-name template references). */
  packageName: string;
  /** Issuing bank party, hosted on the bank's own participant node. */
  issuerParty: string;
  symbol: string;
  ledgerUrl: string;
  /** Signing domain of this ledger; the CSI is verified against it before submission. */
  profile: ChainProfile;
  /** Bank CSI keys and the intents each may sign (Canton cannot check this itself). */
  signerRoles: SignerRoles;
}

/**
 * Canton path over the JSON Ledger API v2. Maps the CSI intents onto the
 * DepositToken Daml choices (daml/deposit-token):
 *
 *   MINT_ONLY      -> Account_Credit      actAs [issuer]
 *   BURN_AND_MINT  -> Account_TransferTo  actAs [sender, recipient]  readAs [issuer]
 *   BURN_ONLY      -> Account_Debit       actAs [owner]              readAs [issuer]
 *
 * Parties are node-hosted: the relayer's Ledger API user holds actAs rights
 * and the JWT is the authorization. Idempotency: commandId = instructionId,
 * plus one SettlementReceipt per instruction (Besu's executed() equivalent).
 */
export class CantonLiveAdapter implements ChainAdapter {
  readonly chain = CHAIN.CANTON;
  readonly mode = "live" as const;

  constructor(private readonly cfg: CantonLiveConfig) {}

  private tid(module: "Core" | "Compliance", entity: string): string {
    return `#${this.cfg.packageName}:DepositToken.${module}:${entity}`;
  }

  async submit(i: SignedInstruction): Promise<SubmitResult> {
    const instructionId = i.csi.instructionId;
    const existing = await this.findReceipt(instructionId);
    if (existing) return { chainRef: existing.contractId, alreadyExecuted: true };
    // Canton does not check EIP-712 signatures: the relayer's actAs rights alone
    // could move tokens, so verify signer, intent role, expiry and fields here.
    verifyCsi(i, this.cfg.profile, this.cfg.signerRoles);

    const amount = toDamlDecimal(i.csi.amount);
    let tx: LedgerTransaction;
    try {
      switch (i.csi.intent) {
        case INTENT.MINT_ONLY:
          tx = await this.mint(instructionId, need(i.native.to, "to"), amount);
          break;
        case INTENT.BURN_AND_MINT:
          tx = await this.transfer(instructionId, need(i.native.from, "from"), need(i.native.to, "to"), amount);
          break;
        case INTENT.BURN_ONLY:
          tx = await this.burn(instructionId, need(i.native.from, "from"), amount);
          break;
        default:
          throw new Error(`Unsupported intent ${i.csi.intent}`);
      }
    } catch (err) {
      if (err instanceof LedgerApiError && err.isDuplicate) {
        const receipt = await this.findReceipt(instructionId);
        if (receipt) return { chainRef: receipt.contractId, alreadyExecuted: true };
      }
      throw err;
    }
    return { chainRef: tx.updateId };
  }

  private async mint(instructionId: string, owner: string, amount: string) {
    const issuer = this.cfg.issuerParty;
    const [config, supply, account] = await Promise.all([this.issuerConfig(), this.supplyState(), this.account(owner)]);
    return this.cfg.ledger.submitAndWait({
      commandId: instructionId,
      actAs: [issuer],
      commands: [exercise(this.tid("Core", "Account"), account.contractId, "Account_Credit", {
        amount, supplyCid: supply.contractId, configCid: config.contractId, instructionId,
      })],
    });
  }

  private async transfer(instructionId: string, sender: string, recipient: string, amount: string) {
    const [senderAccount, recipientAccount, kyc, holdingCids] = await Promise.all([
      this.account(sender), this.account(recipient), this.kyc(recipient), this.selectHoldings(sender, amount),
    ]);
    return this.cfg.ledger.submitAndWait({
      commandId: instructionId,
      actAs: [sender, recipient],
      readAs: [this.cfg.issuerParty],
      commands: [exercise(this.tid("Core", "Account"), senderAccount.contractId, "Account_TransferTo", {
        recipient, recipientAccountCid: recipientAccount.contractId, kycCid: kyc.contractId, holdingCids, amount, instructionId,
      })],
    });
  }

  private async burn(instructionId: string, owner: string, amount: string) {
    const [config, supply, account, holdingCids] = await Promise.all([
      this.issuerConfig(), this.supplyState(), this.account(owner), this.selectHoldings(owner, amount),
    ]);
    return this.cfg.ledger.submitAndWait({
      commandId: instructionId,
      actAs: [owner],
      readAs: [this.cfg.issuerParty],
      commands: [exercise(this.tid("Core", "Account"), account.contractId, "Account_Debit", {
        holdingCids, amount, supplyCid: supply.contractId, configCid: config.contractId, instructionId,
      })],
    });
  }

  async isExecuted(instructionId: string): Promise<boolean> {
    return (await this.findReceipt(instructionId)) !== undefined;
  }

  async totalSupply(): Promise<bigint> {
    return fromDamlDecimal((await this.supplyState()).createArgument.totalSupply);
  }

  async balanceOf(holder: string): Promise<bigint> {
    const hs = await this.holdings(holder, false);
    return hs.reduce((a, h) => a + fromDamlDecimal(h.createArgument.amount), 0n);
  }

  async status(): Promise<AdapterStatus> {
    try {
      const end = await this.cfg.ledger.ledgerEnd();
      return { chain: this.chain, mode: this.mode, network: `Canton participant ${this.cfg.ledgerUrl}`, height: String(end), healthy: true };
    } catch (e) {
      return { chain: this.chain, mode: this.mode, network: `Canton participant ${this.cfg.ledgerUrl}`, height: "-", healthy: false, detail: String(e) };
    }
  }

  // --- ledger lookups ------------------------------------------------------

  private async findReceipt(instructionId: string): Promise<CreatedEvent | undefined> {
    const rs = await this.cfg.ledger.activeContracts(this.cfg.issuerParty, this.tid("Compliance", "SettlementReceipt"));
    return rs.find((r) => r.createArgument?.instructionId === instructionId);
  }

  private issuerConfig() {
    return this.one("IssuerConfig", this.cfg.issuerParty, this.tid("Core", "IssuerConfig"),
      (c) => c.issuer === this.cfg.issuerParty && c.symbol === this.cfg.symbol);
  }

  private supplyState() {
    return this.one("SupplyState", this.cfg.issuerParty, this.tid("Core", "SupplyState"),
      (c) => c.issuer === this.cfg.issuerParty && c.symbol === this.cfg.symbol);
  }

  private account(owner: string) {
    return this.one(`Account for ${owner}`, owner, this.tid("Core", "Account"),
      (c) => c.issuer === this.cfg.issuerParty && c.owner === owner && c.symbol === this.cfg.symbol);
  }

  private kyc(subject: string) {
    return this.one(`KycApproval for ${subject}`, subject, this.tid("Compliance", "KycApproval"),
      (c) => c.issuer === this.cfg.issuerParty && c.subject === subject);
  }

  private async holdings(owner: string, unlockedOnly: boolean): Promise<CreatedEvent[]> {
    const all = await this.cfg.ledger.activeContracts(owner, this.tid("Core", "Holding"));
    return all.filter((h) => {
      const c = h.createArgument;
      return c.issuer === this.cfg.issuerParty && c.owner === owner && c.symbol === this.cfg.symbol && (!unlockedOnly || c.locker === c.owner);
    });
  }

  /** Largest-first coin selection over unlocked holdings. */
  async selectHoldings(owner: string, amount: string): Promise<string[]> {
    const target = fromDamlDecimal(amount);
    const candidates = (await this.holdings(owner, true))
      .map((h) => ({ cid: h.contractId, raw: fromDamlDecimal(h.createArgument.amount) }))
      .sort((a, b) => (a.raw === b.raw ? 0 : a.raw > b.raw ? -1 : 1));
    const picked: string[] = [];
    let total = 0n;
    for (const c of candidates) {
      if (total >= target) break;
      picked.push(c.cid);
      total += c.raw;
    }
    if (total < target) throw new Error(`Insufficient unlocked balance for ${owner}`);
    return picked;
  }

  private async one(label: string, party: string, templateId: string, match: (a: any) => boolean): Promise<CreatedEvent> {
    const found = (await this.cfg.ledger.activeContracts(party, templateId)).filter((c) => match(c.createArgument));
    if (found.length === 0) throw new Error(`${label} not found on ledger`);
    if (found.length > 1) throw new Error(`${label} is ambiguous: ${found.length} active contracts`);
    return found[0];
  }
}

function exercise(templateId: string, contractId: string, choice: string, choiceArgument: Record<string, unknown>) {
  return { ExerciseCommand: { templateId, contractId, choice, choiceArgument } };
}

function need(v: string | undefined, f: string): string {
  if (!v) throw new Error(`Canton instruction is missing ${f}`);
  return v;
}
