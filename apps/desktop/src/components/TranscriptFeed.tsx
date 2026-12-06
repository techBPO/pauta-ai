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
  highlightNonce?: number;
  searchQuery?: string;
  compact?: boolean;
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
  highlightNonce = 0,
  searchQuery = "",
  compact = false,
}: TranscriptFeedProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const highlightedSet = useMemo(() => new Set(highlightedSegmentIds), [highlightedSegmentIds]);
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const items = useMemo<TimelineItem[]>(() => {
    const filteredSegments = normalizedQuery
      ? segments.filter(
          (s) =>
            s.text.toLowerCase().includes(normalizedQuery) ||
            (s.speakerId?.toLowerCase().includes(normalizedQuery) ?? false),
        )
      : segments;
    const filteredPartials = normalizedQuery
      ? partials.filter((s) => s.text.toLowerCase().includes(normalizedQuery))
      : partials;

    const merged: TimelineItem[] = [
      ...filteredSegments.map((segment) => ({
        kind: "segment" as const,
        sortMs: segment.startMs,
        segment,
      })),
      ...filteredPartials.map((segment) => ({
        kind: "segment" as const,
        sortMs: segment.startMs,
        segment,
      })),
      ...(normalizedQuery
        ? []
        : gaps.map((gap) => ({ kind: "gap" as const, sortMs: gap.startMs, gap }))),
    ];
    merged.sort((a, b) => a.sortMs - b.sortMs);
    return merged;
  }, [gaps, normalizedQuery, partials, segments]);

  useEffect(() => {
    if (!autoScroll || !pinnedToBottomRef.current || items.length === 0) return;
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [autoScroll, items.length]);

  useEffect(() => {
    if (!scrollToSegmentId || !containerRef.current) return;
    // highlightNonce garante que clicar novamente na mesma evidência repita o scroll.
    void highlightNonce;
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
  }, [highlightNonce, scrollToSegmentId]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distance < 48;
  };

  return (
    <div className="relative flex-1 min-h-0 overflow-hidden">
      {showTopFade && items.length > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-[var(--bg-canvas)] to-transparent"
        />
      )}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className={`h-full overflow-y-auto ${compact ? "px-4 pt-3 pb-10" : "px-6 pt-5 pb-[72px]"}`}
      >
        <div className={compact ? "mx-auto max-w-full" : "mx-auto max-w-[680px]"}>
          {items.length === 0 ? (
            <p className="py-12 text-center text-sm text-[var(--text-muted)]">
              {normalizedQuery ? "Nenhum trecho encontrado para essa busca." : emptyMessage}
            </p>
          ) : (
            <div className={compact ? "space-y-2.5" : "space-y-3"}>
              {items.map((item) => {
                if (item.kind === "gap") {
                  return (
                    <div
                      key={`gap-${item.gap.id}`}
                      data-testid={`inline-gap-${item.gap.id}`}
                      className="flex items-center gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--warning-tint)]/75 px-3 py-1.5 text-[11px] text-[var(--warning)]"
                    >
                      <AlertTriangle className="h-3 w-3 shrink-0" />
                      <span className="font-mono-tabular shrink-0 font-medium">
                        {formatDurationMs(item.gap.startMs)}
                      </span>
                      <span className="truncate">— {formatGapSummary(item.gap)}</span>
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
                    className={`animate-segment-in relative grid grid-cols-[46px_1fr] gap-2.5 rounded-[10px] px-2.5 py-2 transition-[background-color,box-shadow] duration-200 ${
                      isHighlighted
                        ? "bg-[var(--warning-tint)] ring-1 ring-[var(--border-focus)]"
                        : "hover:bg-[var(--bg-subtle)]/55"
                    }`}
                  >
                    {isHighlighted && highlightNonce > 0 && (
                      <span
                        key={highlightNonce}
                        aria-hidden="true"
                        data-testid={`highlight-flash-${segment.id}`}
                        data-highlight-nonce={highlightNonce}
                        className="animate-highlight-flash pointer-events-none absolute inset-0 rounded-[10px] bg-[var(--accent-highlight)]"
                      />
                    )}
                    <span className="font-mono-tabular relative pt-0.5 text-[11px] text-[var(--text-muted)]">
                      {formatDurationMs(segment.startMs)}
                    </span>
                    <div className="relative min-w-0">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          isYou
                            ? "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]"
                            : "bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            isYou ? "bg-[var(--success)]" : "bg-[var(--text-muted)]"
                          }`}
                        />
                        {isYou ? "Você" : "Remoto"}
                        {segment.speakerId ? ` · ${segment.speakerId}` : ""}
                      </span>
                      <p
                        className={`mt-1 leading-[1.6] ${compact ? "text-[13.5px]" : "text-[14.5px]"} ${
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
