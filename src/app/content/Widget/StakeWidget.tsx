"use client";
import CrosshairCorners from "@/components/Crosshair/CrosshairCorners";
import classNames from "classnames";
import { anticipate, motion } from "motion/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import { useConnection, useWallet } from "@solana/wallet-adapter";
import {
  decodeBase64,
  formatTransactionError,
  getSolanaExplorerClusterParam,
  isValidSolAmount,
  MINIMUM_STAKE_SOL,
} from "@/utils/solana";
import { trpc } from "@/utils/trpc";
import {
  TransactionExpiredBlockheightExceededError,
  VersionedTransaction,
  type Blockhash,
} from "@solana/web3.js";
import {
  formatAmountInput,
  formatNumber,
  normalizeAmountInput,
} from "@/utils/format";
import { StakeTabContent } from "./components/StakeTabContent";
import { MergeTabContent } from "./components/MergeTabContent";
import { UnstakeTabContent } from "./components/UnstakeTabContent";
import type { TransactionStatus, StakeTab } from "./types";

const EXPLORER_BASE_URL = (
  process.env.NEXT_PUBLIC_SOLANA_EXPLORER_BASE_URL ??
  "https://explorer.solana.com/tx"
).replace(/\/$/, "");
const EXPLORER_CLUSTER = getSolanaExplorerClusterParam();

