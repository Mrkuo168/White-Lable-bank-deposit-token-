import { readFileSync } from "node:fs";
import { getAddress, keccak256, toUtf8Bytes } from "ethers";
import { sha256Hex } from "../util.js";
import { CHAIN, ChainKind } from "../chains/types.js";

export interface Wallet {
  id: string;
  name: string;
  kind: "HQ" | "BRANCH";
  whitelisted: boolean;
  note?: string;
  besuAddress: string;
  cantonParty: string;
}

export function nativeId(w: Wallet, chain: ChainKind): string {
  return chain === CHAIN.BESU ? w.besuAddress : w.cantonParty;
}

/** Deterministic placeholder ids for sim mode. */
export function simBesuAddress(id: string): string {
  return getAddress("0x" + keccak256(toUtf8Bytes("DEMOBANK_WALLET_V1:" + id)).slice(-40));
}

export function simCantonParty(hint: string): string {
  return `${hint}::1220${sha256Hex("DEMOBANK_PARTY_V1:" + hint)}`;
}

const PARTY_HINT: Record<string, string> = {
  HQ: "DemoHQ",
  "BR-EAST": "DemoBranchEast",
  "BR-WEST": "DemoBranchWest",
  "BR-NORTH": "DemoBranchNorth",
  "BR-SOUTH": "DemoBranchSouth",
};

export interface WalletSources {
  walletsFile: string;
  /** JSON { walletId: "0x..." } for live Besu. */
  besuAddresses?: Record<string, string>;
  /** JSON { walletId: "party::1220...", issuer, regulator } for live Canton (canton-localnet/parties.json). */
  cantonParties?: Record<string, string>;
}

export class WalletRegistry {
  private readonly byId = new Map<string, Wallet>();

  constructor(wallets: Wallet[]) {
    for (const w of wallets) this.byId.set(w.id, w);
  }

  static load(src: WalletSources): WalletRegistry {
    const raw = JSON.parse(readFileSync(src.walletsFile, "utf8")).wallets as Array<Omit<Wallet, "besuAddress" | "cantonParty">>;
    return new WalletRegistry(
      raw.map((w) => ({
        ...w,
        besuAddress: src.besuAddresses?.[w.id] ? getAddress(src.besuAddresses[w.id]) : simBesuAddress(w.id),
        cantonParty: src.cantonParties?.[w.id] ?? simCantonParty(PARTY_HINT[w.id] ?? w.id.replace(/[^A-Za-z0-9]/g, "")),
      }))
    );
  }

  get(id: string): Wallet | undefined {
    return this.byId.get(id);
  }

  all(): Wallet[] {
    return [...this.byId.values()];
  }

  hq(): Wallet {
    const hq = this.all().find((w) => w.kind === "HQ");
    if (!hq) throw new Error("No HQ custody wallet configured");
    return hq;
  }
}
