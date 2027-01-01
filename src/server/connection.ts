import { Connection } from "@solana/web3.js";
import {
  SOLANA_RPC_ENDPOINT,
  warnIfUsingFallbackSolanaConfig,
} from "@/utils/solana";

warnIfUsingFallbackSolanaConfig();

// Under Alpenglow, finalized settles in ~150ms and matches confirmed.
export const connection = new Connection(SOLANA_RPC_ENDPOINT, {
  commitment: "finalized",
});
