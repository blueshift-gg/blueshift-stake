// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Authorized,
  Keypair,
  Lockup,
  PublicKey,
  StakeProgram,
  TransactionMessage,
  VersionedTransaction,
  type Blockhash,
  type TransactionInstruction,
} from "@solana/web3.js";
import { encodeBase64 } from "@/utils/solana";
import messages from "../../../../../messages/en/core.json";

const mockUseWallet = vi.fn();
const mockUseConnection = vi.fn();

const mockPrepareStakeMutateAsync = vi.fn();
const mockPrepareDeactivateMutateAsync = vi.fn();
const mockPrepareWithdrawMutateAsync = vi.fn();
const mockPrepareMergeMutateAsync = vi.fn();

const mockBalanceInvalidate = vi.fn().mockResolvedValue(undefined);
const mockPoolsByAuthorityInvalidate = vi.fn().mockResolvedValue(undefined);
const mockPoolInvalidate = vi.fn().mockResolvedValue(undefined);

const mockBalanceUseQuery = vi.fn();
const mockSolPriceUseQuery = vi.fn();
const mockPoolsByAuthorityUseQuery = vi.fn();
const mockPoolUseQuery = vi.fn();

vi.mock("@solana/wallet-adapter", () => ({
  useWallet: () => mockUseWallet(),
  useConnection: () => mockUseConnection(),
  useWalletModal: () => ({ visible: false, setVisible: vi.fn() }),
}));

vi.mock("@blueshift-gg/ui-components", () => ({
  Button: ({
    label,
    disabled,
    loading,
    onClick,
    className,
  }: {
    label?: string;
    disabled?: boolean;
    loading?: boolean;
    onClick?: () => void;
    className?: string;
  }) => (
    <button
      disabled={disabled || loading}
      onClick={onClick}
      className={className}
    >
      {label}
    </button>
  ),
}));

vi.mock("@/utils/trpc", () => ({
  trpc: {
    useUtils: () => ({
      stake: {
        balance: { invalidate: mockBalanceInvalidate },
        poolsByAuthority: { invalidate: mockPoolsByAuthorityInvalidate },
        pool: { invalidate: mockPoolInvalidate },
      },
    }),
    stake: {
      balance: { useQuery: (...args: unknown[]) => mockBalanceUseQuery(...args) },
      solPrice: { useQuery: (...args: unknown[]) => mockSolPriceUseQuery(...args) },
      poolsByAuthority: {
        useQuery: (...args: unknown[]) => mockPoolsByAuthorityUseQuery(...args),
      },
      pool: { useQuery: (...args: unknown[]) => mockPoolUseQuery(...args) },
      prepareStakeTransaction: {
        useMutation: () => ({ mutateAsync: mockPrepareStakeMutateAsync }),
      },
      prepareDeactivateStakeTransaction: {
        useMutation: () => ({ mutateAsync: mockPrepareDeactivateMutateAsync }),
      },
      prepareWithdrawStakeTransaction: {
        useMutation: () => ({ mutateAsync: mockPrepareWithdrawMutateAsync }),
      },
      prepareMergeStakeTransaction: {
        useMutation: () => ({ mutateAsync: mockPrepareMergeMutateAsync }),
      },
    },
  },
}));

import StakeWidget from "../StakeWidget";

const RECENT_BLOCKHASH = "11111111111111111111111111111111" as Blockhash;
const SERVER_LAST_VALID_BLOCK_HEIGHT = 350_000_000;
const FALLBACK_LAST_VALID_BLOCK_HEIGHT = 350_000_123n;

async function buildV1WireBase64(params: {
  payerKey: PublicKey;
  instructions: TransactionInstruction[];
  signers?: Keypair[];
}): Promise<string> {
  const message = new TransactionMessage({
    payerKey: params.payerKey,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: params.instructions,
    transactionConfig: {
      computeUnitLimit: 100_000,
      loadedAccountsDataSizeLimit: 524_288,
    },
  }).compileToV1Message();
  const tx = new VersionedTransaction(message);
  if (params.signers?.length) {
    await tx.sign(params.signers, {
      lastValidBlockHeight: BigInt(SERVER_LAST_VALID_BLOCK_HEIGHT),
    });
  }
  return encodeBase64(tx.serialize());
}

async function verifyAllSignatures(tx: VersionedTransaction): Promise<boolean> {
  const signerKeys = tx.message.staticAccountKeys.slice(
    0,
    tx.message.header.numRequiredSignatures
  );
  if (tx.signatures.length !== signerKeys.length) {
    return false;
  }
  const messageBytes = tx.message.serialize();
  for (let i = 0; i < signerKeys.length; i += 1) {
    const signature = tx.signatures[i];
    if (!signature || !signature.some((byte) => byte !== 0)) {
      return false;
    }
    if (!(await signerKeys[i].verifySignature(signature, messageBytes))) {
      return false;
    }
  }
  return true;
}

