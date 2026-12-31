import {
  Authorized,
  Connection,
  Keypair,
  Lockup,
  PublicKey,
  StakeAccount,
  StakeProgram,
  TransactionMessage,
  VersionedTransaction,
  type Blockhash,
  type StakeAccountMeta,
  type TransactionInstruction,
  type V1TransactionConfig,
} from "@solana/web3.js";
import {
  computeStakeActivation,
  fetchStakeHistory,
  getStakeActivation,
  type StakeActivation,
} from "@/server/utils/stakeActivation";
import {
  connection,
  encodeBase64,
  lamportsToSol,
  solToLamports,
  VALIDATOR_VOTE_ACCOUNT,
} from "@/utils/solana";

const WRAPPED_SOL_MINT_ADDRESS = "So11111111111111111111111111111111111111112";
const WRAPPED_SOL_PRICE_ENDPOINT = `https://lite-api.jup.ag/price/v3?ids=${WRAPPED_SOL_MINT_ADDRESS}`;

export const DEFAULT_V1_COMPUTE_UNIT_LIMIT = 100_000;
export const DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 524_288; // 512 KiB (16 x 32 KiB pages; Core BPF Stake ELF + sysvars is ~233 KiB)

const V1_MIN_COMPUTE_UNIT_LIMIT = 50_000;
const V1_MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
const V1_ACCOUNT_DATA_PAGE_BYTES = 32_768;
const V1_SIMULATION_PROBE_CONFIG: V1TransactionConfig = {
  computeUnitLimit: 400_000,
  loadedAccountsDataSizeLimit: 1_048_576,
};
const SIMULATION_PLACEHOLDER_BLOCKHASH =
  "11111111111111111111111111111111" as Blockhash;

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
  activationState: string;
  rentExemptReserve: number;
  stakingAuthority: string;
  withdrawAuthority: string;
  status: string;
  deactivationEpoch: string;
}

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

  async getStakePools(): Promise<StakePoolInfo[]> {
    const stakeAccounts = await this.connection.getProgramAccounts(
      StakeProgram.programId,
      {
        commitment: "finalized",
        filters: [
          {
            memcmp: {
              offset: 124,
              bytes: this.validatorVoteAccount.toBase58(),
            },
          },
        ],
      }
    );

    const results: StakePoolInfo[] = [];

    for (const account of stakeAccounts) {
      try {
        const decoded = StakeAccount.fromAccountData(account.account.data);
        if (decoded.state.__kind !== "Stake") {
          continue;
        }

        const delegationStake = decoded.state.stake.delegation.stake;

        results.push({
          address: account.pubkey.toBase58(),
          amountStaked: lamportsToSol(delegationStake),
          stakingAuthority: decoded.state.meta.authorized.staker.toBase58(),
        });
      } catch (error) {
        console.error(
          "Failed to decode stake pool account",
          error,
          account.pubkey.toBase58()
        );
      }
    }

    return results;
  }

  async getStakePoolsByAuthority(
    stakingAuthority: string
  ): Promise<StakePoolByAuthorityInfo[]> {
    if (!stakingAuthority) {
      return [];
    }

    const stakeAccounts = await this.connection.getProgramAccounts(
      StakeProgram.programId,
      {
        commitment: "finalized",
        filters: [
          {
            memcmp: {
              offset: 124,
              bytes: this.validatorVoteAccount.toBase58(),
            },
          },
          {
            memcmp: {
              offset: 44,
              bytes: stakingAuthority,
            },
          },
        ],
      }
    );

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
        console.error(
          "Failed to decode stake pool account for authority",
          error,
          account.pubkey.toBase58()
        );
      }
    }

    return results.sort((a, b) => b.amountStaked - a.amountStaked);
  }

  async getStakeAccountSummary(address: string): Promise<StakeAccountSummary> {
    const pubkey = new PublicKey(address);

    const [stakeAccount, epochInfo, stakeHistory, rentExemptLamports] =
      await Promise.all([
        this.connection.getAccountInfo(pubkey),
        this.connection.getEpochInfo(),
        fetchStakeHistory(this.connection),
        this.getMinimumBalanceForRentExemption(),
      ]);

    if (!stakeAccount) {
      throw new Error("Stake account not found");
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
      currentEpoch: epochInfo.epoch,
      stakeHistory,
    });

    const metaData = decoded.state.meta;
    const delegation = decoded.state.stake.delegation;

    const isWithdrawable =
      activation.status === "inactive" || activation.status === "deactivating";

    const withdrawableLamports = isWithdrawable
      ? activation.inactive +
        (activation.active === 0n ? metaData.rentExemptReserve : 0n)
      : 0n;

    return {
      address,
      amountStaked: lamportsToSol(stakeAccount.lamports),
      delegatedStake: lamportsToSol(delegation.stake),
      withdrawableAmount: lamportsToSol(withdrawableLamports),
      activeStake: lamportsToSol(activation.active),
      inactiveStake: lamportsToSol(activation.inactive),
      activationState: activation.status,
      rentExemptReserve: lamportsToSol(rentExemptLamports),
      stakingAuthority: metaData.authorized.staker.toBase58(),
      withdrawAuthority: metaData.authorized.withdrawer.toBase58(),
      status: activation.status,
      deactivationEpoch: delegation.deactivationEpoch.toString(),
    } satisfies StakeAccountSummary;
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
  }): Promise<PreparedTransactionResult> {
    try {
      const { walletAddress, amount } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const amountLamports = solToLamports(amount);
      const rentExemption = await this.getMinimumBalanceForRentExemption();
      const minimumAmount =
        solToLamports(0.001) + this.toLamportsNumber(rentExemption);

      if (amountLamports < minimumAmount) {
        return {
          success: false,
          error: `Amount too small. Minimum stake is ${lamportsToSol(minimumAmount).toFixed(3)} SOL`,
        };
      }

      const stakeAccount = await Keypair.generate();
      const instructions = [
        ...StakeProgram.createAccount({
          fromPubkey: userPublicKey,
          stakePubkey: stakeAccount.publicKey,
          authorized: new Authorized(userPublicKey, userPublicKey),
          lockup: new Lockup(0, 0, userPublicKey),
          lamports: amountLamports,
        }).instructions,
        ...StakeProgram.delegate({
          stakePubkey: stakeAccount.publicKey,
          authorizedPubkey: userPublicKey,
          votePubkey: this.validatorVoteAccount,
        }).instructions,
      ];

      const prepared = await this.buildV1Transaction({
        payerKey: userPublicKey,
        instructions,
        signers: [stakeAccount],
      });

      return {
        success: true,
        ...prepared,
        stakeAccount: stakeAccount.publicKey.toBase58(),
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
  }): Promise<PreparedTransactionResult> {
    try {
      const { walletAddress, stakeAccountAddress, withdrawAmount } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const stakeAccountPubkey = new PublicKey(stakeAccountAddress);
      const withdrawLamports = solToLamports(withdrawAmount);

      const stakeAccountInfo =
        await this.connection.getAccountInfo(stakeAccountPubkey);

      if (!stakeAccountInfo) {
        throw new Error("Stake account not found");
      }

      const decoded = StakeAccount.fromAccountData(stakeAccountInfo.data);
      if (decoded.state.__kind !== "Stake") {
        return {
          success: false,
          error: "Stake account is not delegated",
        };
      }

      const totalStakedLamports = this.toLamportsNumber(
        decoded.state.stake.delegation.stake
      );
      const rentExemptReserveLamports = this.toLamportsNumber(
        decoded.state.meta.rentExemptReserve
      );

      if (withdrawLamports <= 0) {
        return { success: false, error: "Enter a valid amount to deactivate" };
      }

      if (withdrawLamports > totalStakedLamports) {
        return {
          success: false,
          error: "Insufficient staked SOL in selected account",
        };
      }

      let stakeToRemainLamports = Math.max(
        totalStakedLamports - withdrawLamports,
        0
      );

      if (
        stakeToRemainLamports > 0 &&
        stakeToRemainLamports < rentExemptReserveLamports
      ) {
        stakeToRemainLamports = 0;
      }

      const instructions: TransactionInstruction[] = [];
      let splitStakeAccount: Keypair | undefined;

      if (stakeToRemainLamports > 0) {
        splitStakeAccount = await Keypair.generate();

        instructions.push(
          ...StakeProgram.split(
            {
              stakePubkey: stakeAccountPubkey,
              authorizedPubkey: userPublicKey,
              splitStakePubkey: splitStakeAccount.publicKey,
              lamports: stakeToRemainLamports,
            },
            rentExemptReserveLamports
          ).instructions
        );
      }

      instructions.push(
        ...StakeProgram.deactivate({
          stakePubkey: stakeAccountPubkey,
          authorizedPubkey: userPublicKey,
        }).instructions
      );

      const prepared = await this.buildV1Transaction({
        payerKey: userPublicKey,
        instructions,
        signers: splitStakeAccount ? [splitStakeAccount] : undefined,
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
  }): Promise<PreparedTransactionResult> {
    try {
      const { walletAddress, stakeAccountAddress } = params;
      const userPublicKey = new PublicKey(walletAddress);
      const stakeAccountPubkey = new PublicKey(stakeAccountAddress);

      const stakeAccountInfo =
        await this.connection.getAccountInfo(stakeAccountPubkey);
      if (!stakeAccountInfo) {
        return { success: false, error: "Stake account not found" };
      }

      const decoded = StakeAccount.fromAccountData(stakeAccountInfo.data);
      if (
        decoded.state.__kind !== "Stake" &&
        decoded.state.__kind !== "Initialized"
      ) {
        return { success: false, error: "Account is not an initialized stake account" };
      }

      const activation = await getStakeActivation(
        this.connection,
        stakeAccountPubkey,
        { accountInfo: stakeAccountInfo }
      );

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

      const withdrawableLamports =
        activation.active === 0n
          ? this.toLamportsNumber(
              activation.inactive + decoded.state.meta.rentExemptReserve
            )
          : this.toLamportsNumber(activation.inactive);

      const instructions = [
        ...StakeProgram.withdraw({
          stakePubkey: stakeAccountPubkey,
          authorizedPubkey: userPublicKey,
          toPubkey: userPublicKey,
          lamports: withdrawableLamports,
        }).instructions,
      ];

      const prepared = await this.buildV1Transaction({
        payerKey: userPublicKey,
        instructions,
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
  }): Promise<PreparedTransactionResult> {
    try {
      const { walletAddress, sourceStakeAddress, destinationStakeAddress } =
        params;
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

      const prepared = await this.buildV1Transaction({
        payerKey: userPublicKey,
        instructions,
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

  private async resolveV1TransactionConfig(
    payerKey: PublicKey,
    instructions: TransactionInstruction[]
  ): Promise<V1TransactionConfig> {
    const fallback: V1TransactionConfig = {
      computeUnitLimit: DEFAULT_V1_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    };

    if (typeof this.connection.simulateTransaction !== "function") {
      return fallback;
    }

    try {
      const probeMessage = new TransactionMessage({
        payerKey,
        recentBlockhash: SIMULATION_PLACEHOLDER_BLOCKHASH,
        instructions,
        transactionConfig: V1_SIMULATION_PROBE_CONFIG,
      }).compileToV1Message();
      const probeTransaction = new VersionedTransaction(probeMessage);

      const simulation = await this.connection.simulateTransaction(
        probeTransaction,
        {
          sigVerify: false,
          replaceRecentBlockhash: true,
        }
      );

      if (simulation.value.err !== null) {
        return fallback;
      }

      const computeUnitLimit =
        simulation.value.unitsConsumed != null &&
        simulation.value.unitsConsumed > 0n
          ? Math.min(
              V1_MAX_COMPUTE_UNIT_LIMIT,
              Math.max(
                V1_MIN_COMPUTE_UNIT_LIMIT,
                Math.ceil(Number(simulation.value.unitsConsumed) * 1.5)
              )
            )
          : DEFAULT_V1_COMPUTE_UNIT_LIMIT;

      const loadedAccountsDataSizeLimit =
        typeof simulation.value.loadedAccountsDataSize === "number" &&
        simulation.value.loadedAccountsDataSize > 0
          ? Math.ceil(
              (simulation.value.loadedAccountsDataSize +
                V1_ACCOUNT_DATA_PAGE_BYTES) /
                V1_ACCOUNT_DATA_PAGE_BYTES
            ) * V1_ACCOUNT_DATA_PAGE_BYTES
          : DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT;

      return {
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
      };
    } catch {
      return fallback;
    }
  }

  private async buildV1Transaction(params: {
    payerKey: PublicKey;
    instructions: TransactionInstruction[];
    signers?: Keypair[];
    transactionConfig?: V1TransactionConfig;
  }): Promise<{
    transaction: string;
    blockhash: string;
    lastValidBlockHeight: number;
  }> {
    const [{ blockhash, lastValidBlockHeight }, transactionConfig] =
      await Promise.all([
        this.connection.getLatestBlockhash("finalized"),
        params.transactionConfig
          ? Promise.resolve(params.transactionConfig)
          : this.resolveV1TransactionConfig(
              params.payerKey,
              params.instructions
            ),
      ]);

    const message = new TransactionMessage({
      payerKey: params.payerKey,
      recentBlockhash: blockhash,
      instructions: params.instructions,
      transactionConfig,
    }).compileToV1Message();
    const transaction = new VersionedTransaction(message);

    if (params.signers && params.signers.length > 0) {
      await transaction.sign(params.signers, {
        lastValidBlockHeight: BigInt(lastValidBlockHeight),
      });
    }

    return {
      transaction: encodeBase64(transaction.serialize()),
      blockhash,
      lastValidBlockHeight: this.toLamportsNumber(lastValidBlockHeight),
    };
  }

  private toLamportsNumber(value: bigint | number): number {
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
    const [sourceInfo, destinationInfo, epochInfo, stakeHistory] =
      await Promise.all([
        this.connection.getAccountInfo(sourceAccount),
        this.connection.getAccountInfo(destinationAccount),
        this.connection.getEpochInfo(),
        fetchStakeHistory(this.connection),
      ]);

    if (!sourceInfo) {
      return { success: false, error: "Source stake account not found." };
    }

    if (!destinationInfo) {
      return { success: false, error: "Destination stake account not found." };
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
      sourceActivation = computeStakeActivation({
        accountLamports: sourceInfo.lamports,
        accountData: sourceInfo.data,
        currentEpoch: epochInfo.epoch,
        stakeHistory,
      });
      destinationActivation = computeStakeActivation({
        accountLamports: destinationInfo.lamports,
        accountData: destinationInfo.data,
        currentEpoch: epochInfo.epoch,
        stakeHistory,
      });
    } catch (error) {
      console.error("Failed to fetch stake activation status:", error);
      return {
        success: false,
        error: "Unable to fetch stake activation status for merge validation.",
      };
    }

    const currentEpochBigInt = BigInt(epochInfo.epoch);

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
      if (!destinationDelegation) {
        return {
          success: false,
          error: "Destination activating stake is missing delegation data.",
        };
      }

      if (
        destinationActivationEpoch === undefined ||
        destinationActivationEpoch !== currentEpochBigInt ||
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
      if (!sourceDelegation || !destinationDelegation) {
        return {
          success: false,
          error: "Active stakes must include delegation data to merge.",
        };
      }

      if (!sourceVoter || !destinationVoter || !sourceVoter.equals(destinationVoter)) {
        return {
          success: false,
          error:
            "Active stakes must share the same delegated vote account to merge.",
        };
      }

      if (
        sourceCredits === undefined ||
        destinationCredits === undefined ||
        sourceCredits !== destinationCredits
      ) {
        return {
          success: false,
          error:
            "Active stakes must share the same vote credits observed to merge.",
        };
      }

      return { success: true };
    }

    if (
      sourceActivation.status === "activating" &&
      destinationActivation.status === "activating"
    ) {
      if (!sourceDelegation || !destinationDelegation) {
        return {
          success: false,
          error: "Activating stakes must include delegation data to merge.",
        };
      }

      if (
        sourceActivationEpoch === undefined ||
        destinationActivationEpoch === undefined ||
        sourceActivationEpoch !== destinationActivationEpoch ||
        sourceActivationEpoch !== currentEpochBigInt
      ) {
        return {
          success: false,
          error:
            "Activating stakes can only be merged during their shared activation epoch.",
        };
      }

      if (!sourceVoter || !destinationVoter || !sourceVoter.equals(destinationVoter)) {
        return {
          success: false,
          error:
            "Activating stakes must share the same delegated vote account to merge.",
        };
      }

      if (
        sourceCredits === undefined ||
        destinationCredits === undefined ||
        sourceCredits !== destinationCredits
      ) {
        return {
          success: false,
          error:
            "Activating stakes must share identical vote credits observed to merge.",
        };
      }

      if (sourceActivation.active > 0n || destinationActivation.active > 0n) {
        return {
          success: false,
          error:
            "Cannot merge activating stakes once any portion has become active.",
        };
      }

      return { success: true };
    }

    return {
      success: false,
      error: "Selected stake accounts cannot be merged in their current states.",
    };
  }

  private isTransientActivation(activation: StakeActivation | undefined): boolean {
    if (!activation) {
      return false;
    }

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
