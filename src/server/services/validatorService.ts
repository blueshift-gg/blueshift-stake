import { Connection, PublicKey } from '@solana/web3.js';
import {
  connection,
  lamportsToSol,
  VALIDATOR_VOTE_ACCOUNT,
} from '@/utils/solana';

export const DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS = 200;
export const MIN_VALID_SLOT_DURATION_MS = 50;
export const MAX_VALID_SLOT_DURATION_MS = 1_000;

const PERFORMANCE_SAMPLE_LIMIT = 5;
const SLOT_DURATION_CACHE_TTL_MS = 60_000;

interface StakeWizValidatorResponse {
  activated_stake?: number | string;
  total_apy?: number | string;
  identity?: string;
}

export interface PerformanceSampleLike {
  numSlots: number | bigint;
  samplePeriodSecs: number;
}

export interface ValidatorStats {
  totalStake: number;
  apy: number;
  currentSlot: number;
  slotDurationMs: number;
  upcomingLeaderSlots: number[];
}

export function calculateSlotDurationMs(
  samples: ReadonlyArray<PerformanceSampleLike>
): number {
  let totalPeriodMs = 0;
  let totalSlots = 0;

  for (const sample of samples) {
    const slots = Number(sample.numSlots);
    const periodSecs = sample.samplePeriodSecs;

    if (
      !Number.isFinite(slots) ||
      slots <= 0 ||
      !Number.isFinite(periodSecs) ||
      periodSecs <= 0
    ) {
      continue;
    }

    totalPeriodMs += periodSecs * 1_000;
    totalSlots += slots;
  }

  if (totalSlots <= 0 || totalPeriodMs <= 0) {
    return DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS;
  }

  const rawMs = Math.round((totalPeriodMs / totalSlots) * 10) / 10;
  return Math.min(
    MAX_VALID_SLOT_DURATION_MS,
    Math.max(MIN_VALID_SLOT_DURATION_MS, rawMs)
  );
}

export class ValidatorService {
  private connection: Connection;
  private voteAccount: PublicKey;
  private readonly stakeWizEndpoint = 'https://api.stakewiz.com/validator';
  private readonly maxRetries = 3;
  private readonly retryDelayMs = 500;
  private readonly requestTimeoutMs = 5_000;

  private cachedSlotDuration: { value: number; fetchedAtMs: number } | null =
    null;
  private cachedIdentity: string | null = null;

  constructor(
    rpcConnection: Connection = connection,
    voteAccount: PublicKey = VALIDATOR_VOTE_ACCOUNT
  ) {
    this.connection = rpcConnection;
    this.voteAccount = voteAccount;
  }

  private async fetchClusterSlotDurationMs(): Promise<number> {
    const nowMs = performance.now();
    if (
      this.cachedSlotDuration &&
      nowMs - this.cachedSlotDuration.fetchedAtMs < SLOT_DURATION_CACHE_TTL_MS
    ) {
      return this.cachedSlotDuration.value;
    }

    try {
      const samples = await this.connection.getRecentPerformanceSamples(
        PERFORMANCE_SAMPLE_LIMIT
      );
      const durationMs = calculateSlotDurationMs(samples);
      this.cachedSlotDuration = { value: durationMs, fetchedAtMs: nowMs };
      return durationMs;
    } catch (error) {
      console.error('Failed to fetch recent performance samples:', error);
      return (
        this.cachedSlotDuration?.value ??
        DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS
      );
    }
  }

  private async fetchVoteAccountFallback(voteAccountBase58: string): Promise<{
    identity: string | null;
    totalStake: number;
  }> {
    try {
      const voteAccounts = await this.connection.getVoteAccounts('finalized');
      const allAccounts = [...voteAccounts.current, ...voteAccounts.delinquent];
      const match = allAccounts.find(
        (account) => account.votePubkey === voteAccountBase58
      );

      if (!match) {
        return { identity: null, totalStake: 0 };
      }

      return {
        identity: match.nodePubkey,
        totalStake: lamportsToSol(match.activatedStake),
      };
    } catch (error) {
      console.error('Failed to fetch vote accounts fallback:', error);
      return { identity: null, totalStake: 0 };
    }
  }

  private async getLeaderSlotsForIdentity(
    identity: string,
    slot?: bigint
  ): Promise<number[] | null> {
    if (!identity) {
      return null;
    }

    try {
      const result = await this.connection.getLeaderSchedule(slot ?? null, {
        commitment: 'processed',
        identity,
      });

      if (!result) {
        return null;
      }

      const slots = result[identity];
      return Array.isArray(slots) ? slots.map((s) => Number(s)) : null;
    } catch (error) {
      console.error('Failed to fetch leader schedule via RPC:', error);
      return null;
    }
  }

