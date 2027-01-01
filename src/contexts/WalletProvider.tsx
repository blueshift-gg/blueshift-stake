"use client";

import {
  ConnectionProvider,
  WalletModalProvider,
  WalletProvider,
} from "@solana/wallet-adapter";
import "@solana/wallet-adapter/styles.css";
import {
  getSolanaWalletChain,
  SOLANA_RPC_ENDPOINT,
  warnIfUsingFallbackSolanaConfig,
} from "@/utils/solana";

const CONNECTION_CONFIG = { commitment: "finalized" } as const;

const chain = getSolanaWalletChain();

warnIfUsingFallbackSolanaConfig();

export default function SolanaWalletProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <ConnectionProvider
      endpoint={SOLANA_RPC_ENDPOINT}
      config={CONNECTION_CONFIG}
    >
      <WalletProvider chain={chain} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
