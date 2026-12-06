import type { CaptureGap, TranscriptSegment } from "@pauta/shared";
import { AlertTriangle } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { formatDurationMs, formatGapSummary } from "../lib/format.ts";

type TimelineItem =
  | { kind: "segment"; sortMs: number; segment: TranscriptSegment }
  | { kind: "gap"; sortMs: number; gap: CaptureGap };

interface TranscriptFeedProps {
  segments: TranscriptSegment[];
  partials?: TranscriptSegment[];
  gaps: CaptureGap[];
  emptyMessage: string;
  showTopFade?: boolean;
  autoScroll?: boolean;
  highlightedSegmentIds?: readonly string[];
  scrollToSegmentId?: string | null;
}

export function TranscriptFeed({
  segments,
  partials = [],
  gaps,
  emptyMessage,
  showTopFade = false,
  autoScroll = false,
  highlightedSegmentIds = [],
  scrollToSegmentId = null,
}: TranscriptFeedProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const highlightedSet = useMemo(() => new Set(highlightedSegmentIds), [highlightedSegmentIds]);

  const items = useMemo<TimelineItem[]>(() => {
    const merged: TimelineItem[] = [
      ...segments.map((segment) => ({
        kind: "segment" as const,
        sortMs: segment.startMs,
        segment,
      })),
      ...partials.map((segment) => ({
        kind: "segment" as const,
        sortMs: segment.startMs,
        segment,
      })),
      ...gaps.map((gap) => ({ kind: "gap" as const, sortMs: gap.startMs, gap })),
    ];
    merged.sort((a, b) => a.sortMs - b.sortMs);
    return merged;
  }, [gaps, partials, segments]);

  useEffect(() => {
    if (!autoScroll || !pinnedToBottomRef.current || items.length === 0) return;
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [autoScroll, items.length]);

  useEffect(() => {
    if (!scrollToSegmentId || !containerRef.current) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(scrollToSegmentId)
        : scrollToSegmentId.replace(/["\\]/g, "\\$&");
    const target = containerRef.current.querySelector<HTMLElement>(
      `[data-segment-id="${escaped}"]`,
    );
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [scrollToSegmentId]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distance < 48;
  };

  return (
    <div className="relative flex-1 overflow-hidden">
      {showTopFade && items.length > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-[var(--bg-canvas)] to-transparent"
        />
      )}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto px-6 pt-5 pb-[72px]"
      >
        <div className="mx-auto max-w-[680px]">
          {items.length === 0 ? (
            <p className="py-12 text-center text-sm text-[var(--text-muted)]">{emptyMessage}</p>
          ) : (
            <div className="space-y-3.5">
              {items.map((item) => {
                if (item.kind === "gap") {
                  return (
                    <div
                      key={`gap-${item.gap.id}`}
                      data-testid={`inline-gap-${item.gap.id}`}
                      className="flex items-center gap-2.5 rounded-[8px] border border-[var(--border-strong)] bg-[var(--warning-tint)] px-3 py-2 text-xs text-[var(--warning)]"
                    >
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span className="font-mono-tabular shrink-0 font-medium">
                        {formatDurationMs(item.gap.startMs)}
                      </span>
                      <span>— {formatGapSummary(item.gap)}</span>
                    </div>
                  );
                }

                const { segment } = item;
                const isYou = segment.source === "microphone";
                const isHighlighted = highlightedSet.has(segment.id);
                return (
                  <div
                    key={segment.id}
                    data-segment-id={segment.id}
                    data-highlighted={isHighlighted ? "true" : "false"}
                    className={`grid grid-cols-[52px_1fr] gap-3 rounded-[8px] px-2 py-1.5 transition-colors ${
                      isHighlighted
                        ? "bg-[var(--warning-tint)] ring-1 ring-[var(--action-primary)]"
                        : ""
                    }`}
                  >
                    <span className="font-mono-tabular pt-0.5 text-xs text-[var(--text-muted)]">
                      {formatDurationMs(segment.startMs)}
                    </span>
                    <div>
                      <span
                        className={`inline-block rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium ${
                          isYou
                            ? "border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                            : "bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {isYou ? "Você" : "Remoto"}
                        {segment.speakerId ? ` · ${segment.speakerId}` : ""}
                      </span>
                      <p
                        className={`mt-1 text-[15px] leading-[1.65] ${
                          segment.final
                            ? "text-[var(--text-primary)]"
                            : "italic text-[var(--text-muted)]"
                        }`}
                      >
                        {segment.text}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