function renderStakeWidget() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <StakeWidget />
    </NextIntlClientProvider>
  );
}

describe("StakeWidget (Web3.js v3 & Wallet Adapter v3)", () => {
  let user: Keypair;
  let validatorVote: Keypair;
  let stakeA: PublicKey;
  let stakeB: PublicKey;
  let sendRawTransaction: ReturnType<typeof vi.fn>;
  let getLatestBlockhash: ReturnType<typeof vi.fn>;
  let confirmTransaction: ReturnType<typeof vi.fn>;
  let signTransaction: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    user = await Keypair.generate();
    validatorVote = await Keypair.generate();
    stakeA = (await Keypair.generate()).publicKey;
    stakeB = (await Keypair.generate()).publicKey;
  });

  beforeEach(() => {
    sendRawTransaction = vi.fn().mockResolvedValue("5mockSignature123");
    getLatestBlockhash = vi.fn().mockResolvedValue({
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: FALLBACK_LAST_VALID_BLOCK_HEIGHT,
    });
    confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });
    signTransaction = vi.fn(async (tx: VersionedTransaction) => {
      await tx.sign([user]);
      return tx;
    });

    mockUseWallet.mockReturnValue({
      publicKey: user.publicKey,
      signTransaction,
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
    });
    mockUseConnection.mockReturnValue({
      connection: {
        sendRawTransaction,
        getLatestBlockhash,
        confirmTransaction,
      },
    });
    mockBalanceUseQuery.mockReturnValue({
      data: { balance: 10 },
      status: "success",
      fetchStatus: "idle",
    });
    mockSolPriceUseQuery.mockReturnValue({ data: { price: 150 } });
    mockPoolsByAuthorityUseQuery.mockReturnValue({
      data: [
        {
          address: stakeA.toBase58(),
          amountStaked: 3,
          stakingAuthority: user.publicKey.toBase58(),
          withdrawAuthority: user.publicKey.toBase58(),
        },
        {
          address: stakeB.toBase58(),
          amountStaked: 2,
          stakingAuthority: user.publicKey.toBase58(),
          withdrawAuthority: user.publicKey.toBase58(),
        },
      ],
    });
    mockPoolUseQuery.mockReturnValue({ data: undefined });
  });

  it("decodes, signs, serializes, sends, and confirms txv1 stake transactions using server lifetime metadata", async () => {
    const newStake = await Keypair.generate();
    const wireBase64 = await buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: [
        ...StakeProgram.createAccount({
          fromPubkey: user.publicKey,
          stakePubkey: newStake.publicKey,
          authorized: new Authorized(user.publicKey, user.publicKey),
          lockup: new Lockup(0, 0, user.publicKey),
          lamports: 1_500_000_000,
        }).instructions,
        ...StakeProgram.delegate({
          stakePubkey: newStake.publicKey,
          authorizedPubkey: user.publicKey,
          votePubkey: validatorVote.publicKey,
        }).instructions,
      ],
      signers: [newStake],
    });

    mockPrepareStakeMutateAsync.mockResolvedValue({
      success: true,
      transaction: wireBase64,
      stakeAccount: newStake.publicKey.toBase58(),
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });

    renderStakeWidget();

    const input = screen.getByPlaceholderText("0.00");
    fireEvent.change(input, { target: { value: "1.5" } });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Stake transaction submitted.")
      ).toBeInTheDocument();
    });

    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      amount: 1.5,
    });
    expect(signTransaction).toHaveBeenCalledTimes(1);
    const passedTx = signTransaction.mock.calls[0][0] as VersionedTransaction;
    expect(passedTx).toBeInstanceOf(VersionedTransaction);
    expect(passedTx.version).toBe(1);
    expect(passedTx.serialize()[0]).toBe(0x81);
    expect(await verifyAllSignatures(passedTx)).toBe(true);

    expect(sendRawTransaction).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.objectContaining({
        skipPreflight: false,
        preflightCommitment: "finalized",
      })
    );
    expect(getLatestBlockhash).not.toHaveBeenCalled();
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "5mockSignature123",
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
      },
      "finalized"
    );
    expect(
      screen.getByRole("link", { name: /View on Solana Explorer/i })
    ).toHaveAttribute(
      "href",
      expect.stringContaining("/5mockSignature123")
    );
    expect(mockBalanceInvalidate).toHaveBeenCalledWith({
      address: user.publicKey.toBase58(),
    });
    expect(mockPoolsByAuthorityInvalidate).toHaveBeenCalledWith({
      stakingAuthority: user.publicKey.toBase58(),
    });
  });

  it("handles withdraw flow and falls back to getLatestBlockhash when server omits lifetime fields", async () => {
    mockPoolUseQuery.mockReturnValue({
      data: {
        address: stakeA.toBase58(),
        amountStaked: 3,
        delegatedStake: 3,
        withdrawableAmount: 3,
        activeStake: 0,
        inactiveStake: 3,
        status: "inactive",
        rentExemptReserve: 0.00228288,
        stakingAuthority: user.publicKey.toBase58(),
        withdrawAuthority: user.publicKey.toBase58(),
        deactivationEpoch: "1000",
      },
    });

    const withdrawBase64 = await buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.withdraw({
        stakePubkey: stakeA,
        authorizedPubkey: user.publicKey,
        toPubkey: user.publicKey,
        lamports: 3_000_000_000,
      }).instructions,
    });

    mockPrepareWithdrawMutateAsync.mockResolvedValue({
      success: true,
      transaction: withdrawBase64,
    });

    renderStakeWidget();
    fireEvent.click(screen.getByRole("button", { name: "Unstake" }));
    fireEvent.change(screen.getByLabelText("Stake Account"), {
      target: { value: stakeA.toBase58() },
    });

    fireEvent.click(screen.getByRole("button", { name: /Withdraw 3\.0000 SOL/i }));

    await waitFor(() => {
      expect(screen.getByText(/Successfully withdrew 3 SOL!/i)).toBeInTheDocument();
    });
    expect(mockPrepareWithdrawMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeA.toBase58(),
    });
    expect(sendRawTransaction).toHaveBeenCalledWith(expect.any(Uint8Array), {
      skipPreflight: false,
      preflightCommitment: "finalized",
    });
    expect(getLatestBlockhash).toHaveBeenCalledWith("finalized");
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "5mockSignature123",
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: FALLBACK_LAST_VALID_BLOCK_HEIGHT,
      },
      "finalized"
    );
    expect(mockPoolInvalidate).toHaveBeenCalledWith({
      address: stakeA.toBase58(),
    });
  });

  it("handles merge flow and displays errors when preparation fails", async () => {
    const mergeBase64 = await buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.merge({
        stakePubkey: stakeB,
        authorizedPubkey: user.publicKey,
        sourceStakePubKey: stakeA,
      }).instructions,
    });

    mockPrepareMergeMutateAsync.mockResolvedValueOnce({
      success: true,
      transaction: mergeBase64,
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });

    renderStakeWidget();
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    fireEvent.change(screen.getByLabelText("Source Account"), {
      target: { value: stakeA.toBase58() },
    });
    fireEvent.change(screen.getByLabelText("Destination Account"), {
      target: { value: stakeB.toBase58() },
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Merge" })[1]);

    await waitFor(() => {
      expect(
        screen.getByText("Successfully merged stake accounts")
      ).toBeInTheDocument();
    });
    expect(mockPrepareMergeMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      sourceStakeAddress: stakeA.toBase58(),
      destinationStakeAddress: stakeB.toBase58(),
    });
    expect(getLatestBlockhash).not.toHaveBeenCalled();
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "5mockSignature123",
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
      },
      "finalized"
    );

    // Error state on failed preparation
    mockPrepareMergeMutateAsync.mockResolvedValueOnce({
      success: false,
      error: "Stake accounts cannot be merged right now.",
    });
    fireEvent.change(screen.getByLabelText("Source Account"), {
      target: { value: stakeA.toBase58() },
    });
    fireEvent.change(screen.getByLabelText("Destination Account"), {
      target: { value: stakeB.toBase58() },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Merge" })[1]);

    await waitFor(() => {
      expect(
        screen.getByText("Stake accounts cannot be merged right now.")
      ).toBeInTheDocument();
    });
  });

  it("surfaces wallet errors when the connected wallet does not support transaction version 1", async () => {
    const newStake = await Keypair.generate();
    const wireBase64 = await buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.delegate({
        stakePubkey: newStake.publicKey,
        authorizedPubkey: user.publicKey,
        votePubkey: validatorVote.publicKey,
      }).instructions,
    });

    mockPrepareStakeMutateAsync.mockResolvedValueOnce({
      success: true,
      transaction: wireBase64,
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });
    signTransaction.mockRejectedValueOnce(
      new Error("The wallet does not support transaction version 1.")
    );

    renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText("The wallet does not support transaction version 1.")
      ).toBeInTheDocument();
    });
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });
});
