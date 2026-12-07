import { Building2, Lock, Users, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  extractErrorMessage,
  type MeetingVisibility,
  type WorkspaceMember,
} from "../lib/backend.ts";
import { Button, useModalFocus } from "./ui/Primitives.tsx";

interface ShareDialogProps {
  open: boolean;
  meetingTitle: string;
  currentVisibility: MeetingVisibility;
  currentUserId: string | null;
  members: WorkspaceMember[];
  loadingMembers: boolean;
  onSave: (visibility: MeetingVisibility, sharedWithUserIds: string[]) => Promise<void>;
  onClose: () => void;
}

const VISIBILITY_OPTIONS: ReadonlyArray<{
  value: MeetingVisibility;
  label: string;
  description: string;
  icon: typeof Lock;
}> = [
  {
    value: "private",
    label: "Privada",
    description: "Somente você tem acesso, mesmo diante de admins do workspace.",
    icon: Lock,
  },
  {
    value: "shared",
    label: "Compartilhada",
    description: "Somente leitura para os membros selecionados abaixo.",
    icon: Users,
  },
  {
    value: "workspace",
    label: "Workspace",
    description: "Somente leitura para todos os membros ativos do workspace.",
    icon: Building2,
  },
];

export function ShareDialog({
  open,
  meetingTitle,
  currentVisibility,
  currentUserId,
  members,
  loadingMembers,
  onSave,
  onClose,
}: ShareDialogProps) {
  const [visibility, setVisibility] = useState<MeetingVisibility>(currentVisibility);
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useModalFocus(panelRef, open);

  useEffect(() => {
    if (open) {
      setVisibility(currentVisibility);
      setError(null);
    }
  }, [currentVisibility, open]);

  useEffect(() => {
    if (!open || saving) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, open, saving]);

  if (!open) return null;

  const selectableMembers = members.filter((m) => m.userId !== currentUserId);

  const toggleMember = (userId: string) => {
    setSelectedUserIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(visibility, visibility === "shared" ? selectedUserIds : []);
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="share-dialog-title"
      className="animate-dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[3px]"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="animate-dialog-panel w-full max-w-[460px] rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="share-dialog-title"
              className="text-[15px] font-semibold text-[var(--text-primary)]"
            >
              Compartilhar reunião
            </h2>
            <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
              {meetingTitle.trim() || "Reunião sem título"}
            </p>
          </div>
          <button
            type="button"
            aria-label="Fechar compartilhamento"
            disabled={saving}
            onClick={onClose}
            className="rounded-[6px] p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-2">
          {VISIBILITY_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const active = visibility === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => setVisibility(opt.value)}
                className={`flex w-full cursor-pointer items-start gap-3 rounded-[10px] border p-3 text-left transition-colors ${
                  active
                    ? "border-[var(--action-primary)] bg-[var(--bg-subtle)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]"
                }`}
              >
                <Icon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-primary)]" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {opt.label}
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    {opt.description}
                  </p>
                </div>
              </button>
            );
          })}
        </div>

        {visibility === "shared" && (
          <div className="mt-4 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <div className="text-xs font-medium text-[var(--text-secondary)]">
              Membros do workspace
            </div>
            {loadingMembers ? (
              <p className="mt-2 text-xs text-[var(--text-muted)]">Carregando membros…</p>
            ) : selectableMembers.length === 0 ? (
              <p className="mt-2 text-xs text-[var(--text-muted)]">
                Nenhum outro membro no workspace ainda.
              </p>
            ) : (
              <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto">
                {selectableMembers.map((member) => {
                  const checked = selectedUserIds.includes(member.userId);
                  return (
                    <li key={member.userId}>
                      <label className="flex cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-xs hover:bg-[var(--bg-surface)]">
                        <span className="flex items-center gap-2 truncate">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMember(member.userId)}
                            className="h-3.5 w-3.5 accent-[var(--action-primary)]"
                          />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {member.name}
                          </span>
                          <span className="truncate text-[11px] text-[var(--text-muted)]">
                            {member.email}
                          </span>
                        </span>
                        <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          {member.role}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
          >
            {error}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSave()}>
            {saving ? "Salvando…" : "Salvar compartilhamento"}
          </Button>
        </div>
      </div>
    </div>
  );
}
