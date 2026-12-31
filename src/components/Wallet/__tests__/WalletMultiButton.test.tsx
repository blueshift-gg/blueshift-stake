// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair } from "@solana/web3.js";

const mockUseWallet = vi.fn();
const mockUseWalletModal = vi.fn();

vi.mock("@solana/wallet-adapter", () => ({
  useWallet: () => mockUseWallet(),
  useWalletModal: () => mockUseWalletModal(),
}));

vi.mock("@blueshift-gg/ui-components", () => ({
  Button: ({
    label,
    disabled,
    onClick,
    className,
  }: {
    label?: string;
    disabled?: boolean;
    onClick?: () => void;
    className?: string;
  }) => (
    <button disabled={disabled} onClick={onClick} className={className}>
      {label}
    </button>
  ),
}));

import WalletMultiButton from "../WalletMultiButton";

describe("WalletMultiButton (@solana/wallet-adapter v3)", () => {
  let walletKey: Keypair;

  beforeAll(async () => {
    walletKey = await Keypair.generate();
  });

  it("renders Connect Wallet when disconnected and opens the modal on click", () => {
    const setVisible = vi.fn();
    mockUseWallet.mockReturnValue({
      publicKey: null,
      disconnect: vi.fn(),
      connected: false,
      connecting: false,
    });
    mockUseWalletModal.mockReturnValue({ visible: false, setVisible });

    render(<WalletMultiButton />);
    const button = screen.getByRole("button", { name: /Connect Wallet/i });
    expect(button).toBeEnabled();

    fireEvent.click(button);
    expect(setVisible).toHaveBeenCalledWith(true);
  });

  it("renders Connecting... and disables the button while connecting", () => {
    mockUseWallet.mockReturnValue({
      publicKey: null,
      disconnect: vi.fn(),
      connected: false,
      connecting: true,
    });
    mockUseWalletModal.mockReturnValue({ visible: false, setVisible: vi.fn() });

    render(<WalletMultiButton />);
    const button = screen.getByRole("button", { name: /Connecting\.\.\./i });
    expect(button).toBeDisabled();
  });

  it("renders shortened base58 publicKey when connected and disconnects on click", () => {
    const disconnect = vi.fn();
    const base58 = walletKey.publicKey.toBase58();
    const expectedLabel = `${base58.slice(0, 4)}...${base58.slice(-4)}`;

    mockUseWallet.mockReturnValue({
      publicKey: walletKey.publicKey,
      disconnect,
      connected: true,
      connecting: false,
    });
    mockUseWalletModal.mockReturnValue({ visible: false, setVisible: vi.fn() });

    render(<WalletMultiButton />);
    const button = screen.getByRole("button", { name: expectedLabel });
    expect(button).toBeEnabled();

    fireEvent.click(button);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
