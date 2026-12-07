import { getAddress } from "ethers";
import {
  BESU_CHAIN_ID,
  CANTON_CHAIN_ID,
  cantonInstrumentAddress,
  cantonPartyAddress,
  cantonVerifyingContract,
  isCantonPartyId,
} from "./csi.js";
import { CHAIN, ChainKind } from "./types.js";

/**
 * How one ledger appears inside a CSI: its EIP-712 signing domain, the asset
 * reference, and how a native holder id maps to an address-typed CSI field.
 */
export interface ChainProfile {
  chain: ChainKind;
  chainId: number;
  verifyingContract: string;
  /** Asset as an address in the CSI. */
  csiAsset: string;
  /** Native asset id: Besu token address, or Canton instrument symbol. */
  nativeAsset: string;
  toCsiParty(nativeHolder: string): string;
}

export function besuProfile(cfg: { chainId?: number; settlementContract: string; tokenAddress: string }): ChainProfile {
  return {
    chain: CHAIN.BESU,
    chainId: cfg.chainId ?? BESU_CHAIN_ID,
    verifyingContract: getAddress(cfg.settlementContract),
    csiAsset: getAddress(cfg.tokenAddress),
    nativeAsset: getAddress(cfg.tokenAddress),
    toCsiParty: (holder) => getAddress(holder),
  };
}

export function cantonProfile(cfg: { issuerParty: string; symbol: string }): ChainProfile {
  return {
    chain: CHAIN.CANTON,
    chainId: CANTON_CHAIN_ID,
    verifyingContract: cantonVerifyingContract(cfg.issuerParty),
    csiAsset: cantonInstrumentAddress(cfg.issuerParty, cfg.symbol),
    nativeAsset: cfg.symbol,
    toCsiParty: (party) => {
      if (!isCantonPartyId(party)) throw new Error(`Not a Canton party id: ${party}`);
      return cantonPartyAddress(party);
    },
  };
}
