import {
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
} from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/**
 * Gerencia foco inicial, contenção de Tab/Shift+Tab dentro do modal e
 * restauração do foco ao elemento anterior quando o diálogo fecha.
 */
export function useModalFocus(containerRef: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const getFocusable = () =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true",
      );

    if (!container.contains(document.activeElement)) {
      const initialFocusable = getFocusable();
      (initialFocusable[0] ?? container).focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const focusable = getFocusable();
      if (focusable.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        event.preventDefault();
        container.focus();
        return;
      }
      const activeEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (event.shiftKey) {
        if (!activeEl || !container.contains(activeEl) || activeEl === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!activeEl || !container.contains(activeEl) || activeEl === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [active, containerRef]);
}

export function PautaLogo({
  recording = false,
  size = 20,
}: {
  recording?: boolean;
  size?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect x="3" y="5.5" width="12" height="2.2" rx="1.1" fill="currentColor" />
      <circle
        cx="19"
        cy="6.6"
        r="2.2"
        fill={recording ? "var(--danger)" : "currentColor"}
        className={recording ? "animate-rec-pulse" : undefined}
      />
      <rect x="3" y="10.9" width="18" height="2.2" rx="1.1" fill="currentColor" />
      <rect x="3" y="16.3" width="14" height="2.2" rx="1.1" fill="currentColor" />
    </svg>
  );
}

/** Indicador de áudio vivo em 4 barras (inspirado em notepads modernos de reunião). */
export function AudioWave({
  levelPercent,
  active = true,
  tone = "primary",
}: {
  levelPercent: number;
  active?: boolean;
  tone?: "primary" | "muted";
}) {
  const clamped = Math.max(0, Math.min(100, levelPercent));
  const weights = [0.55, 1.0, 0.78, 0.45];
  const colorClass = tone === "primary" ? "bg-[var(--success)]" : "bg-[var(--text-muted)]";

  return (
    <span className="inline-flex h-3.5 items-end gap-[2px]" aria-hidden="true">
      {weights.map((weight, idx) => {
        const pct = active ? Math.max(22, Math.round(clamped * weight)) : 20;
        return (
          <span
            key={weight}
            style={{
              height: `${pct}%`,
              transitionDelay: `${idx * 25}ms`,
            }}
            className={`w-[2.5px] rounded-full transition-[height] duration-150 ease-out ${colorClass}`}
          />
        );
      })}
    </span>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--action-primary)] text-[var(--action-primary-fg)] hover:bg-[var(--action-primary-hover)] shadow-[var(--shadow-xs)] hover:shadow-[var(--shadow-sm)] border border-transparent",
  secondary:
    "bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] shadow-[var(--shadow-xs)] border border-[var(--border-strong)]",
  ghost:
    "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] border border-transparent",
  danger:
    "bg-[var(--danger-tint)] text-[var(--danger)] hover:opacity-90 border border-[var(--danger)]",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-8 px-2.5 text-xs gap-1.5",
  md: "h-9 px-3.5 text-sm gap-2",
};

export function Button({
  variant = "secondary",
  size = "md",
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex cursor-pointer items-center justify-center rounded-[8px] font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-out active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus)] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...props}
    />
  );
}

export function ProgressBar({ value }: { value: number }) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div
      role="progressbar"
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={100}
      className="h-2 w-full overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
    >
      <div
        className="h-full rounded-full bg-[var(--action-primary)] transition-[width] duration-300 ease-out"
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  onConfirm,
  onCancel,
  busy = false,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  useModalFocus(panelRef, open);

  useEffect(() => {
    if (!open || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel, open]);

  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      className="animate-dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[3px]"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="animate-dialog-panel w-full max-w-md rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        <h2
          id={titleId}
          className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]"
        >
          {title}
        </h2>
        <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
          {description}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Cancelar
          </Button>
          <Button variant="danger" onClick={onConfirm} disabled={busy}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ToastBar({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="animate-toast-in pointer-events-none fixed right-6 bottom-5 z-40 flex items-center gap-2 rounded-[10px] border border-[var(--border-strong)] bg-[var(--action-primary)] px-3.5 py-2 text-xs font-medium text-[var(--action-primary-fg)] shadow-[var(--shadow-md)]"
    >
      {children}
    </div>
  );
}