export default function StakeWidget() {
  const [selectedTab, setSelectedTab] = useState<StakeTab>("stake");
  const [transactionStatus, setTransactionStatus] = useState<TransactionStatus>(
    {
      type: null,
      message: "",
      link: undefined,
    }
  );
  const [amount, setAmount] = useState<string>("");
  const clearTransactionStatus = useCallback(() => {
    setTransactionStatus({ type: null, message: "", link: undefined });
  }, [setTransactionStatus]);

  const t = useTranslations();
  const {
    publicKey,
    signer,
    sendTransaction,
    supportedTransactionVersions,
    connected,
  } = useWallet();
  const { connection } = useConnection();
  const preferredTransactionVersion =
    supportedTransactionVersions?.has(1) ? "v1" : "legacy";
  const walletAddress = useMemo(() => publicKey?.toBase58() ?? "", [publicKey]);

  const walletSessionKey = useMemo(
    () => ({ connected, walletAddress, signer, supportedTransactionVersions }),
    [connected, walletAddress, signer, supportedTransactionVersions]
  );
  const activeSessionRef = useRef(walletSessionKey);
  const inFlightSessionRef = useRef<typeof walletSessionKey | null>(null);
  const [processingSession, setProcessingSession] = useState<
    typeof walletSessionKey | null
  >(null);

  useLayoutEffect(() => {
    activeSessionRef.current = walletSessionKey;
  }, [walletSessionKey]);

  const isProcessing = processingSession === walletSessionKey;

  const {
    data: balanceData,
    status: balanceStatus,
    fetchStatus: balanceFetchStatus,
  } = trpc.stake.balance.useQuery(
    { address: walletAddress },
    {
      enabled: Boolean(walletAddress),
      refetchOnWindowFocus: false,
    }
  );

  const balance = balanceData?.balance ?? 0;
  const isBalanceLoading =
    balanceStatus === "pending" && balanceFetchStatus === "fetching";

  const utils = trpc.useUtils();

  const buildExplorerUrl = useCallback((signature: string) => {
    const clusterSuffix = EXPLORER_CLUSTER
      ? `?cluster=${EXPLORER_CLUSTER}`
      : "";
    return `${EXPLORER_BASE_URL}/${signature}${clusterSuffix}`;
  }, []);

  const { data: solPriceData } = trpc.stake.solPrice.useQuery(undefined, {
    refetchInterval: 60_000,
    staleTime: 60_000,
  });

  const solPrice = solPriceData?.price ?? 0;
  const minStakeAmount = MINIMUM_STAKE_SOL;

  const { data: stakeAccounts } = trpc.stake.poolsByAuthority.useQuery(
    {
      stakingAuthority: publicKey?.toBase58() || "",
    },
    {
      enabled: Boolean(publicKey),
      refetchOnWindowFocus: false,
    }
  );

  const [mergeSource, setMergeSource] = useState<string | undefined>(undefined);
  const [mergeDestination, setMergeDestination] = useState<string | undefined>(
    undefined
  );
  const [unstakeAccount, setUnstakeAccount] = useState<string | undefined>(
    undefined
  );

  const { data: stakeAccount } = trpc.stake.pool.useQuery(
    {
      address: unstakeAccount || "",
    },
    {
      enabled: !!unstakeAccount,
    }
  );

  const delegatedStake = stakeAccount?.delegatedStake ?? 0;
  const withdrawableAmount = stakeAccount?.withdrawableAmount ?? 0;
  const activeStakeAmount = stakeAccount?.activeStake ?? 0;
  const inactiveStakeAmount = stakeAccount?.inactiveStake ?? 0;
  const activationState = stakeAccount?.status ?? "unknown";
  const rentExemptReserve = stakeAccount?.rentExemptReserve ?? 0;

  const invalidateStakeData = useCallback(
    async (options?: { includeSelectedPool?: boolean }) => {
      if (!walletAddress) {
        return;
      }

      const tasks: Array<Promise<unknown>> = [
        utils.stake.balance.invalidate({ address: walletAddress }),
        utils.stake.poolsByAuthority.invalidate({
          stakingAuthority: walletAddress,
        }),
      ];

      if (options?.includeSelectedPool && unstakeAccount) {
        tasks.push(utils.stake.pool.invalidate({ address: unstakeAccount }));
      }

      await Promise.all(tasks);
    },
    [utils, walletAddress, unstakeAccount]
  );

  const prepareStakeTransaction =
    trpc.stake.prepareStakeTransaction.useMutation();
  const prepareDeactivateStakeTransaction =
    trpc.stake.prepareDeactivateStakeTransaction.useMutation();
  const prepareWithdrawStakeTransaction =
    trpc.stake.prepareWithdrawStakeTransaction.useMutation();
  const prepareMergeStakeTransaction =
    trpc.stake.prepareMergeStakeTransaction.useMutation();

  const executePreparedTransaction = useCallback(
    async (
      prepare: () => Promise<
        | {
            success: true;
            transaction: string;
            blockhash: string;
            lastValidBlockHeight: number;
          }
        | { success: false; error: string }
      >,
      onSuccess: (explorerUrl: string) => void,
      fallbackError: string
    ) => {
      if (inFlightSessionRef.current === walletSessionKey) {
        return;
      }

      if (connected && !signer) {
        setTransactionStatus({
          type: "error",
          message: "Connected wallet account cannot sign transactions.",
        });
        return;
      }

      const session = walletSessionKey;
      let submittedSignature: string | undefined;

      inFlightSessionRef.current = session;
      setProcessingSession(session);
      clearTransactionStatus();

      try {
        const preparation = await prepare();
        if (activeSessionRef.current !== session) {
          return;
        }
        if (!preparation.success) {
          setTransactionStatus({
            type: "error",
            message: preparation.error ?? fallbackError,
          });
          return;
        }

        const transaction = VersionedTransaction.deserialize(
          decodeBase64(preparation.transaction)
        );
        const signature = await sendTransaction(transaction, connection, {
          skipPreflight: false,
          preflightCommitment: "finalized",
        });
        submittedSignature = signature;
        if (activeSessionRef.current !== session) {
          return;
        }

        const confirmation = await connection.confirmTransaction(
          {
            signature,
            blockhash: preparation.blockhash as Blockhash,
            lastValidBlockHeight: preparation.lastValidBlockHeight,
          },
          "finalized"
        );
        if (activeSessionRef.current !== session) {
          return;
        }
        if (confirmation.value.err) {
          throw new Error(
            `Transaction failed on-chain: ${formatTransactionError(confirmation.value.err)}`
          );
        }

        onSuccess(buildExplorerUrl(signature));
      } catch (error) {
        if (activeSessionRef.current !== session) {
          return;
        }
        // @solana/web3.js v3 rejects confirmTransaction with raw value.err (not Error) on getSignatureStatus races.
        const isRawTransactionError =
          Boolean(submittedSignature) &&
          !(error instanceof Error) &&
          (typeof error === "string" ||
            (typeof error === "object" &&
              error !== null &&
              !(typeof Event !== "undefined" && error instanceof Event)));

        const message =
          submittedSignature &&
          error instanceof TransactionExpiredBlockheightExceededError
            ? "Transaction was submitted, but confirmation timed out. Check Solana Explorer before retrying."
            : error instanceof Error
              ? error.message
              : isRawTransactionError
                ? `Transaction failed on-chain: ${formatTransactionError(error)}`
                : "Unknown error occurred";

        setTransactionStatus({
          type: "error",
          message,
          link: submittedSignature
            ? {
                href: buildExplorerUrl(submittedSignature),
                label: "View on Solana Explorer",
              }
            : undefined,
        });
      } finally {
        if (inFlightSessionRef.current === session) {
          inFlightSessionRef.current = null;
        }
        setProcessingSession((current) =>
          current === session ? null : current
        );
      }
    },
    [
      walletSessionKey,
      connected,
      signer,
      clearTransactionStatus,
      sendTransaction,
      connection,
      buildExplorerUrl,
    ]
  );

  const tabs: Array<{ id: StakeTab; label: string }> = [
    { id: "stake", label: t("ui.stake") },
    { id: "unstake", label: t("ui.unstake") || "Unstake" },
    { id: "merge", label: t("ui.merge") || "Merge" },
  ];

  const normalizedAmount = useMemo(
    () => normalizeAmountInput(amount),
    [amount]
  );
  const numericAmount = useMemo(() => {
    if (!normalizedAmount) {
      return 0;
    }

    const parsed = Number(normalizedAmount);
    return Number.isFinite(parsed) ? parsed : 0;
  }, [normalizedAmount]);

  const prevWalletAddressRef = useRef(walletAddress);
  useEffect(() => {
    const switchedAddress =
      prevWalletAddressRef.current !== "" &&
      prevWalletAddressRef.current !== walletAddress;
    prevWalletAddressRef.current = walletAddress;

    if (connected && !switchedAddress) {
      return;
    }

    setAmount("");
    setMergeSource(undefined);
    setMergeDestination(undefined);
    setUnstakeAccount(undefined);
    clearTransactionStatus();
  }, [connected, walletAddress, clearTransactionStatus]);

  // Handle max button click
  const handleMaxClick = async () => {
    if (selectedTab === "stake") {
      // Leave some SOL for transaction fees
      const maxStakeAmount = Math.max(0, balance - 0.01);
      setAmount(formatAmountInput(maxStakeAmount, 4));
    } else if (selectedTab === "unstake") {
      if (activationState === "activating") {
        setAmount(formatAmountInput(delegatedStake, 9));
      } else if (activationState === "active") {
        setAmount(formatAmountInput(activeStakeAmount, 9));
      } else if (activationState === "inactive") {
        setAmount(formatAmountInput(withdrawableAmount, 9));
      } else {
        setAmount("");
      }
    }
  };

  // Handle amount input change
  const handleAmountChange = (value: string) => {
    setAmount(formatAmountInput(value));
  };

  // Handle stake operation
  const handleStake = async () => {
    if (!connected || !publicKey) {
      setTransactionStatus({ type: "error", message: "Wallet not connected" });
      return;
    }

    if (!isValidSolAmount(normalizedAmount)) {
      return;
    }

    const stakeAmount = numericAmount;
    if (stakeAmount < minStakeAmount) {
      setTransactionStatus({
        type: "error",
        message: `Minimum stake amount is ${formatNumber(minStakeAmount, {
          minimumFractionDigits: 0,
          maximumFractionDigits: 4,
        })} SOL`,
      });
      return;
    }

    if (stakeAmount > balance - 0.01) {
      setTransactionStatus({
        type: "error",
        message: "Insufficient balance (leave some SOL for fees)",
      });
      return;
    }

    await executePreparedTransaction(
      () =>
        prepareStakeTransaction.mutateAsync({
          walletAddress,
          amount: stakeAmount,
          transactionVersion: preferredTransactionVersion,
        }),
      (explorerUrl) => {
        setTransactionStatus({
          type: "success",
          message: "Stake transaction submitted.",
          link: { href: explorerUrl, label: "View on Solana Explorer" },
        });
        setAmount("");
        void invalidateStakeData();
      },
      "Failed to prepare stake transaction"
    );
  };

  // Handle deactivate operation
  const handleDeactivate = async () => {
    if (!connected || !publicKey) {
      setTransactionStatus({ type: "error", message: "Wallet not connected" });
      return;
    }

    if (!unstakeAccount) {
      setTransactionStatus({
        type: "error",
        message: "Please select a stake account to deactivate",
      });
      return;
    }

    const unstakeAmount = numericAmount;

    if (!isValidSolAmount(normalizedAmount) || unstakeAmount <= 0) {
      setTransactionStatus({
        type: "error",
        message: "Enter a valid amount to deactivate",
      });
      return;
    }

    if (unstakeAmount > delegatedStake) {
      setTransactionStatus({
        type: "error",
        message: `Amount exceeds delegated stake (${formatNumber(
          delegatedStake,
          {
            minimumFractionDigits: 0,
            maximumFractionDigits: 9,
          }
        )} SOL)`,
      });
      return;
    }

    await executePreparedTransaction(
      () =>
        prepareDeactivateStakeTransaction.mutateAsync({
          walletAddress,
          stakeAccountAddress: unstakeAccount,
          withdrawAmount: unstakeAmount,
          transactionVersion: preferredTransactionVersion,
        }),
      (explorerUrl) => {
        setTransactionStatus({
          type: "success",
          message: `Successfully deactivated ${formatNumber(unstakeAmount, {
            minimumFractionDigits: 0,
            maximumFractionDigits: 9,
          })} SOL!`,
          link: { href: explorerUrl, label: "View on Solana Explorer" },
        });
        setAmount("");
        void invalidateStakeData({ includeSelectedPool: true });
      },
      "Failed to prepare deactivate transaction"
    );
  };

  // Handle withdraw operation
  const handleWithdraw = async () => {
    if (!connected || !publicKey) {
      setTransactionStatus({ type: "error", message: "Wallet not connected" });
      return;
    }

    if (!unstakeAccount) {
      setTransactionStatus({
        type: "error",
        message: "Please select a stake account to withdraw from",
      });
      return;
    }

    if (withdrawableAmount <= 0) {
      setTransactionStatus({
        type: "error",
        message: "No inactive balance available to withdraw yet",
      });
      return;
    }

    await executePreparedTransaction(
      () =>
        prepareWithdrawStakeTransaction.mutateAsync({
          walletAddress,
          stakeAccountAddress: unstakeAccount,
          transactionVersion: preferredTransactionVersion,
        }),
      (explorerUrl) => {
        setTransactionStatus({
          type: "success",
          message: `Successfully withdrew ${formatNumber(withdrawableAmount, {
            minimumFractionDigits: 0,
            maximumFractionDigits: 9,
          })} SOL!`,
          link: { href: explorerUrl, label: "View on Solana Explorer" },
        });
        setAmount("");
        void invalidateStakeData({ includeSelectedPool: true });
      },
      "Failed to prepare withdraw transaction"
    );
  };

  // Handle merge operation
  const handleMerge = async () => {
    if (!connected || !publicKey) {
      setTransactionStatus({ type: "error", message: "Wallet not connected" });
      return;
    }

    if (!mergeSource || !mergeDestination) {
      setTransactionStatus({
        type: "error",
        message: "Please select a source and destination account",
      });
      return;
    }

    await executePreparedTransaction(
      () =>
        prepareMergeStakeTransaction.mutateAsync({
          walletAddress,
          sourceStakeAddress: mergeSource,
          destinationStakeAddress: mergeDestination,
          transactionVersion: preferredTransactionVersion,
        }),
      (explorerUrl) => {
        setTransactionStatus({
          type: "success",
          message: "Successfully merged stake accounts",
          link: { href: explorerUrl, label: "View on Solana Explorer" },
        });
        setAmount("");
        setMergeSource(undefined);
        setMergeDestination(undefined);
        void invalidateStakeData();
      },
      "Failed to prepare merge transaction"
    );
  };

  const canStakeAction =
    connected &&
    isValidSolAmount(normalizedAmount) &&
    !isProcessing &&
    !isBalanceLoading &&
    numericAmount <= balance - 0.01;

  const selectedSourceAccount = stakeAccounts?.find(
    (account) => account.address === mergeSource
  );
  const selectedDestinationAccount = stakeAccounts?.find(
    (account) => account.address === mergeDestination
  );

  const hasMergeSelection = Boolean(
    mergeSource && mergeDestination && mergeSource !== mergeDestination
  );

  const shareWithdrawAuthority = Boolean(
    selectedSourceAccount &&
    selectedDestinationAccount &&
    selectedSourceAccount.withdrawAuthority ===
      selectedDestinationAccount.withdrawAuthority
  );

  const canMergeAction =
    connected &&
    !isProcessing &&
    !isBalanceLoading &&
    hasMergeSelection &&
    shareWithdrawAuthority;

  const canDeactivateAction =
    connected &&
    isValidSolAmount(normalizedAmount) &&
    !isProcessing &&
    !isBalanceLoading &&
    !!unstakeAccount &&
    numericAmount > 0 &&
    numericAmount <= delegatedStake;

  const canWithdrawAction =
    connected &&
    !isProcessing &&
    !isBalanceLoading &&
    !!unstakeAccount &&
    withdrawableAmount > 0;

  const stakeAccountSummary = stakeAccount
    ? {
        totalBalance: stakeAccount.amountStaked,
        delegatedStake,
        withdrawableAmount,
        activeStake: activeStakeAmount,
        inactiveStake: inactiveStakeAmount,
        status: activationState ?? "unknown",
        rentExemptReserve,
      }
    : undefined;

  // Clear transaction status after 5 seconds
  useEffect(() => {
    if (!transactionStatus.type) {
      return;
    }

    const timer = setTimeout(() => {
      clearTransactionStatus();
    }, 5000);

    return () => clearTimeout(timer);
  }, [transactionStatus.type, transactionStatus.message, clearTransactionStatus]);

  useEffect(() => {
    if (mergeSource && mergeDestination && mergeSource === mergeDestination) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- tracked in #39
      setMergeDestination(undefined);
    }
  }, [mergeSource, mergeDestination]);

  useEffect(() => {
    if (!unstakeAccount) {
      return;
    }

    if (withdrawableAmount > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- tracked in #39
      setAmount(formatAmountInput(withdrawableAmount, 9));
    }
  }, [unstakeAccount, withdrawableAmount]);

  return (
    <div className="wrapper flex items-center justify-center w-full">
      <div className="w-[550px] flex flex-col overflow-hidden border border-border">
        <div className="flex items-center">
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              onClick={() => setSelectedTab(id)}
              className={classNames(
                "cursor-pointer hover:bg-background-card/50 transition px-6 py-3 relative font-mono text-tertiary",
                selectedTab === id && "!text-brand-primary"
              )}
            >
              {selectedTab === id && (
                <>
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: [0, 0.15, 0, 0.1, 0, 0.06] }}
                    transition={{ duration: 0.5, ease: anticipate }}
                    className="absolute inset-0 bg-brand-primary"
                  />
                  <CrosshairCorners
                    size={6}
                    strokeWidth={1.5}
                    className="text-brand-primary"
                    corners={["bottom-right"]}
                  />
                </>
              )}
              <span>{label}</span>
            </button>
          ))}
        </div>
        {selectedTab === "stake" && (
          <StakeTabContent
            connected={connected}
            balance={balance}
            amount={amount}
            numericAmount={numericAmount}
            solPrice={solPrice}
            isBalanceLoading={isBalanceLoading}
            isProcessing={isProcessing}
            transactionStatus={transactionStatus}
            onAmountChange={handleAmountChange}
            onMaxClick={handleMaxClick}
            onStake={handleStake}
            canStakeAction={canStakeAction}
          />
        )}
        {selectedTab === "merge" && (
          <MergeTabContent
            connected={connected}
            stakeAccounts={stakeAccounts}
            mergeSource={mergeSource}
            mergeDestination={mergeDestination}
            isProcessing={isProcessing}
            isBalanceLoading={isBalanceLoading}
            canMergeAction={canMergeAction}
            transactionStatus={transactionStatus}
            onMerge={handleMerge}
            onMergeSourceChange={setMergeSource}
            onMergeDestinationChange={setMergeDestination}
          />
        )}
        {selectedTab === "unstake" && (
          <UnstakeTabContent
            connected={connected}
            stakeAccounts={stakeAccounts}
            selectedStakeAccount={unstakeAccount}
            stakeAccountSummary={stakeAccountSummary}
            activationStatus={activationState}
            amount={amount}
            numericAmount={numericAmount}
            solPrice={solPrice}
            isBalanceLoading={isBalanceLoading}
            isProcessing={isProcessing}
            canDeactivateAction={canDeactivateAction}
            canWithdrawAction={canWithdrawAction}
            transactionStatus={transactionStatus}
            onStakeAccountChange={setUnstakeAccount}
            onAmountChange={handleAmountChange}
            onMaxClick={handleMaxClick}
            onDeactivate={handleDeactivate}
            onWithdraw={handleWithdraw}
          />
        )}
      </div>
    </div>
  );
}
