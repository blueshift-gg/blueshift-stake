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
  TransactionExpiredBlockheightExceededError,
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

function buildV1WireBase64(params: {
  payerKey: PublicKey;
  instructions: TransactionInstruction[];
}): string {
  const message = new TransactionMessage({
    payerKey: params.payerKey,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: params.instructions,
    transactionConfig: {
      computeUnitLimit: 100_000,
      loadedAccountsDataSizeLimit: 524_288,
    },
  }).compileToV1Message();
  return encodeBase64(new VersionedTransaction(message).serialize());
}

function buildLegacyWireBase64(params: {
  payerKey: PublicKey;
  instructions: TransactionInstruction[];
}): string {
  const message = new TransactionMessage({
    payerKey: params.payerKey,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: params.instructions,
  }).compileToLegacyMessage();
  return encodeBase64(new VersionedTransaction(message).serialize());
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
  let sentWireBytes: Uint8Array[];
  let sendTransaction: ReturnType<typeof vi.fn>;
  let confirmTransaction: ReturnType<typeof vi.fn>;
  let mockConnection: { confirmTransaction: ReturnType<typeof vi.fn> };

  beforeAll(async () => {
    user = await Keypair.generate();
    validatorVote = await Keypair.generate();
    stakeA = (await Keypair.generate()).publicKey;
    stakeB = (await Keypair.generate()).publicKey;
  });

  beforeEach(() => {
    sentWireBytes = [];
    confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });
    mockConnection = { confirmTransaction };
    sendTransaction = vi.fn(async (tx: VersionedTransaction) => {
      // Clone via wire serialization (never mutate input tx in place)
      const cloned = VersionedTransaction.deserialize(tx.serialize());
      await cloned.sign([user]);
      const wire = cloned.serialize();
      sentWireBytes.push(wire);
      return "5mockSignature123";
    });

    // Omit signTransaction to prove signAndSendTransaction-only wallets work seamlessly
    mockUseWallet.mockReturnValue({
      publicKey: user.publicKey,
      signer: {},
      sendTransaction,
      supportedTransactionVersions: new Set<string | number>(["legacy", 0, 1]),
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
    });
    mockUseConnection.mockReturnValue({ connection: mockConnection });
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

  it("sends single-signer txv1 stake transactions via useWallet().sendTransaction and confirms at finalized", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:00112233445566778899aabb",
      StakeProgram.programId
    );
    const wireBase64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: [
        ...StakeProgram.createAccountWithSeed({
          fromPubkey: user.publicKey,
          stakePubkey: newStake,
          basePubkey: user.publicKey,
          seed: "stake:00112233445566778899aabb",
          authorized: new Authorized(user.publicKey, user.publicKey),
          lockup: new Lockup(0, 0, user.publicKey),
          lamports: 1_500_000_000n,
        }).instructions,
        ...StakeProgram.delegate({
          stakePubkey: newStake,
          authorizedPubkey: user.publicKey,
          votePubkey: validatorVote.publicKey,
        }).instructions,
      ],
    });

    mockPrepareStakeMutateAsync.mockResolvedValue({
      success: true,
      transaction: wireBase64,
      stakeAccount: newStake.toBase58(),
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });

    renderStakeWidget();

    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Stake transaction submitted.")
      ).toBeInTheDocument();
    });

    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      amount: 1.5,
      transactionVersion: "v1",
    });
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.any(VersionedTransaction),
      mockConnection,
      { skipPreflight: false, preflightCommitment: "finalized" }
    );
    expect(sentWireBytes).toHaveLength(1);
    expect(sentWireBytes[0][0]).toBe(0x81);
    const signedTx = VersionedTransaction.deserialize(sentWireBytes[0]);
    expect(signedTx.version).toBe(1);
    expect(signedTx.message.header.numRequiredSignatures).toBe(1);
    expect(await verifyAllSignatures(signedTx)).toBe(true);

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
    ).toHaveAttribute("href", expect.stringContaining("/5mockSignature123"));
    expect(mockBalanceInvalidate).toHaveBeenCalledWith({
      address: user.publicKey.toBase58(),
    });
    expect(mockPoolsByAuthorityInvalidate).toHaveBeenCalledWith({
      stakingAuthority: user.publicKey.toBase58(),
    });
  });

  it("handles deactivate flow on the Unstake tab via sendTransaction", async () => {
    mockPoolUseQuery.mockReturnValue({
      data: {
        address: stakeA.toBase58(),
        amountStaked: 3,
        delegatedStake: 3,
        withdrawableAmount: 0,
        activeStake: 3,
        inactiveStake: 0,
        status: "active",
        rentExemptReserve: 0.00228288,
        stakingAuthority: user.publicKey.toBase58(),
        withdrawAuthority: user.publicKey.toBase58(),
        deactivationEpoch: "18446744073709551615",
      },
    });

    const deactivateBase64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.deactivate({
        stakePubkey: stakeA,
        authorizedPubkey: user.publicKey,
      }).instructions,
    });
    mockPrepareDeactivateMutateAsync.mockResolvedValue({
      success: true,
      transaction: deactivateBase64,
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });

    renderStakeWidget();
    fireEvent.click(screen.getByRole("button", { name: "Unstake" }));
    fireEvent.change(screen.getByLabelText("Stake Account"), {
      target: { value: stakeA.toBase58() },
    });
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.25" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Undelegate Stake/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Successfully deactivated 1\.25 SOL!/i)
      ).toBeInTheDocument();
    });
    expect(mockPrepareDeactivateMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeA.toBase58(),
      withdrawAmount: 1.25,
      transactionVersion: "v1",
    });
    expect(sentWireBytes).toHaveLength(1);
    expect(sentWireBytes[0][0]).toBe(0x81);
    expect(mockPoolInvalidate).toHaveBeenCalledWith({
      address: stakeA.toBase58(),
    });
  });

  it("handles withdraw flow on the Unstake tab using server lifetime metadata", async () => {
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

    const withdrawBase64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.withdraw({
        stakePubkey: stakeA,
        authorizedPubkey: user.publicKey,
        toPubkey: user.publicKey,
        lamports: 3_000_000_000n,
      }).instructions,
    });

    mockPrepareWithdrawMutateAsync.mockResolvedValue({
      success: true,
      transaction: withdrawBase64,
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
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
      transactionVersion: "v1",
    });
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "5mockSignature123",
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
      },
      "finalized"
    );
    expect(mockPoolInvalidate).toHaveBeenCalledWith({
      address: stakeA.toBase58(),
    });
  });

  it("handles merge flow and displays errors when preparation fails", async () => {
    const mergeBase64 = buildV1WireBase64({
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
      transactionVersion: "v1",
    });
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "5mockSignature123",
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
      },
      "finalized"
    );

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

  it("shows an error and keeps input when confirmTransaction resolves with an on-chain error", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:deadbeef0011223344556677",
      StakeProgram.programId
    );
    const wireBase64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.delegate({
        stakePubkey: newStake,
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
    confirmTransaction.mockResolvedValueOnce({
      value: { err: { InstructionError: [0, "Custom"] } },
    });

    renderStakeWidget();
    const input = screen.getByPlaceholderText("0.00") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1.5" } });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Transaction failed on-chain/i)
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Stake transaction submitted.")
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /View on Solana Explorer/i })
    ).toHaveAttribute("href", expect.stringContaining("/5mockSignature123"));
    expect(mockBalanceInvalidate).not.toHaveBeenCalled();
    expect(mockPoolsByAuthorityInvalidate).not.toHaveBeenCalled();
    expect(input.value).toBe("1.5");
  });

  it("shows timeout warning with Explorer link on TransactionExpiredBlockheightExceededError", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:feedface0011223344556677",
      StakeProgram.programId
    );
    const wireBase64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.delegate({
        stakePubkey: newStake,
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
    confirmTransaction.mockRejectedValueOnce(
      new TransactionExpiredBlockheightExceededError("5mockSignature123")
    );

    renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText(
          "Transaction was submitted, but confirmation timed out. Check Solana Explorer before retrying."
        )
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /View on Solana Explorer/i })
    ).toHaveAttribute("href", expect.stringContaining("/5mockSignature123"));
    expect(mockBalanceInvalidate).not.toHaveBeenCalled();
  });

  it("reports read-only wallet accounts without calling prepareStakeTransaction", async () => {
    mockUseWallet.mockReturnValue({
      publicKey: user.publicKey,
      signer: null,
      sendTransaction,
      supportedTransactionVersions: new Set<string | number>(),
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
    });

    renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Connected wallet account cannot sign transactions.")
      ).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("prevents duplicate submissions on synchronous double-click", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:cafebabe0011223344556677",
      StakeProgram.programId
    );
    const wireBase64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.delegate({
        stakePubkey: newStake,
        authorizedPubkey: user.publicKey,
        votePubkey: validatorVote.publicKey,
      }).instructions,
    });
    let resolvePrepare!: (value: unknown) => void;
    mockPrepareStakeMutateAsync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrepare = resolve;
        })
    );

    renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    const button = screen.getByRole("button", { name: /Stake SOL/i });
    fireEvent.click(button);
    fireEvent.click(button);

    resolvePrepare({
      success: true,
      transaction: wireBase64,
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });

    await waitFor(() => {
      expect(
        screen.getByText("Stake transaction submitted.")
      ).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledTimes(1);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("falls back to legacy transactions when connected wallet does not advertise version 1", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:1234567890abcdef12345678",
      StakeProgram.programId
    );
    const legacyBase64 = buildLegacyWireBase64({
      payerKey: user.publicKey,
      instructions: [
        ...StakeProgram.createAccountWithSeed({
          fromPubkey: user.publicKey,
          stakePubkey: newStake,
          basePubkey: user.publicKey,
          seed: "stake:1234567890abcdef12345678",
          authorized: new Authorized(user.publicKey, user.publicKey),
          lockup: new Lockup(0, 0, user.publicKey),
          lamports: 1_500_000_000n,
        }).instructions,
        ...StakeProgram.delegate({
          stakePubkey: newStake,
          authorizedPubkey: user.publicKey,
          votePubkey: validatorVote.publicKey,
        }).instructions,
      ],
    });
    mockPrepareStakeMutateAsync.mockResolvedValueOnce({
      success: true,
      transaction: legacyBase64,
      stakeAccount: newStake.toBase58(),
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });
    mockUseWallet.mockReturnValue({
      publicKey: user.publicKey,
      signer: {},
      sendTransaction,
      supportedTransactionVersions: new Set<string | number>(["legacy", 0]),
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
    });

    renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Stake transaction submitted.")
      ).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      amount: 1.5,
      transactionVersion: "legacy",
    });
    expect(sentWireBytes).toHaveLength(1);
    expect(sentWireBytes[0][0]).toBe(1);
    const signedTx = VersionedTransaction.deserialize(sentWireBytes[0]);
    expect(signedTx.version).toBe("legacy");
    expect(signedTx.message.header.numRequiredSignatures).toBe(1);
    expect(await verifyAllSignatures(signedTx)).toBe(true);
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "5mockSignature123",
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
      },
      "finalized"
    );
  });

  it("fails safe to legacy when supportedTransactionVersions is null while connected", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:aabbccddeeff001122334455",
      StakeProgram.programId
    );
    const legacyBase64 = buildLegacyWireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.delegate({
        stakePubkey: newStake,
        authorizedPubkey: user.publicKey,
        votePubkey: validatorVote.publicKey,
      }).instructions,
    });
    mockPrepareStakeMutateAsync.mockResolvedValueOnce({
      success: true,
      transaction: legacyBase64,
      stakeAccount: newStake.toBase58(),
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });
    mockUseWallet.mockReturnValue({
      publicKey: user.publicKey,
      signer: {},
      sendTransaction,
      supportedTransactionVersions: null,
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
    });

    renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Stake transaction submitted.")
      ).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledWith({
      walletAddress: user.publicKey.toBase58(),
      amount: 1.5,
      transactionVersion: "legacy",
    });
    expect(sentWireBytes).toHaveLength(1);
    expect(sentWireBytes[0][0]).toBe(1);
  });

  it("invalidates an in-flight v1 preparation when switching to a legacy wallet with the same address", async () => {
    const newStake = await PublicKey.createWithSeed(
      user.publicKey,
      "stake:554433221100ffeeddccbbaa",
      StakeProgram.programId
    );
    const v1Base64 = buildV1WireBase64({
      payerKey: user.publicKey,
      instructions: StakeProgram.delegate({
        stakePubkey: newStake,
        authorizedPubkey: user.publicKey,
        votePubkey: validatorVote.publicKey,
      }).instructions,
    });
    let resolvePrepare!: (value: unknown) => void;
    mockPrepareStakeMutateAsync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrepare = resolve;
        })
    );

    const { rerender } = renderStakeWidget();
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledTimes(1);

    // Same publicKey & connected: true, but new signer object and legacy-only capabilities
    mockUseWallet.mockReturnValue({
      publicKey: user.publicKey,
      signer: {},
      sendTransaction,
      supportedTransactionVersions: new Set<string | number>(["legacy", 0]),
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
    });
    rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <StakeWidget />
      </NextIntlClientProvider>
    );

    resolvePrepare({
      success: true,
      transaction: v1Base64,
      stakeAccount: newStake.toBase58(),
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Stake SOL/i })).toBeEnabled();
    });
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(confirmTransaction).not.toHaveBeenCalled();
  });
});
