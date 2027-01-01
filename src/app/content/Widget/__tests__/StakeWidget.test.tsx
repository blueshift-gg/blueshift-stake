// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TransactionExpiredBlockheightExceededError,
  TransactionMessage,
  VersionedTransaction,
  type Blockhash,
} from "@solana/web3.js";
import {
  TEST_OTHER_STAKER,
  TEST_STAKE_A,
  TEST_STAKE_B,
  TEST_STAKER,
} from "@/server/utils/__tests__/fixtures";
import { encodeBase64 } from "@/utils/solana";
import messages from "../../../../../messages/en/core.json";

const mockUseWallet = vi.fn();
const mockUseConnection = vi.fn();
const mockPoolsByAuthorityUseQuery = vi.fn();
const mockPoolUseQuery = vi.fn();
const mockPrepareStakeMutateAsync = vi.fn();
const mockPrepareDeactivateMutateAsync = vi.fn();
const mockPrepareWithdrawMutateAsync = vi.fn();
const mockPrepareMergeMutateAsync = vi.fn();
const mockBalanceInvalidate = vi.fn().mockResolvedValue(undefined);
const mockPoolsByAuthorityInvalidate = vi.fn().mockResolvedValue(undefined);
const mockPoolInvalidate = vi.fn().mockResolvedValue(undefined);

