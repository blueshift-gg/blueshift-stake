import {
  Authorized,
  ComputeBudgetProgram,
  Connection,
  Lockup,
  PublicKey,
  StakeAccount,
  StakeProgram,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  TransactionMessage,
  VersionedTransaction,
  type Blockhash,
  type GetProgramAccountsConfig,
  type StakeAccountMeta,
  type TransactionInstruction,
} from "@solana/web3.js";
import { connection } from "@/server/connection";
import {
  computeStakeActivation,
  decodeStakeHistory,
  type StakeActivation,
} from "@/server/utils/stakeActivation";
import {
  encodeBase64,
  formatTransactionError,
  lamportsToSol,
  MINIMUM_STAKE_SOL,
  solToLamports,
  VALIDATOR_VOTE_ACCOUNT,
} from "@/utils/solana";

const WRAPPED_SOL_MINT_ADDRESS = "So11111111111111111111111111111111111111112";
const WRAPPED_SOL_PRICE_ENDPOINT = `https://lite-api.jup.ag/price/v3?ids=${WRAPPED_SOL_MINT_ADDRESS}`;
const PLACEHOLDER_BLOCKHASH = "11111111111111111111111111111111" as Blockhash;

export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
export const MAX_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 67_108_864; // 64 MiB
export const LOADED_ACCOUNTS_PAGE_SIZE = 32_768; // 32 KiB
export const DEFAULT_V1_COMPUTE_UNIT_LIMIT = 50_000;
export const DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 524_288; // 512 KiB (Core BPF Stake ELF + sysvars is ~233 KiB)
export const MIN_PRIORITY_FEE_LAMPORTS = 5_000n;
export const MAX_PRIORITY_FEE_LAMPORTS = 500_000n;
export const DEFAULT_PRIORITY_FEE_LAMPORTS = 5_000n;

function computeComputeUnitLimit(unitsConsumed?: bigint | number): number {
  if (unitsConsumed === undefined) {
    return DEFAULT_V1_COMPUTE_UNIT_LIMIT;
  }
  const units = Number(unitsConsumed);
  if (!Number.isFinite(units) || units <= 0) {
    return DEFAULT_V1_COMPUTE_UNIT_LIMIT;
  }
  return Math.min(
    MAX_COMPUTE_UNIT_LIMIT,
    Math.max(Math.ceil(units * 1.2), Math.ceil(units) + 2_000)
  );
}

function computeLoadedAccountsDataSizeLimit(
  loadedBytes?: number | bigint
): number {
  if (loadedBytes === undefined) {
    return DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT;
  }
  const bytes = Number(loadedBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT;
  }
  return Math.min(
    MAX_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    (Math.floor(bytes / LOADED_ACCOUNTS_PAGE_SIZE) + 2) *
      LOADED_ACCOUNTS_PAGE_SIZE
  );
}

function computeP75MicroLamports(
  samples: ReadonlyArray<{ prioritizationFee: number | bigint }>
): bigint | null {
  const values: bigint[] = [];
  for (const sample of samples) {
    const fee = sample.prioritizationFee;
    if (typeof fee === "bigint") {
      if (fee >= 0n) {
        values.push(fee);
      }
    } else if (Number.isFinite(fee) && fee >= 0) {
      values.push(BigInt(Math.round(fee)));
    }
  }
  if (values.length === 0) {
    return null;
  }
  values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return values[Math.min(values.length - 1, Math.ceil(values.length * 0.75) - 1)];
}

