"use client";
import Badge from "@/components/Badge/Badge";
import Icon from "@/components/Icon/Icon";
import { shortenString } from "@/utils/utils";
import {
  formatNumber,
  formatPercent,
  formatSlotDurationEstimate,
  formatSol,
} from "@/utils/format";
import {
  createSlotAnchor,
  DEFAULT_SLOT_DURATION_MS,
  estimateCurrentSlot,
  type SlotAnchor,
} from "@/utils/slotEstimator";
import classNames from "classnames";
import { useTranslations } from "next-intl";
import { motion } from "motion/react";
import { trpc } from "@/utils/trpc";
import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { VALIDATOR_VOTE_ACCOUNT } from "@/utils/solana";
import Image from "next/image";

const REFRESH_TRIGGER_DELAY_MS = 800;
const REFRESH_RETRY_DELAY_MS = 2_000;
const MAX_SLOT_REFRESH_RETRIES = 3;
const VALIDATOR_STATS_REFRESH_INTERVAL_MS = 20_000;

export default function NetworkStats() {
  const t = useTranslations();
  const {
    data: validatorStatsData,
    status: validatorStatus,
    fetchStatus: validatorFetchStatus,
    refetch: refetchValidatorStats,
  } = trpc.validator.stats.useQuery(undefined, {
    refetchInterval: VALIDATOR_STATS_REFRESH_INTERVAL_MS,
    refetchOnWindowFocus: true,
  });

  const validatorStats = validatorStatsData ?? {
    totalStake: 0,
    apy: 0,
    currentSlot: 0,
    slotDurationMs: DEFAULT_SLOT_DURATION_MS,
    upcomingLeaderSlots: [],
  };

  const slotDurationMs =
    validatorStats.slotDurationMs > 0
      ? validatorStats.slotDurationMs
      : DEFAULT_SLOT_DURATION_MS;

  // Track an immutable RPC baseline so projection stays monotonic and drift-corrected between refreshes.
  const slotAnchorRef = useRef<SlotAnchor>(
    createSlotAnchor({
      rpcSlot: 0,
      slotDurationMs: DEFAULT_SLOT_DURATION_MS,
      nowMs: 0,
    })
  );
  const [projectedSlotEstimate, setProjectedSlotEstimate] = useState(0);

  useEffect(() => {
    const latestNetworkSlot = validatorStats.currentSlot;

    if (!latestNetworkSlot || latestNetworkSlot <= 0) {
      return;
    }

    const nowMs = performance.now();
    const nextAnchor = createSlotAnchor({
      rpcSlot: latestNetworkSlot,
      slotDurationMs,
      nowMs,
      previousDisplayedSlot: slotAnchorRef.current.rpcSlot > 0
        ? estimateCurrentSlot(slotAnchorRef.current, nowMs)
        : undefined,
    });
    slotAnchorRef.current = nextAnchor;
    setProjectedSlotEstimate(estimateCurrentSlot(nextAnchor, nowMs));
  }, [validatorStats.currentSlot, slotDurationMs]);

  const effectiveSlot =
    projectedSlotEstimate > 0
      ? projectedSlotEstimate
      : (validatorStats.currentSlot ?? 0);

  const upcomingLeaderSlots = validatorStats.upcomingLeaderSlots;

  const nextScheduledSlot = useMemo(() => {
    const schedule = upcomingLeaderSlots ?? [];

    if (schedule.length === 0) {
      return null;
    }

    const upcomingFutureSlot = schedule.find((slot) => slot > effectiveSlot);

    return upcomingFutureSlot ?? schedule[schedule.length - 1] ?? null;
  }, [upcomingLeaderSlots, effectiveSlot]);

  const hasReachedScheduledSlot =
    nextScheduledSlot !== null && nextScheduledSlot <= effectiveSlot;

  useEffect(() => {
    if (
      validatorStats.currentSlot <= 0 ||
      !upcomingLeaderSlots ||
      upcomingLeaderSlots.length === 0 ||
      hasReachedScheduledSlot
    ) {
      return;
    }

    const tickIntervalMs = Math.max(100, Math.round(slotDurationMs));

    const interval = setInterval(() => {
      const anchor = slotAnchorRef.current;
      if (anchor.rpcSlot <= 0) {
        return;
      }

      setProjectedSlotEstimate(estimateCurrentSlot(anchor, performance.now()));
    }, tickIntervalMs);

    return () => clearInterval(interval);
  }, [
    validatorStats.currentSlot,
    upcomingLeaderSlots,
    hasReachedScheduledSlot,
    slotDurationMs,
  ]);

  const validatorVoteAccount = VALIDATOR_VOTE_ACCOUNT.toBase58();
  const validatorUrl = process.env.NEXT_PUBLIC_VALIDATOR_URL;

  const slotsUntilNextLeader = useMemo(() => {
    if (nextScheduledSlot === null) {
      return null;
    }

    return Math.max(nextScheduledSlot - effectiveSlot, 0);
  }, [nextScheduledSlot, effectiveSlot]);

  const nextLeaderEtaLabel = useMemo(() => {
    if (slotsUntilNextLeader === null) {
      return "TBD";
    }

    if (!Number.isFinite(slotsUntilNextLeader)) {
      return "N/A";
    }

    return formatSlotDurationEstimate(slotsUntilNextLeader * slotDurationMs);
  }, [slotsUntilNextLeader, slotDurationMs]);

  const nextLeaderSlotsLabel = useMemo(() => {
    if (slotsUntilNextLeader === null || !Number.isFinite(slotsUntilNextLeader)) {
      return null;
    }

    return `${formatNumber(slotsUntilNextLeader)} ${slotsUntilNextLeader === 1 ? "slot" : "slots"}`;
  }, [slotsUntilNextLeader]);

  const isInitialValidatorLoad = validatorStatus === "pending";
  const isValidatorError = validatorStatus === "error";

  useEffect(() => {
    if (isValidatorError || nextScheduledSlot === null || !hasReachedScheduledSlot) {
      return;
    }

    const triggerRefetch = () => {
      if (typeof document !== "undefined" && document.hidden) {
        return;
      }
      void refetchValidatorStats({ cancelRefetch: false });
    };

    let retryInterval: ReturnType<typeof setInterval> | undefined;
    let retries = 0;
    const initialTimeout = setTimeout(() => {
      triggerRefetch();
      retryInterval = setInterval(() => {
        if (retries >= MAX_SLOT_REFRESH_RETRIES) {
          if (retryInterval) {
            clearInterval(retryInterval);
          }
          return;
        }
        retries += 1;
        triggerRefetch();
      }, REFRESH_RETRY_DELAY_MS);
    }, REFRESH_TRIGGER_DELAY_MS);

    return () => {
      clearTimeout(initialTimeout);
      if (retryInterval) {
        clearInterval(retryInterval);
      }
    };
  }, [
    isValidatorError,
    nextScheduledSlot,
    hasReachedScheduledSlot,
    refetchValidatorStats,
  ]);

  const isValidatorRefreshing =
    validatorFetchStatus === "fetching" && !isInitialValidatorLoad;
  const shouldShowNextLeaderLoading =
    !isValidatorError &&
    (isInitialValidatorLoad ||
      (hasReachedScheduledSlot && isValidatorRefreshing));

  return (
    <motion.div className="w-full border-y border-border">
      <div className="wrapper !px-0">
        <div className="grid grid-cols-2 xl:grid-cols-4 xl:gap-x-6 divide-x divide-border xl:divide-x-0 xl:divide-y-0 relative">
          <div className="absolute h-px w-full bg-border z-10 top-1/2 -translate-y-1/2 xl:hidden"></div>
          <StatCard title={t("ui.validator")} useMonospace={false}>
            <div className="absolute w-full xl:w-[calc(100%+24px)] h-[calc(100%+1px)] left-0 -top-[1px] overflow-hidden pointer-events-none">
              <div className="absolute w-[1350px] h-[500px] mix-blend-color-dodge top-1/3 -translate-y-3/5 left-1/2 -translate-x-1/2">
                <img
                  src="/graphics/validator-eclipse.webp"
                  alt="Validator eclipse effect"
                  className="max-w-none"
                />
              </div>
              <div className="w-full h-full mix-blend-plus-lighter [mask-image:linear-gradient(270deg,rgba(217,217,217,0)_-0.18%,rgba(115,115,115,0.2)_99.82%)]">
                <img
                  src="/graphics/validator-bg.webp"
                  alt="Validator BG"
                  className="object-cover"
                />
              </div>
            </div>
            {validatorUrl ? (
              <a
                className="flex items-center gap-x-2.5 group/link"
                href={validatorUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Image
                  src="/icons/blueshift.svg"
                  alt="Blueshift Icon"
                  className="relative z-20 w-6 h-6"
                />
                <div>{shortenString(validatorVoteAccount, 8)}</div>
                <div className="group-hover/link:text-primary focus:outline-none h-4 w-4 text-tertiary/50 hover:text-primary transition">
                  <Icon name="ExternalLink" />
                </div>
              </a>
            ) : (
              <div className="flex items-center gap-x-2.5">
                <img
                  src="/icons/blueshift.svg"
                  alt="Blueshift Icon"
                  className="relative z-20 w-6 h-6"
                />
                <div>{shortenString(validatorVoteAccount, 8)}</div>
              </div>
            )}
          </StatCard>
          <StatCard title="Total Staked">
            <span>
              {isInitialValidatorLoad ? (
                <span className="animate-pulse text-tertiary">Loading…</span>
              ) : isValidatorError ? (
                <span className="text-tertiary">N/A</span>
              ) : (
                formatSol(validatorStats.totalStake, 0)
              )}
            </span>
            {!isInitialValidatorLoad && !isValidatorError && (
              <Badge
                color="rgb(153, 69, 255)"
                value="SOL"
                icon="/icons/sol.svg"
              />
            )}
          </StatCard>
          <StatCard title="Next Leader Slot">
            {shouldShowNextLeaderLoading ? (
              <span className="animate-pulse text-tertiary">Loading…</span>
            ) : isValidatorError ? (
              <span className="text-tertiary">N/A</span>
            ) : (
              <div className="flex w-full flex-col items-start gap-y-2 min-w-0">
                <span className="whitespace-nowrap leading-none tabular-nums">
                  {nextLeaderEtaLabel}
                </span>
                <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                  {nextLeaderSlotsLabel && (
                    <span className="whitespace-nowrap leading-none text-xs text-tertiary font-mono tabular-nums">
                      {nextLeaderSlotsLabel}
                    </span>
                  )}
                  <Badge
                    className="hidden sm:inline-flex flex-shrink-0 tabular-nums !text-xs !py-0.5"
                    color="rgb(173, 185, 210)"
                    value={
                      nextScheduledSlot === null
                        ? "TBD"
                        : formatNumber(nextScheduledSlot)
                    }
                  />
                </div>
              </div>
            )}
          </StatCard>
          <StatCard title="APY">
            <span>
              {isInitialValidatorLoad ? (
                <span className="animate-pulse text-tertiary">Loading…</span>
              ) : isValidatorError ? (
                <span className="text-tertiary">N/A</span>
              ) : (
                formatPercent(validatorStats.apy)
              )}
            </span>
          </StatCard>
        </div>
      </div>
    </motion.div>
  );
}

const StatCard = ({
  title,
  children,
  className,
  useMonospace = true,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  useMonospace?: boolean;
}) => {
  return (
    <div className={classNames("group/stat relative", className)}>
      <div className="p-5 xl:p-6 flex flex-col gap-y-3">
        <div className="hidden xl:block group-last-of-type/stat:hidden absolute h-[calc(100%+16px)] -right-6 -top-[8px] w-px bg-border z-10"></div>
        <div className="relative z-20 font-medium text-tertiary">{title}</div>
        <div
          className={classNames(
            "flex items-center gap-x-2.5 text-lg sm:text-2xl xl:text-[26px] leading-[100%] font-medium text-primary",
            useMonospace && "font-mono"
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
};
