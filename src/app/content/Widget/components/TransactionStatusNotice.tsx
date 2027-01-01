"use client";

import classNames from "classnames";
import { anticipate, motion } from "motion/react";
import type { TransactionStatus } from "../types";

interface TransactionStatusNoticeProps {
  status: TransactionStatus;
}

const BANNER_ANIMATION = {
  initial: { opacity: 0, y: -10 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: 0.2, ease: anticipate },
};

export function TransactionStatusNotice({
  status,
}: TransactionStatusNoticeProps) {
  const renderBanner = (kind: "success" | "error") => (
    <motion.div
      {...BANNER_ANIMATION}
      role={kind === "error" ? "alert" : undefined}
      className={classNames(
        "w-full p-3 text-sm font-mono text-center border",
        kind === "success"
          ? "bg-green-500/20 text-green-400 border-green-500/30"
          : "bg-red-500/20 text-red-400 border-red-500/30"
      )}
    >
      <span className="inline-flex flex-col gap-y-1">
        <span>{status.message}</span>
        {status.link?.href ? (
          <a
            href={status.link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4"
          >
            {status.link.label ?? "View transaction"}
          </a>
        ) : null}
      </span>
    </motion.div>
  );

  return (
    <>
      <div
        role="status"
        className={status.type === "success" ? "w-full" : "sr-only"}
      >
        {status.type === "success" ? renderBanner("success") : null}
      </div>
      {status.type === "error" ? renderBanner("error") : null}
    </>
  );
}