  // Get our validator's information and stats using vote account directly
  async getOurValidatorInfo(): Promise<ValidatorStats> {
    try {
      const voteAccountBase58 = this.voteAccount.toBase58();
      let epochSampleStartMs = 0;

      const epochInfoPromise = this.connection
        .getEpochInfo('processed')
        .then((info) => {
          epochSampleStartMs = performance.now();
          return info;
        });

      const cachedIdentityAtStart = this.cachedIdentity;
      const leaderSchedulePromise = cachedIdentityAtStart
        ? this.getLeaderSlotsForIdentity(cachedIdentityAtStart)
        : Promise.resolve(null);

      const [stakeWizResult, epochInfo, slotDurationMs, prefetchedLeaderSlots] =
        await Promise.all([
          this.fetchStakeWizValidator(voteAccountBase58).catch((error) => {
            console.error('StakeWiz fetch failed, falling back to RPC:', error);
            return null;
          }),
          epochInfoPromise,
          this.fetchClusterSlotDurationMs(),
          leaderSchedulePromise,
        ]);

      let totalStake = 0;
      let apy = 0;
      let validatorIdentity: string | null = null;

      if (stakeWizResult) {
        const activatedStakeSol = Number(stakeWizResult.activated_stake ?? 0);
        totalStake = Number.isFinite(activatedStakeSol) ? activatedStakeSol : 0;

        const totalApyValue = Number(stakeWizResult.total_apy ?? 0);
        apy =
          Number.isFinite(totalApyValue) && totalApyValue > 0
            ? totalApyValue
            : 0;

        validatorIdentity = stakeWizResult.identity ?? null;
      }

      if (!validatorIdentity || totalStake <= 0) {
        const fallback = await this.fetchVoteAccountFallback(voteAccountBase58);
        if (!validatorIdentity && fallback.identity) {
          validatorIdentity = fallback.identity;
        }
        if (totalStake <= 0 && fallback.totalStake > 0) {
          totalStake = fallback.totalStake;
        }
      }

      if (validatorIdentity) {
        this.cachedIdentity = validatorIdentity;
      }

      const absoluteSlot = Number(epochInfo.absoluteSlot);
      const slotIndex = Number(epochInfo.slotIndex);
      const epochStartSlot = absoluteSlot - slotIndex;

      let leaderSlots = prefetchedLeaderSlots;
      if (
        !leaderSlots &&
        validatorIdentity &&
        validatorIdentity !== cachedIdentityAtStart
      ) {
        leaderSlots = await this.getLeaderSlotsForIdentity(
          validatorIdentity,
          epochInfo.absoluteSlot
        );
      }

      const serverElapsedMs =
        epochSampleStartMs > 0
          ? Math.max(0, performance.now() - epochSampleStartMs)
          : 0;
      const compensatedCurrentSlot =
        absoluteSlot + Math.floor(serverElapsedMs / slotDurationMs);

      const upcomingLeaderSlots: number[] = [];
      if (Array.isArray(leaderSlots)) {
        for (const relativeSlot of leaderSlots) {
          const absoluteLeaderSlot = epochStartSlot + relativeSlot;
          if (absoluteLeaderSlot > compensatedCurrentSlot) {
            upcomingLeaderSlots.push(absoluteLeaderSlot);
          }
        }
      }

      return {
        totalStake,
        apy,
        currentSlot: compensatedCurrentSlot,
        slotDurationMs,
        upcomingLeaderSlots,
      };
    } catch (error) {
      console.error('Error fetching validator info:', error);
      return {
        totalStake: 0,
        apy: 0,
        currentSlot: 0,
        slotDurationMs:
          this.cachedSlotDuration?.value ??
          DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS,
        upcomingLeaderSlots: [],
      };
    }
  }

  private async fetchStakeWizValidator(
    voteAccount: string,
    attempt = 1
  ): Promise<StakeWizValidatorResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error('StakeWiz request timed out')),
      this.requestTimeoutMs
    );

    try {
      const response = await fetch(`${this.stakeWizEndpoint}/${voteAccount}`, {
        headers: {
          accept: 'application/json',
        },
        cache: 'no-store',
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`StakeWiz responded with ${response.status}`);
      }

      return (await response.json()) as StakeWizValidatorResponse;
    } catch (error) {
      if (attempt >= this.maxRetries) {
        throw error;
      }

      await new Promise((resolve) =>
        setTimeout(resolve, this.retryDelayMs * attempt)
      );
      return this.fetchStakeWizValidator(voteAccount, attempt + 1);
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const validatorService = new ValidatorService();
