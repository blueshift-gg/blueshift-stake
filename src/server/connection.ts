import { Connection } from "@solana/web3.js";
import { SOLANA_RPC_ENDPOINT } from "@/utils/solana";

if (
  !process.env.NEXT_PUBLIC_RPC_ENDPOINT &&
  process.env.NODE_ENV === "development"
) {
  console.warn(
    "NEXT_PUBLIC_RPC_ENDPOINT is not set; falling back to default mainnet endpoint."
  );
}

// Under Alpenglow, finalized settles in ~150ms and matches confirmed.
export const connection = new Connection(SOLANA_RPC_ENDPOINT, {
  commitment: "finalized",
});
