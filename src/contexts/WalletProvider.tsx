"use client";

import {
  ConnectionProvider,
  WalletModalProvider,
  WalletProvider,
} from "@solana/wallet-adapter";
import "@solana/wallet-adapter/styles.css";
import { resolveSolanaChain, SOLANA_RPC_ENDPOINT } from "@/utils/solana";

const CONNECTION_CONFIG = { commitment: "finalized" } as const;

const endpoint = process.env.NEXT_PUBLIC_RPC_ENDPOINT || SOLANA_RPC_ENDPOINT;
const chain = resolveSolanaChain(
  process.env.NEXT_PUBLIC_SOLANA_EXPLORER_CLUSTER || endpoint
);

if (
  !process.env.NEXT_PUBLIC_RPC_ENDPOINT &&
  process.env.NODE_ENV === "development"
) {
  console.warn(
    "NEXT_PUBLIC_RPC_ENDPOINT is not set; falling back to default mainnet endpoint."
  );
}

export default function SolanaWalletProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <ConnectionProvider endpoint={endpoint} config={CONNECTION_CONFIG}>
      <WalletProvider chain={chain} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
