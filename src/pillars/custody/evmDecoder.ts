import { getAddress, Interface, Transaction } from "ethers";
import { LedgerIntent, toMinor } from "../../ports/intent.js";
import type { UnsignedPayload } from "../../ports/ledger.js";
import type { PayloadDecoder } from "./decoders.js";

/**
 * Gate 2 decoder for EVM (Besu / FISC / Ethereum L2) payloads carrying a
 * DepositTokenV2 call (D-4: no EIP-712, no relayer — the issuer / operator
 * key signs the chain transaction itself).
 *
 * Payload convention (shared with the R2 EVM adapter):
 *   chainPayload = base64 of the EIP-2718 unsigned serialized transaction
 *   digests[i]   = keccak256(unsignedSerialized)  (= tx.unsignedHash)
 *   algo         = SECP256K1
 *   intentId     → bytes32 = UUID's 16 bytes, left-padded with zeros
 *
 * It re-derives everything from the bytes; `decodedIntent` from L1 is ignored.
 */

export const DEPOSIT_TOKEN_V2_ABI = [
  "function mint(bytes32 intentId, address to, uint256 amount)",
  "function burnFrom(bytes32 intentId, address from, uint256 amount)",
  "function transferWithIntent(bytes32 intentId, address to, uint256 amount)",
];
const iface = new Interface(DEPOSIT_TOKEN_V2_ABI);

export function intentIdBytes32(intentId: string): string {
  let hex = "";
  for (const c of intentId) if (c !== "-") hex += c;
  if (hex.length !== 32 || Buffer.from(hex, "hex").length !== 16) throw new Error(`intentId is not a UUID: ${intentId}`);
  return "0x" + hex.toLowerCase().padStart(64, "0");
}

export interface EvmDecoderOptions {
  chainId: bigint;
  /** DepositTokenV2 contract address of a logical asset (from the asset binding). */
  tokenOf(asset: string): string | undefined;
  /** EVM address of a logical party (from the account registry). */
  addressOf(party: string): string | undefined;
  /** EVM address of the key that must sign (sender check for TRANSFER). */
  signerAddressOf?(keyRef: string): string | undefined;
}

export function evmTokenDecoder(opts: EvmDecoderOptions): PayloadDecoder {
  return {
    family: "EVM",
    compare(p: UnsignedPayload, intent: LedgerIntent): string[] {
      const out: string[] = [];
      let tx: Transaction;
      try {
        tx = Transaction.from("0x" + Buffer.from(p.chainPayload, "base64").toString("hex"));
      } catch {
        return ["chainPayload is not an EVM transaction"];
      }
      if (tx.signature) out.push("payload is already signed");
      if (p.algo !== "SECP256K1") out.push(`algo ${p.algo} ≠ SECP256K1`);
      const h = tx.unsignedHash.slice(2).toLowerCase();
      if (p.digests.length === 0 || p.digests.some((d) => d.toLowerCase() !== h)) out.push("digest ≠ keccak256(unsigned transaction)");
      if (tx.chainId !== opts.chainId) out.push(`chainId ${tx.chainId} ≠ ${opts.chainId}`);
      if (tx.value !== 0n) out.push("transaction sends native value");
      if (intent.contract) return [...out, "EVM decoder covers MINT / BURN / TRANSFER only; contract calls refused (fail-closed)"];
      if (intent.legs.length !== 1) return [...out, `${intent.legs.length} legs; one DepositTokenV2 call carries one leg`];
      const leg = intent.legs[0];
      const token = opts.tokenOf(leg.asset ?? intent.asset);
      if (!token) return [...out, `no token contract bound for ${leg.asset ?? intent.asset}`];
      if (!tx.to || getAddress(tx.to) !== getAddress(token)) out.push("transaction is not to the asset's token contract");
      let call;
      try {
        call = iface.parseTransaction({ data: tx.data });
      } catch {
        call = null;
      }
      if (!call) return [...out, "calldata is not a DepositTokenV2 mint / burnFrom / transferWithIntent"];
      const want = intent.type === "MINT" ? "mint" : intent.type === "BURN" ? "burnFrom" : intent.type === "TRANSFER" ? "transferWithIntent" : "";
      if (call.name !== want) out.push(`call ${call.name} ≠ ${want || intent.type}`);
      try {
        if (String(call.args[0]).toLowerCase() !== intentIdBytes32(intent.intentId)) out.push("intentId differs");
      } catch (e) {
        out.push((e as Error).message);
      }
      const party = intent.type === "BURN" ? leg.from : leg.to;
      const addr = opts.addressOf(party);
      if (!addr) out.push(`no address for ${party}`);
      else if (getAddress(String(call.args[1])) !== getAddress(addr)) out.push(intent.type === "BURN" ? "from differs" : "to differs");
      let minor: bigint | undefined;
      try {
        minor = toMinor(leg.amount, leg.scale);
      } catch {
        out.push("bad amount");
      }
      if (minor !== undefined && BigInt(call.args[2]) !== minor) out.push("amount differs");
      if (intent.type === "TRANSFER" && opts.signerAddressOf) {
        const from = opts.addressOf(leg.from);
        const signer = p.signerKeyRefs.length === 1 ? opts.signerAddressOf(p.signerKeyRefs[0]) : undefined;
        if (!from || !signer || getAddress(from) !== getAddress(signer)) out.push("sender key does not control leg.from");
      }
      return out;
    },
  };
}