function computePriorityFeeLamports(
  p75MicroLamports: bigint | null,
  computeUnitLimit: number
): bigint {
  if (p75MicroLamports === null) {
    return DEFAULT_PRIORITY_FEE_LAMPORTS;
  }
  const raw =
    (p75MicroLamports * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
  if (raw < MIN_PRIORITY_FEE_LAMPORTS) {
    return MIN_PRIORITY_FEE_LAMPORTS;
  }
  if (raw > MAX_PRIORITY_FEE_LAMPORTS) {
    return MAX_PRIORITY_FEE_LAMPORTS;
  }
  return raw;
}

function generateStakeAccountSeed(prefix: "stake" | "split"): string {
  const randomBytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(randomBytes);
  let hex = "";
  for (const byte of randomBytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  // 6-char prefix + 24 hex chars = 30 ASCII bytes (Solana seed max is 32 bytes).
  return `${prefix}:${hex}`;
}

export interface StakePoolInfo {
  address: string;
  amountStaked: number;
  stakingAuthority: string;
}

export interface StakePoolByAuthorityInfo extends StakePoolInfo {
  withdrawAuthority: string;
}

export interface StakeAccountSummary {
  address: string;
  amountStaked: number;
  delegatedStake: number;
  withdrawableAmount: number;
  activeStake: number;
  inactiveStake: number;
  rentExemptReserve: number;
  stakingAuthority: string;
  withdrawAuthority: string;
  status: string;
  deactivationEpoch: string;
}

export const STAKING_TRANSACTION_VERSIONS = ["v1", "legacy"] as const;

export type StakingTransactionVersion =
  (typeof STAKING_TRANSACTION_VERSIONS)[number];

export type PreparedTransactionResult =
  | {
      success: true;
      transaction: string;
      stakeAccount?: string;
      blockhash: string;
      lastValidBlockHeight: number;
    }
  | { success: false; error: string };

export class ServerStakingService {
  private connection: Connection;
  private validatorVoteAccount: PublicKey;

  constructor(
    rpcConnection: Connection = connection,
    validatorVoteAccount: PublicKey = VALIDATOR_VOTE_ACCOUNT
  ) {
    this.connection = rpcConnection;
    this.validatorVoteAccount = validatorVoteAccount;
  }

  async getMinimumBalanceForRentExemption(): Promise<bigint> {
    return BigInt(
      await this.connection.getMinimumBalanceForRentExemption(StakeProgram.space)
    );
  }

  async getWalletBalance(address: string): Promise<number> {
    const balance = await this.connection.getBalance(new PublicKey(address));
    return lamportsToSol(balance);
  }

  private async fetchDelegatedStakeAccounts(
    extraFilters: NonNullable<GetProgramAccountsConfig["filters"]> = []
  ) {
    return this.connection.getProgramAccounts(StakeProgram.programId, {
      commitment: "finalized",
      filters: [
        {
          memcmp: {
            offset: 124,
            bytes: this.validatorVoteAccount.toBase58(),
          },
        },
        ...extraFilters,
      ],
    });
  }

  private async loadAccountsWithEpochAndHistory(pubkeys: PublicKey[]) {
    const [accounts, epochInfo] = await Promise.all([
      this.connection.getMultipleAccountsInfo([
        ...pubkeys,
        SYSVAR_STAKE_HISTORY_PUBKEY,
      ]),
      this.connection.getEpochInfo(),
    ]);
    return {
      accounts: accounts.slice(0, pubkeys.length),
      stakeHistoryAccount: accounts[pubkeys.length] ?? null,
      epoch: epochInfo.epoch,
    };
  }

  private computeWithdrawableLamports(
    activation: StakeActivation,
    accountLamports: bigint
  ): bigint {
    if (
      activation.status !== "inactive" &&
      activation.status !== "deactivating"
    ) {
      return 0n;
    }
    return activation.active === 0n ? accountLamports : activation.inactive;
  }

  private async fetchDecodedStakePools(
    extraFilters: NonNullable<GetProgramAccountsConfig["filters"]>,
    errorLabel: string
  ): Promise<StakePoolByAuthorityInfo[]> {
    const stakeAccounts = await this.fetchDelegatedStakeAccounts(extraFilters);
    const results: StakePoolByAuthorityInfo[] = [];

    for (const account of stakeAccounts) {
      try {
        const decoded = StakeAccount.fromAccountData(account.account.data);
        if (decoded.state.__kind !== "Stake") {
          continue;
        }

        results.push({
          address: account.pubkey.toBase58(),
          amountStaked: lamportsToSol(decoded.state.stake.delegation.stake),
          stakingAuthority: decoded.state.meta.authorized.staker.toBase58(),
          withdrawAuthority: decoded.state.meta.authorized.withdrawer.toBase58(),
        });
      } catch (error) {
        console.error(errorLabel, error, account.pubkey.toBase58());
      }
    }

    return results;
  }

  async getStakePools(): Promise<StakePoolInfo[]> {
    const pools = await this.fetchDecodedStakePools(
      [],
      "Failed to decode stake pool account"
    );
    return pools.map(({ address, amountStaked, stakingAuthority }) => ({
      address,
      amountStaked,
      stakingAuthority,
    }));
  }

  async getStakePoolsByAuthority(
    stakingAuthority: string
  ): Promise<StakePoolByAuthorityInfo[]> {
    if (!stakingAuthority) {
      return [];
    }

    const results = await this.fetchDecodedStakePools(
      [
        {
          memcmp: {
            offset: 44,
            bytes: stakingAuthority,
          },
        },
      ],
      "Failed to decode stake pool account for authority"
    );

    return results.sort((a, b) => b.amountStaked - a.amountStaked);
  }

  async getStakeAccountSummary(address: string): Promise<StakeAccountSummary> {
    const pubkey = new PublicKey(address);
    const {
      accounts: [stakeAccount],
      stakeHistoryAccount,
      epoch,
    } = await this.loadAccountsWithEpochAndHistory([pubkey]);

    if (!stakeAccount) {
      throw new Error("Stake account not found");
    }

    if (!stakeHistoryAccount) {
      throw new Error("StakeHistory sysvar account not found");
    }

    const decoded = StakeAccount.fromAccountData(stakeAccount.data);
    if (decoded.state.__kind !== "Stake") {
      throw new Error(
        `Stake account is not delegated (state: ${decoded.state.__kind})`
      );
    }

    const activation = computeStakeActivation({
      accountLamports: stakeAccount.lamports,
      accountData: stakeAccount.data,
      currentEpoch: epoch,
      stakeHistory: decodeStakeHistory(stakeHistoryAccount.data),
      decodedAccount: decoded,
    });

    const metaData = decoded.state.meta;
    const delegation = decoded.state.stake.delegation;
    const withdrawableLamports = this.computeWithdrawableLamports(
      activation,
      stakeAccount.lamports
    );

    return {
      address,
      amountStaked: lamportsToSol(stakeAccount.lamports),
      delegatedStake: lamportsToSol(delegation.stake),
      withdrawableAmount: lamportsToSol(withdrawableLamports),
      activeStake: lamportsToSol(activation.active),
      inactiveStake: lamportsToSol(activation.inactive),
      rentExemptReserve: lamportsToSol(metaData.rentExemptReserve),
      stakingAuthority: metaData.authorized.staker.toBase58(),
      withdrawAuthority: metaData.authorized.withdrawer.toBase58(),
      status: activation.status,
      deactivationEpoch: delegation.deactivationEpoch.toString(),
    };
  }

  async getCurrentEpoch(): Promise<number> {
    const epochInfo = await this.connection.getEpochInfo();
    return Number(epochInfo.epoch);
  }

  async getSolPrice(): Promise<number> {
    try {
      const response = await fetch(WRAPPED_SOL_PRICE_ENDPOINT, {
        cache: "no-store",
      });

      if (!response.ok) {
        throw new Error(`Failed with status ${response.status}`);
      }

      const payload = (await response.json()) as Record<
        string,
        { usdPrice?: number }
      >;
      const price = payload[WRAPPED_SOL_MINT_ADDRESS]?.usdPrice;

      if (typeof price !== "number" || Number.isNaN(price)) {
        throw new Error("Malformed price response");
      }

      return price;
    } catch (error) {
      console.error("Failed to fetch SOL price:", error);
      return 0;
    }
  }

  async createStakeTransaction(params: {
    walletAddress: string;
    amount: number;
    transactionVersion?: StakingTransactionVersion;
  }): Promise<PreparedTransactionResult> {
    try {
      const { walletAddress, amount, transactionVersion } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const amountLamports = BigInt(solToLamports(amount));
      const rentExemption = await this.getMinimumBalanceForRentExemption();
      const minimumAmount = BigInt(solToLamports(MINIMUM_STAKE_SOL)) + rentExemption;

      if (amountLamports < minimumAmount) {
        return {
          success: false,
          error: `Amount too small. Minimum stake is ${lamportsToSol(minimumAmount).toFixed(3)} SOL`,
        };
      }

      const seed = generateStakeAccountSeed("stake");
      const stakePubkey = await PublicKey.createWithSeed(
        userPublicKey,
        seed,
        StakeProgram.programId
      );
      const instructions = [
        ...StakeProgram.createAccountWithSeed({
          fromPubkey: userPublicKey,
          stakePubkey,
          basePubkey: userPublicKey,
          seed,
          authorized: new Authorized(userPublicKey, userPublicKey),
          lockup: new Lockup(0, 0, userPublicKey),
          lamports: amountLamports,
        }).instructions,
        ...StakeProgram.delegate({
          stakePubkey,
          authorizedPubkey: userPublicKey,
          votePubkey: this.validatorVoteAccount,
        }).instructions,
      ];

      const prepared = await this.buildTransaction({
        payerKey: userPublicKey,
        instructions,
        transactionVersion,
      });

      return {
        success: true,
        ...prepared,
        stakeAccount: stakePubkey.toBase58(),
      };
    } catch (error) {
      console.error("Error preparing create stake transaction:", error);
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to prepare stake transaction",
      };
    }
  }

  async deactivateStakeTransaction(params: {
    walletAddress: string;
    stakeAccountAddress: string;
    withdrawAmount: number;
    transactionVersion?: StakingTransactionVersion;
  }): Promise<PreparedTransactionResult> {
    try {
      const {
        walletAddress,
        stakeAccountAddress,
        withdrawAmount,
        transactionVersion,
      } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const stakeAccountPubkey = new PublicKey(stakeAccountAddress);
      const withdrawLamports = BigInt(solToLamports(withdrawAmount));

      const stakeAccountInfo =
        await this.connection.getAccountInfo(stakeAccountPubkey);

      if (!stakeAccountInfo) {
        return { success: false, error: "Stake account not found" };
      }

      const decoded = StakeAccount.fromAccountData(stakeAccountInfo.data);
      if (decoded.state.__kind !== "Stake") {
        return {
          success: false,
          error: "Stake account is not delegated",
        };
      }

      const totalStakedLamports = decoded.state.stake.delegation.stake;
      const rentExemptReserveLamports = decoded.state.meta.rentExemptReserve;

      if (withdrawLamports <= 0n) {
        return { success: false, error: "Enter a valid amount to deactivate" };
      }

      if (withdrawLamports > totalStakedLamports) {
        return {
          success: false,
          error: "Insufficient staked SOL in selected account",
        };
      }

      let stakeToRemainLamports =
        totalStakedLamports > withdrawLamports
          ? totalStakedLamports - withdrawLamports
          : 0n;

      if (
        stakeToRemainLamports > 0n &&
        stakeToRemainLamports < rentExemptReserveLamports
      ) {
        stakeToRemainLamports = 0n;
      }

      const instructions: TransactionInstruction[] = [];

      if (stakeToRemainLamports > 0n) {
        const seed = generateStakeAccountSeed("split");
        const splitStakePubkey = await PublicKey.createWithSeed(
          userPublicKey,
          seed,
          StakeProgram.programId
        );

        instructions.push(
          ...StakeProgram.splitWithSeed(
            {
              stakePubkey: stakeAccountPubkey,
              authorizedPubkey: userPublicKey,
              splitStakePubkey,
              basePubkey: userPublicKey,
              seed,
              lamports: stakeToRemainLamports,
            },
            this.toSafeNumber(rentExemptReserveLamports)
          ).instructions
        );
      }

      instructions.push(
        ...StakeProgram.deactivate({
          stakePubkey: stakeAccountPubkey,
          authorizedPubkey: userPublicKey,
        }).instructions
      );

      const prepared = await this.buildTransaction({
        payerKey: userPublicKey,
        instructions,
        transactionVersion,
      });

      return {
        success: true,
        ...prepared,
      };
    } catch (error) {
      console.error("Error preparing deactivate stake transaction:", error);
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to prepare deactivate transaction",
      };
    }
  }

  async withdrawStakeTransaction(params: {
    walletAddress: string;
    stakeAccountAddress: string;
    transactionVersion?: StakingTransactionVersion;
  }): Promise<PreparedTransactionResult> {
    try {
      const { walletAddress, stakeAccountAddress, transactionVersion } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const stakeAccountPubkey = new PublicKey(stakeAccountAddress);

      const {
        accounts: [stakeAccountInfo],
        stakeHistoryAccount,
        epoch,
      } = await this.loadAccountsWithEpochAndHistory([stakeAccountPubkey]);

      if (!stakeAccountInfo) {
        return { success: false, error: "Stake account not found" };
      }

      if (!stakeHistoryAccount) {
        return {
          success: false,
          error: "StakeHistory sysvar account not found",
        };
      }

      const decoded = StakeAccount.fromAccountData(stakeAccountInfo.data);
      if (
        decoded.state.__kind !== "Stake" &&
        decoded.state.__kind !== "Initialized"
      ) {
        return { success: false, error: "Account is not an initialized stake account" };
      }

      const activation = computeStakeActivation({
        accountLamports: stakeAccountInfo.lamports,
        accountData: stakeAccountInfo.data,
        currentEpoch: epoch,
        stakeHistory: decodeStakeHistory(stakeHistoryAccount.data),
        decodedAccount: decoded,
      });

      if (
        activation.status !== "inactive" &&
        activation.status !== "deactivating"
      ) {
        return {
          success: false,
          error:
            "Stake account is still active or cooling down. Cannot withdraw yet.",
        };
      }

      const withdrawableLamports = this.computeWithdrawableLamports(
        activation,
        stakeAccountInfo.lamports
      );

      if (withdrawableLamports <= 0n) {
        return {
          success: false,
          error: "No withdrawable balance available yet.",
        };
      }

      const instructions = [
        ...StakeProgram.withdraw({
          stakePubkey: stakeAccountPubkey,
          authorizedPubkey: userPublicKey,
          toPubkey: userPublicKey,
          lamports: withdrawableLamports,
        }).instructions,
      ];

      const prepared = await this.buildTransaction({
        payerKey: userPublicKey,
        instructions,
        transactionVersion,
      });

      return {
        success: true,
        ...prepared,
      };
    } catch (error) {
      console.error("Error preparing withdraw stake transaction:", error);
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to prepare withdraw transaction",
      };
    }
  }

  async mergeStakeTransaction(params: {
    walletAddress: string;
    sourceStakeAddress: string;
    destinationStakeAddress: string;
    transactionVersion?: StakingTransactionVersion;
  }): Promise<PreparedTransactionResult> {
    try {
      const {
        walletAddress,
        sourceStakeAddress,
        destinationStakeAddress,
        transactionVersion,
      } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const sourceAccount = new PublicKey(sourceStakeAddress);
      const destinationAccount = new PublicKey(destinationStakeAddress);

      const validation = await this.validateMergeConditions(
        sourceAccount,
        destinationAccount
      );
      if (!validation.success) {
        return {
          success: false,
          error: validation.error ?? "Stake accounts cannot be merged",
        };
      }

      const instructions = [
        ...StakeProgram.merge({
          stakePubkey: destinationAccount,
          authorizedPubkey: userPublicKey,
          sourceStakePubKey: sourceAccount,
        }).instructions,
      ];

      const prepared = await this.buildTransaction({
        payerKey: userPublicKey,
        instructions,
        transactionVersion,
      });

      return {
        success: true,
        ...prepared,
      };
    } catch (error) {
      console.error("Error preparing merge stake transaction:", error);
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to prepare merge transaction",
      };
    }
  }

  private async buildTransaction(params: {
    payerKey: PublicKey;
    instructions: TransactionInstruction[];
    transactionVersion?: StakingTransactionVersion;
  }): Promise<{
    transaction: string;
    blockhash: string;
    lastValidBlockHeight: number;
  }> {
    const version = params.transactionVersion ?? "v1";
    const provisionalTx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: params.payerKey,
        recentBlockhash: PLACEHOLDER_BLOCKHASH,
        instructions: params.instructions,
      }).compileToV1Message({
        computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      })
    );

    const [{ blockhash, lastValidBlockHeight }, simulation, feeSamples] =
      await Promise.all([
        this.connection.getLatestBlockhash("finalized"),
        this.connection
          .simulateTransaction(provisionalTx, {
            sigVerify: false,
            replaceRecentBlockhash: true,
          })
          .catch((error) => {
            console.warn(
              "Transaction simulation failed, falling back to default resource limits:",
              error
            );
            return null;
          }),
        this.connection.getRecentPrioritizationFees().catch((error) => {
          console.warn(
            "Failed to fetch recent prioritization fees, falling back to default:",
            error
          );
          return null;
        }),
      ]);

    if (simulation?.value.err !== null && simulation?.value.err !== undefined) {
      throw new Error(
        `Transaction simulation failed: ${formatTransactionError(simulation.value.err)}`
      );
    }

    const computeUnitLimit = computeComputeUnitLimit(
      simulation?.value.unitsConsumed
    );
    const loadedAccountsDataSizeLimit = computeLoadedAccountsDataSizeLimit(
      simulation?.value.loadedAccountsDataSize
    );
    const p75MicroLamports = feeSamples
      ? computeP75MicroLamports(feeSamples)
      : null;
    const priorityFeeLamports = computePriorityFeeLamports(
      p75MicroLamports,
      computeUnitLimit
    );

    // In txv1, ComputeBudgetProgram instructions are no-ops and unset limits default to 0.
    // On v1, wallets like Phantom also leave transactionConfig unchanged, so set all three fields here.
    let message;
    if (version === "legacy") {
      const legacyMicroLamports =
        (priorityFeeLamports * 1_000_000n) / BigInt(computeUnitLimit);
      const legacyInstructions = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
        ...(legacyMicroLamports > 0n
          ? [
              ComputeBudgetProgram.setComputeUnitPrice({
                microLamports: legacyMicroLamports,
              }),
            ]
          : []),
        ...params.instructions,
      ];
      message = new TransactionMessage({
        payerKey: params.payerKey,
        recentBlockhash: blockhash,
        instructions: legacyInstructions,
      }).compileToLegacyMessage();
    } else {
      message = new TransactionMessage({
        payerKey: params.payerKey,
        recentBlockhash: blockhash,
        instructions: params.instructions,
      }).compileToV1Message({
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
        priorityFeeLamports,
      });
    }
    const transaction = new VersionedTransaction(message);

    return {
      transaction: encodeBase64(transaction.serialize()),
      blockhash,
      lastValidBlockHeight: this.toSafeNumber(lastValidBlockHeight),
    };
  }

  private toSafeNumber(value: bigint | number): number {
    if (typeof value === "bigint") {
      const num = Number(value);
      if (!Number.isSafeInteger(num)) {
        throw new Error(
          `BigInt is outside the safe Number range: ${value.toString(10)}`
        );
      }
      return num;
    }

    return value;
  }

  /**
   * Checks whether two stake accounts can be merged.
   * Reference: https://docs.solana.com/staking/stake-accounts#merging-stake-accounts
   */
  private async validateMergeConditions(
    sourceAccount: PublicKey,
    destinationAccount: PublicKey
  ): Promise<{ success: boolean; error?: string }> {
    const {
      accounts: [sourceInfo, destinationInfo],
      stakeHistoryAccount,
      epoch,
    } = await this.loadAccountsWithEpochAndHistory([
      sourceAccount,
      destinationAccount,
    ]);

    if (!sourceInfo) {
      return { success: false, error: "Source stake account not found." };
    }

    if (!destinationInfo) {
      return { success: false, error: "Destination stake account not found." };
    }

    if (!stakeHistoryAccount) {
      return {
        success: false,
        error: "Unable to fetch stake activation status for merge validation.",
      };
    }

    let sourceDecoded: StakeAccount;
    let destinationDecoded: StakeAccount;

    try {
      sourceDecoded = StakeAccount.fromAccountData(sourceInfo.data);
      destinationDecoded = StakeAccount.fromAccountData(destinationInfo.data);
    } catch (error) {
      console.error("Failed to decode stake account metadata:", error);
      return {
        success: false,
        error:
          "Unable to decode stake account metadata for merge validation.",
      };
    }

    const extractMeta = (decoded: StakeAccount): StakeAccountMeta | null => {
      if (
        decoded.state.__kind === "Stake" ||
        decoded.state.__kind === "Initialized"
      ) {
        return decoded.state.meta;
      }
      return null;
    };

    const sourceMeta = extractMeta(sourceDecoded);
    const destinationMeta = extractMeta(destinationDecoded);

    if (!sourceMeta || !destinationMeta) {
      return {
        success: false,
        error: "Unable to decode stake account metadata for merge validation.",
      };
    }

    if (!sourceMeta.authorized.staker.equals(destinationMeta.authorized.staker)) {
      return {
        success: false,
        error: "Stake accounts must share the same authorized staker to merge.",
      };
    }

    if (
      !sourceMeta.authorized.withdrawer.equals(
        destinationMeta.authorized.withdrawer
      )
    ) {
      return {
        success: false,
        error: "Stake accounts must share the same withdraw authority to merge.",
      };
    }

    const lockupMatches =
      sourceMeta.lockup.custodian.equals(destinationMeta.lockup.custodian) &&
      sourceMeta.lockup.epoch === destinationMeta.lockup.epoch &&
      sourceMeta.lockup.unixTimestamp === destinationMeta.lockup.unixTimestamp;

    if (!lockupMatches) {
      return {
        success: false,
        error:
          "Stake accounts must share the same lockup configuration to merge.",
      };
    }

    const sourceStake =
      sourceDecoded.state.__kind === "Stake" ? sourceDecoded.state.stake : null;
    const destinationStake =
      destinationDecoded.state.__kind === "Stake"
        ? destinationDecoded.state.stake
        : null;

    const sourceDelegation = sourceStake?.delegation;
    const destinationDelegation = destinationStake?.delegation;

    const sourceVoter = sourceDelegation?.voterPubkey;
    const destinationVoter = destinationDelegation?.voterPubkey;

    const sourceCredits = sourceStake?.creditsObserved;
    const destinationCredits = destinationStake?.creditsObserved;

    const sourceActivationEpoch = sourceDelegation?.activationEpoch;
    const destinationActivationEpoch = destinationDelegation?.activationEpoch;

    let sourceActivation: StakeActivation;
    let destinationActivation: StakeActivation;

    try {
      const stakeHistory = decodeStakeHistory(stakeHistoryAccount.data);
      sourceActivation = computeStakeActivation({
        accountLamports: sourceInfo.lamports,
        accountData: sourceInfo.data,
        currentEpoch: epoch,
        stakeHistory,
        decodedAccount: sourceDecoded,
      });
      destinationActivation = computeStakeActivation({
        accountLamports: destinationInfo.lamports,
        accountData: destinationInfo.data,
        currentEpoch: epoch,
        stakeHistory,
        decodedAccount: destinationDecoded,
      });
    } catch (error) {
      console.error("Failed to fetch stake activation status:", error);
      return {
        success: false,
        error: "Unable to fetch stake activation status for merge validation.",
      };
    }

    if (
      this.isTransientActivation(sourceActivation) ||
      this.isTransientActivation(destinationActivation)
    ) {
      return {
        success: false,
        error: "Cannot merge stakes that are partially activating or deactivating.",
      };
    }

    if (
      sourceActivation.status === "inactive" &&
      destinationActivation.status === "inactive"
    ) {
      return { success: true };
    }

    if (
      sourceActivation.status === "inactive" &&
      destinationActivation.status === "activating"
    ) {
      if (
        destinationActivationEpoch === undefined ||
        destinationActivationEpoch !== epoch ||
        destinationActivation.active > 0n
      ) {
        return {
          success: false,
          error: "Destination activating stake must still be activating to merge.",
        };
      }

      return { success: true };
    }

    if (
      sourceActivation.status === "activating" &&
      destinationActivation.status === "inactive"
    ) {
      return {
        success: false,
        error:
          "Select the activating stake as the destination account when merging.",
      };
    }

    if (
      sourceActivation.status === "active" &&
      destinationActivation.status === "active"
    ) {
      return this.validateMatchingVoterAndCredits({
        label: "Active",
        sourceVoter,
        destinationVoter,
        sourceCredits,
        destinationCredits,
      });
    }

    if (
      sourceActivation.status === "activating" &&
      destinationActivation.status === "activating"
    ) {
      if (
        sourceActivationEpoch === undefined ||
        destinationActivationEpoch === undefined ||
        sourceActivationEpoch !== destinationActivationEpoch ||
        sourceActivationEpoch !== epoch
      ) {
        return {
          success: false,
          error:
            "Activating stakes can only be merged during their shared activation epoch.",
        };
      }

      return this.validateMatchingVoterAndCredits({
        label: "Activating",
        sourceVoter,
        destinationVoter,
        sourceCredits,
        destinationCredits,
      });
    }

    return {
      success: false,
      error: "Selected stake accounts cannot be merged in their current states.",
    };
  }

  private validateMatchingVoterAndCredits(params: {
    label: "Active" | "Activating";
    sourceVoter: PublicKey | undefined;
    destinationVoter: PublicKey | undefined;
    sourceCredits: bigint | undefined;
    destinationCredits: bigint | undefined;
  }): { success: boolean; error?: string } {
    if (
      !params.sourceVoter ||
      !params.destinationVoter ||
      !params.sourceVoter.equals(params.destinationVoter)
    ) {
      return {
        success: false,
        error: `${params.label} stakes must share the same delegated vote account to merge.`,
      };
    }

    if (
      params.sourceCredits === undefined ||
      params.destinationCredits === undefined ||
      params.sourceCredits !== params.destinationCredits
    ) {
      return {
        success: false,
        error: `${params.label} stakes must share the same vote credits observed to merge.`,
      };
    }

    return { success: true };
  }

  private isTransientActivation(activation: StakeActivation): boolean {
    if (
      activation.status === "activating" ||
      activation.status === "deactivating"
    ) {
      return activation.active > 0n;
    }

    return false;
  }
}

export const serverStakingService = new ServerStakingService(connection);