vi.mock("@solana/wallet-adapter", () => ({
  useWallet: () => mockUseWallet(),
  useConnection: () => mockUseConnection(),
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
    <button disabled={disabled || loading} onClick={onClick} className={className}>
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
      balance: {
        useQuery: () => ({
          data: { balance: 10 },
          status: "success",
          fetchStatus: "idle",
        }),
      },
      solPrice: { useQuery: () => ({ data: { price: 150 } }) },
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

function makeSerializedTx(version: "v1" | "legacy"): string {
  const base = new TransactionMessage({
    payerKey: TEST_STAKER,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: [],
  });
  const message =
    version === "v1" ? base.compileToV1Message() : base.compileToLegacyMessage();
  return encodeBase64(new VersionedTransaction(message).serialize());
}

const okPrepared = (version: "v1" | "legacy", stakeAccount?: string) => ({
  success: true as const,
  transaction: makeSerializedTx(version),
  ...(stakeAccount ? { stakeAccount } : {}),
  blockhash: RECENT_BLOCKHASH,
  lastValidBlockHeight: SERVER_LAST_VALID_BLOCK_HEIGHT,
});

const widgetElement = () => (
  <NextIntlClientProvider locale="en" messages={messages}>
    <StakeWidget />
  </NextIntlClientProvider>
);

const renderStakeWidget = () => render(widgetElement());

function submitStake(amount = "1.5") {
  fireEvent.change(screen.getByPlaceholderText("0.00"), {
    target: { value: amount },
  });
  fireEvent.click(screen.getByRole("button", { name: /Stake SOL/i }));
}

describe("StakeWidget orchestration & guards", () => {
  let sendTransaction: ReturnType<typeof vi.fn>;
  let confirmTransaction: ReturnType<typeof vi.fn>;
  let mockConnection: { confirmTransaction: ReturnType<typeof vi.fn> };

  const setWallet = (overrides: Record<string, unknown> = {}) => {
    mockUseWallet.mockReturnValue({
      publicKey: TEST_STAKER,
      signer: {},
      sendTransaction,
      supportedTransactionVersions: new Set<string | number>(["legacy", 0, 1]),
      connected: true,
      connecting: false,
      disconnect: vi.fn(),
      ...overrides,
    });
  };

  beforeEach(() => {
    mockPrepareStakeMutateAsync.mockReset();
    mockPrepareDeactivateMutateAsync.mockReset();
    mockPrepareWithdrawMutateAsync.mockReset();
    mockPrepareMergeMutateAsync.mockReset();

    sendTransaction = vi.fn().mockResolvedValue("5mockSignature123");
    confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });
    mockConnection = { confirmTransaction };
    mockUseConnection.mockReturnValue({ connection: mockConnection });
    setWallet();
    mockPoolsByAuthorityUseQuery.mockReturnValue({
      data: [
        {
          address: TEST_STAKE_A.toBase58(),
          amountStaked: 3,
          stakingAuthority: TEST_STAKER.toBase58(),
          withdrawAuthority: TEST_STAKER.toBase58(),
        },
        {
          address: TEST_STAKE_B.toBase58(),
          amountStaked: 2,
          stakingAuthority: TEST_STAKER.toBase58(),
          withdrawAuthority: TEST_STAKER.toBase58(),
        },
      ],
    });
    mockPoolUseQuery.mockReturnValue({ data: undefined });
  });

  it("negotiates v1, sends a version-1 tx with finalized preflight, confirms with server lifetime metadata, and invalidates queries", async () => {
    mockPrepareStakeMutateAsync.mockResolvedValueOnce(
      okPrepared("v1", TEST_STAKE_A.toBase58())
    );

    renderStakeWidget();
    submitStake("1.5");

    await waitFor(() => {
      expect(screen.getByText("Stake transaction submitted.")).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledWith({
      walletAddress: TEST_STAKER.toBase58(),
      amount: 1.5,
      transactionVersion: "v1",
    });
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.any(VersionedTransaction),
      mockConnection,
      { skipPreflight: false, preflightCommitment: "finalized" }
    );
    expect((sendTransaction.mock.calls[0][0] as VersionedTransaction).version).toBe(
      1
    );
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
      address: TEST_STAKER.toBase58(),
    });
    expect(mockPoolsByAuthorityInvalidate).toHaveBeenCalledWith({
      stakingAuthority: TEST_STAKER.toBase58(),
    });
  });

  it.each<[string, Set<string | number> | null]>([
    ["legacy/v0-only wallet", new Set<string | number>(["legacy", 0])],
    ["unknown (null) capabilities", null],
  ])("fails safe to legacy for %s", async (_label, supportedTransactionVersions) => {
    setWallet({ supportedTransactionVersions });
    mockPrepareStakeMutateAsync.mockResolvedValueOnce(
      okPrepared("legacy", TEST_STAKE_A.toBase58())
    );

    renderStakeWidget();
    submitStake("1.5");

    await waitFor(() => {
      expect(screen.getByText("Stake transaction submitted.")).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledWith({
      walletAddress: TEST_STAKER.toBase58(),
      amount: 1.5,
      transactionVersion: "legacy",
    });
    expect((sendTransaction.mock.calls[0][0] as VersionedTransaction).version).toBe(
      "legacy"
    );
  });

  it("propagates preferredTransactionVersion and invalidates selected pool for Deactivate and Withdraw", async () => {
    setWallet({
      supportedTransactionVersions: new Set<string | number>(["legacy", 0]),
    });
    mockPoolUseQuery.mockReturnValue({
      data: {
        address: TEST_STAKE_A.toBase58(),
        amountStaked: 3,
        delegatedStake: 3,
        withdrawableAmount: 0,
        activeStake: 3,
        inactiveStake: 0,
        status: "active",
        rentExemptReserve: 0.00228288,
        stakingAuthority: TEST_STAKER.toBase58(),
        withdrawAuthority: TEST_STAKER.toBase58(),
        deactivationEpoch: "18446744073709551615",
      },
    });
    mockPrepareDeactivateMutateAsync.mockResolvedValueOnce(okPrepared("legacy"));

    const { rerender } = renderStakeWidget();
    fireEvent.click(screen.getByRole("button", { name: "Unstake" }));
    fireEvent.change(screen.getByLabelText("Stake Account"), {
      target: { value: TEST_STAKE_A.toBase58() },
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
      walletAddress: TEST_STAKER.toBase58(),
      stakeAccountAddress: TEST_STAKE_A.toBase58(),
      withdrawAmount: 1.25,
      transactionVersion: "legacy",
    });
    expect(mockPoolInvalidate).toHaveBeenCalledWith({
      address: TEST_STAKE_A.toBase58(),
    });

    mockPoolInvalidate.mockClear();
    mockPoolUseQuery.mockReturnValue({
      data: {
        address: TEST_STAKE_A.toBase58(),
        amountStaked: 3,
        delegatedStake: 3,
        withdrawableAmount: 3,
        activeStake: 0,
        inactiveStake: 3,
        status: "inactive",
        rentExemptReserve: 0.00228288,
        stakingAuthority: TEST_STAKER.toBase58(),
        withdrawAuthority: TEST_STAKER.toBase58(),
        deactivationEpoch: "1000",
      },
    });
    mockPrepareWithdrawMutateAsync.mockResolvedValueOnce(okPrepared("legacy"));
    rerender(widgetElement());

    fireEvent.click(screen.getByRole("button", { name: /Withdraw 3\.0000 SOL/i }));
    await waitFor(() => {
      expect(screen.getByText(/Successfully withdrew 3 SOL!/i)).toBeInTheDocument();
    });
    expect(mockPrepareWithdrawMutateAsync).toHaveBeenCalledWith({
      walletAddress: TEST_STAKER.toBase58(),
      stakeAccountAddress: TEST_STAKE_A.toBase58(),
      transactionVersion: "legacy",
    });
    expect(mockPoolInvalidate).toHaveBeenCalledWith({
      address: TEST_STAKE_A.toBase58(),
    });
  });

  it("gates Merge on shared withdrawAuthority and submits with preferredTransactionVersion", async () => {
    mockPoolsByAuthorityUseQuery.mockReturnValue({
      data: [
        {
          address: TEST_STAKE_A.toBase58(),
          amountStaked: 3,
          stakingAuthority: TEST_STAKER.toBase58(),
          withdrawAuthority: TEST_STAKER.toBase58(),
        },
        {
          address: TEST_STAKE_B.toBase58(),
          amountStaked: 2,
          stakingAuthority: TEST_STAKER.toBase58(),
          withdrawAuthority: TEST_OTHER_STAKER.toBase58(),
        },
      ],
    });

    const { rerender } = renderStakeWidget();
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    fireEvent.change(screen.getByLabelText("Source Account"), {
      target: { value: TEST_STAKE_A.toBase58() },
    });
    fireEvent.change(screen.getByLabelText("Destination Account"), {
      target: { value: TEST_STAKE_B.toBase58() },
    });
    expect(screen.getAllByRole("button", { name: "Merge" })[1]).toBeDisabled();

    mockPoolsByAuthorityUseQuery.mockReturnValue({
      data: [
        {
          address: TEST_STAKE_A.toBase58(),
          amountStaked: 3,
          stakingAuthority: TEST_STAKER.toBase58(),
          withdrawAuthority: TEST_STAKER.toBase58(),
        },
        {
          address: TEST_STAKE_B.toBase58(),
          amountStaked: 2,
          stakingAuthority: TEST_STAKER.toBase58(),
          withdrawAuthority: TEST_STAKER.toBase58(),
        },
      ],
    });
    mockPrepareMergeMutateAsync.mockResolvedValueOnce(okPrepared("v1"));
    rerender(widgetElement());

    const mergeButton = screen.getAllByRole("button", { name: "Merge" })[1];
    expect(mergeButton).toBeEnabled();
    fireEvent.click(mergeButton);

    await waitFor(() => {
      expect(
        screen.getByText("Successfully merged stake accounts")
      ).toBeInTheDocument();
    });
    expect(mockPrepareMergeMutateAsync).toHaveBeenCalledWith({
      walletAddress: TEST_STAKER.toBase58(),
      sourceStakeAddress: TEST_STAKE_A.toBase58(),
      destinationStakeAddress: TEST_STAKE_B.toBase58(),
      transactionVersion: "v1",
    });
  });

  it("blocks read-only wallet accounts before calling prepare", async () => {
    setWallet({ signer: null, supportedTransactionVersions: new Set() });

    renderStakeWidget();
    submitStake("1.5");

    await waitFor(() => {
      expect(
        screen.getByText("Connected wallet account cannot sign transactions.")
      ).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("prevents duplicate submissions on synchronous double-click", async () => {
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

    resolvePrepare(okPrepared("v1"));

    await waitFor(() => {
      expect(screen.getByText("Stake transaction submitted.")).toBeInTheDocument();
    });
    expect(mockPrepareStakeMutateAsync).toHaveBeenCalledTimes(1);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("immediately unlocks the new wallet session on mid-flight switch and isolates stale finally cleanup", async () => {
    let resolveOldPrepare!: (value: unknown) => void;
    let resolveNewPrepare!: (value: unknown) => void;
    mockPrepareStakeMutateAsync
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOldPrepare = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNewPrepare = resolve;
          })
      );

    const { rerender } = renderStakeWidget();
    submitStake("1.5");
    expect(screen.getByRole("button", { name: /Stake SOL/i })).toBeDisabled();

    setWallet({
      signer: {},
      supportedTransactionVersions: new Set<string | number>(["legacy", 0]),
    });
    rerender(widgetElement());

    const button = screen.getByRole("button", { name: /Stake SOL/i });
    expect(button).toBeEnabled();

    fireEvent.click(button);
    expect(button).toBeDisabled();
    await act(async () => {
      resolveOldPrepare(okPrepared("v1"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(button).toBeDisabled();

    resolveNewPrepare(okPrepared("legacy"));
    await waitFor(() => {
      expect(screen.getByText("Stake transaction submitted.")).toBeInTheDocument();
    });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect((sendTransaction.mock.calls[0][0] as VersionedTransaction).version).toBe(
      "legacy"
    );
  });

  it("skips confirmTransaction when wallet switches mid-sendTransaction and resets form when address changes", async () => {
    let resolveSend!: (sig: string) => void;
    sendTransaction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        })
    );
    mockPrepareStakeMutateAsync.mockResolvedValueOnce(okPrepared("v1"));

    const { rerender } = renderStakeWidget();
    submitStake("1.5");
    await waitFor(() => {
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    setWallet({ publicKey: TEST_OTHER_STAKER, signer: {} });
    rerender(widgetElement());

    await waitFor(() => {
      expect(screen.getByPlaceholderText("0.00")).toHaveValue("");
    });

    await act(async () => {
      resolveSend("5staleSig");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirmTransaction).not.toHaveBeenCalled();
  });

  it("displays server error message when transaction preparation fails", async () => {
    mockPrepareStakeMutateAsync.mockResolvedValueOnce({
      success: false,
      error: "Amount too small.",
    });

    renderStakeWidget();
    submitStake("1.5");

    await waitFor(() => {
      expect(screen.getByText("Amount too small.")).toBeInTheDocument();
    });
    expect(mockBalanceInvalidate).not.toHaveBeenCalled();
  });

  it("preserves input, shows Explorer link, and skips invalidation on on-chain confirmation error", async () => {
    mockPrepareStakeMutateAsync.mockResolvedValueOnce(okPrepared("v1"));
    confirmTransaction.mockResolvedValueOnce({
      value: { err: { InstructionError: [0n, { Custom: 16n }] } },
    });

    renderStakeWidget();
    submitStake("1.5");

    await waitFor(() => {
      expect(
        screen.getByText(/Transaction failed on-chain:.*"Custom":"16"/i)
      ).toBeInTheDocument();
    });
    expect(screen.getByPlaceholderText("0.00")).toHaveValue("1.5");
    expect(
      screen.getByRole("link", { name: /View on Solana Explorer/i })
    ).toHaveAttribute("href", expect.stringContaining("/5mockSignature123"));
    expect(mockBalanceInvalidate).not.toHaveBeenCalled();
  });

  it("formats raw bigint value.err rejections from confirmTransaction", async () => {
    mockPrepareStakeMutateAsync.mockResolvedValueOnce(okPrepared("v1"));
    confirmTransaction.mockRejectedValueOnce({
      InstructionError: [0n, { Custom: 16n }],
    });

    renderStakeWidget();
    submitStake("1.5");

    await waitFor(() => {
      expect(
        screen.getByText(/Transaction failed on-chain:.*"Custom":"16"/i)
      ).toBeInTheDocument();
    });
    expect(screen.getByPlaceholderText("0.00")).toHaveValue("1.5");
    expect(
      screen.getByRole("link", { name: /View on Solana Explorer/i })
    ).toHaveAttribute("href", expect.stringContaining("/5mockSignature123"));
    expect(mockBalanceInvalidate).not.toHaveBeenCalled();
  });

  it("shows timeout guidance with Explorer link and skips invalidation on blockheight expiry", async () => {
    mockPrepareStakeMutateAsync.mockResolvedValueOnce(okPrepared("v1"));
    confirmTransaction.mockRejectedValueOnce(
      new TransactionExpiredBlockheightExceededError("5mockSignature123")
    );

    renderStakeWidget();
    submitStake("1.5");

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
});
