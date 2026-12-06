import type { MeetingFailureStage, MeetingStatus, TranscriptSegment } from "@pauta/shared";
import {
  AlertTriangle,
  Check,
  Clock,
  Edit3,
  ExternalLink,
  HelpCircle,
  Loader2,
  RotateCcw,
  Settings,
  SlidersHorizontal,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  type ActionItemStatus,
  extractErrorMessage,
  type SummaryActionItem,
  type SummaryDecision,
  type SummaryTemplate,
  type SummaryVersion,
} from "../lib/backend.ts";
import { formatDurationMs } from "../lib/format.ts";
import { Button } from "./ui/Primitives.tsx";

const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/#settings/Account";

interface SummaryPanelProps {
  meetingStatus: MeetingStatus;
  failedStage: MeetingFailureStage | null;
  segments: TranscriptSegment[];
  codexConnected: boolean;
  templates: SummaryTemplate[];
  summary: SummaryVersion | null;
  generating: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  onOpenSettings: () => void;
  onGenerate: (templateId: string) => Promise<void>;
  onSaveCustomTemplate: (
    id: string | null,
    name: string,
    instructions: string,
  ) => Promise<SummaryTemplate>;
  onUpdateActionItem: (
    id: string,
    title: string,
    assignee: string | null,
    dueDate: string | null,
    status: ActionItemStatus,
  ) => Promise<void>;
  onUpdateDecisionStatus: (id: string, status: ActionItemStatus) => Promise<void>;
  onSelectEvidence: (segmentIds: string[]) => void;
}

function statusBadgeMeta(status: ActionItemStatus): {
  label: string;
  pillClass: string;
  barClass: string;
} {
  switch (status) {
    case "pending_review":
      return {
        label: "Pendente de revisão",
        pillClass: "bg-[var(--bg-subtle)] text-[var(--text-secondary)]",
        barClass: "bg-[var(--border-strong)]",
      };
    case "confirmed":
      return {
        label: "Confirmado",
        pillClass: "bg-[var(--success-tint)] text-[var(--success)]",
        barClass: "bg-[var(--success)]",
      };
    case "dismissed":
      return {
        label: "Descartado",
        pillClass: "bg-[var(--bg-subtle)] text-[var(--text-muted)] line-through",
        barClass: "bg-[var(--border-subtle)]",
      };
  }
}

export function SummaryPanel({
  meetingStatus,
  failedStage,
  segments,
  codexConnected,
  templates,
  summary,
  generating,
  errorCode,
  errorMessage,
  onOpenSettings,
  onGenerate,
  onSaveCustomTemplate,
  onUpdateActionItem,
  onUpdateDecisionStatus,
  onSelectEvidence,
}: SummaryPanelProps) {
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    summary?.templateId ?? templates[0]?.id ?? "tpl-technical",
  );
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [customName, setCustomName] = useState("Personalizada");
  const [customInstructions, setCustomInstructions] = useState("");
  const [savingTemplate, setSavingTemplate] = useState(false);

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editAssignee, setEditAssignee] = useState("");
  const [editDueDate, setEditDueDate] = useState("");
  const [itemBusyId, setItemBusyId] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);

  const segmentsById = useMemo(() => {
    const map = new Map<string, TranscriptSegment>();
    for (const seg of segments) {
      map.set(seg.id, seg);
    }
    return map;
  }, [segments]);

  useEffect(() => {
    const first = templates[0];
    if (summary?.templateId) {
      setSelectedTemplateId(summary.templateId);
    } else if (first && !templates.some((t) => t.id === selectedTemplateId)) {
      setSelectedTemplateId(first.id);
    }
  }, [summary?.templateId, templates, selectedTemplateId]);

  const hasSegments = segments.length > 0;
  const isProcessing = generating || meetingStatus === "processing";
  const isRateLimited = errorCode === "subscription_sharing_usage_limit_exceeded";
  const isNotEligible = errorCode === "subscription_sharing_user_not_eligible";

  const handleSaveTemplate = async () => {
    const trimmedName = customName.trim();
    const trimmedInstructions = customInstructions.trim();
    if (!trimmedName || !trimmedInstructions) return;
    setSavingTemplate(true);
    setPanelError(null);
    try {
      const existingCustom = templates.find((t) => t.kind === "custom");
      const saved = await onSaveCustomTemplate(
        existingCustom?.id ?? null,
        trimmedName,
        trimmedInstructions,
      );
      setSelectedTemplateId(saved.id);
      setCustomEditorOpen(false);
    } catch (err) {
      setPanelError(extractErrorMessage(err));
    } finally {
      setSavingTemplate(false);
    }
  };

  const beginEditActionItem = (item: SummaryActionItem) => {
    setEditingItemId(item.id);
    setEditTitle(item.title);
    setEditAssignee(item.assignee ?? "");
    setEditDueDate(item.dueDate ?? "");
  };

  const commitEditActionItem = async (item: SummaryActionItem) => {
    const title = editTitle.trim();
    if (!title) return;
    setItemBusyId(item.id);
    setPanelError(null);
    try {
      await onUpdateActionItem(
        item.id,
        title,
        editAssignee.trim() || null,
        editDueDate.trim() || null,
        item.status,
      );
      setEditingItemId(null);
    } catch (err) {
      setPanelError(extractErrorMessage(err));
    } finally {
      setItemBusyId(null);
    }
  };

  const handleActionStatus = async (item: SummaryActionItem, nextStatus: ActionItemStatus) => {
    setItemBusyId(item.id);
    setPanelError(null);
    try {
      await onUpdateActionItem(item.id, item.title, item.assignee, item.dueDate, nextStatus);
    } catch (err) {
      setPanelError(extractErrorMessage(err));
    } finally {
      setItemBusyId(null);
    }
  };

  const handleDecisionStatus = async (decision: SummaryDecision, nextStatus: ActionItemStatus) => {
    setItemBusyId(decision.id);
    setPanelError(null);
    try {
      await onUpdateDecisionStatus(decision.id, nextStatus);
    } catch (err) {
      setPanelError(extractErrorMessage(err));
    } finally {
      setItemBusyId(null);
    }
  };

  const renderEvidenceChips = (segmentIds: string[]) => (
    <div className="flex flex-wrap items-center gap-1.5">
      {segmentIds.map((segId) => {
        const seg = segmentsById.get(segId);
        const timeLabel = seg ? formatDurationMs(seg.startMs) : segId.slice(0, 8);
        const preview = seg
          ? `${seg.source === "microphone" ? "Você" : "Remoto"} (${timeLabel}): “${seg.text}”`
          : `Segmento ${segId}`;
        return (
          <button
            key={segId}
            type="button"
            title={preview}
            aria-label={`Evidência ${timeLabel} (${segId})`}
            onClick={() => onSelectEvidence([segId])}
            className="font-mono-tabular inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-[background-color,border-color,color,transform] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] active:scale-[0.97]"
          >
            <Clock className="h-2.5 w-2.5 opacity-70" />
            {timeLabel}
          </button>
        );
      })}
    </div>
  );

  return (
    <section
      aria-label="Resumo estruturado"
      className="animate-surface-in rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-xs)]"
    >
      {/* Barra superior compacta do documento de resumo */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-[7px] bg-[var(--bg-subtle)] text-[var(--text-primary)]">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            Resumo estruturado
          </h2>
          {codexConnected && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--success-tint)] px-2 py-0.5 text-[11px] font-medium text-[var(--success)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
              Using ChatGPT plan
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {codexConnected && (
            <a
              href={CHATGPT_MANAGE_USAGE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-1 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              Manage usage
              <ExternalLink className="h-3 w-3" />
            </a>
          )}

          <select
            aria-label="Template de resumo"
            value={selectedTemplateId}
            onChange={(e) => setSelectedTemplateId(e.target.value)}
            disabled={isProcessing}
            className="h-8 cursor-pointer rounded-[8px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
          >
            {templates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.name}
              </option>
            ))}
          </select>

          <Button
            variant="ghost"
            size="sm"
            disabled={isProcessing}
            onClick={() => {
              const existingCustom = templates.find((t) => t.kind === "custom");
              if (existingCustom) {
                setCustomName(existingCustom.name);
                setCustomInstructions(existingCustom.instructions);
              }
              setCustomEditorOpen((prev) => !prev);
            }}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Personalizar
          </Button>

          {codexConnected ? (
            <Button
              variant="primary"
              size="sm"
              disabled={isProcessing || !hasSegments}
              onClick={() => void onGenerate(selectedTemplateId)}
            >
              {isProcessing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Gerando resumo…
                </>
              ) : summary || failedStage === "ai_processing" ? (
                <>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reprocessar
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" />
                  Gerar resumo
                </>
              )}
            </Button>
          ) : (
            <Button variant="secondary" size="sm" onClick={onOpenSettings}>
              <Settings className="h-3.5 w-3.5" />
              Conectar ChatGPT nos Ajustes
            </Button>
          )}
        </div>
      </div>

      <div className="p-5">
        {!codexConnected && (
          <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3 text-xs leading-relaxed text-[var(--text-secondary)]">
            Nenhuma transcrição sai do dispositivo sem sua escolha explícita. Conecte sua assinatura
            ChatGPT nos Ajustes para gerar resumos estruturados com o Codex (apenas texto, nunca
            áudio).
          </div>
        )}

        {/* Editor de template personalizado com transição suave */}
        <div className="collapsible-grid" data-open={customEditorOpen ? "true" : "false"}>
          <div>
            {customEditorOpen && (
              <div className="mb-4 space-y-2.5 rounded-[10px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-3.5 text-xs">
                <div className="font-semibold text-[var(--text-primary)]">
                  Template personalizado
                </div>
                <input
                  aria-label="Nome do template personalizado"
                  type="text"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="Ex.: Sprint semanal"
                  className="h-8 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                />
                <textarea
                  aria-label="Instruções do template personalizado"
                  rows={3}
                  value={customInstructions}
                  onChange={(e) => setCustomInstructions(e.target.value)}
                  placeholder="Ex.: Destaque bloqueios, decisões de arquitetura e próximos passos."
                  className="w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--text-primary)]"
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setCustomEditorOpen(false)}>
                    Cancelar
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={savingTemplate || !customName.trim() || !customInstructions.trim()}
                    onClick={() => void handleSaveTemplate()}
                  >
                    {savingTemplate ? "Salvando…" : "Salvar template"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>

        {panelError && (
          <div
            role="alert"
            className="animate-surface-in mb-4 rounded-[10px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3.5 py-2.5 text-xs text-[var(--danger)]"
          >
            {panelError}
          </div>
        )}

        {(errorMessage || failedStage === "ai_processing") && (
          <div
            role="alert"
            className="animate-surface-in mb-4 rounded-[10px] border border-[var(--danger)] bg-[var(--danger-tint)] px-4 py-3 text-xs text-[var(--danger)]"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="leading-relaxed">
                  {isRateLimited ? (
                    <>
                      <strong>Limite de uso do ChatGPT atingido (429).</strong> Sua transcrição e
                      notas manuais foram 100% preservadas localmente — você pode reprocessar mais
                      tarde.
                    </>
                  ) : isNotEligible ? (
                    <>
                      <strong>Conta ChatGPT não elegível (403).</strong> Sua transcrição e notas
                      manuais foram 100% preservadas localmente.
                    </>
                  ) : (
                    <>
                      <strong>Não foi possível gerar o resumo.</strong> Sua transcrição foi
                      preservada localmente. {errorMessage ?? ""}
                    </>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {isRateLimited && (
                  <a
                    href={CHATGPT_MANAGE_USAGE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--action-primary)] px-3 text-xs font-medium text-[var(--action-primary-fg)] transition-opacity hover:opacity-90"
                  >
                    Manage usage
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
                {codexConnected && !isProcessing && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void onGenerate(selectedTemplateId)}
                  >
                    Tentar novamente
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Esqueleto animado enquanto o Codex sintetiza a reunião */}
        {isProcessing && !summary && (
          <div className="space-y-4 py-2" aria-live="polite">
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Sintetizando transcrição e anotações manuais com Codex…
            </div>
            <div className="space-y-2">
              <div className="shimmer-bar h-3.5 w-11/12 rounded-full" />
              <div className="shimmer-bar h-3.5 w-4/5 rounded-full" />
              <div className="shimmer-bar h-3.5 w-3/5 rounded-full" />
            </div>
            <div className="flex gap-2 pt-1">
              <div className="shimmer-bar h-5 w-24 rounded-full" />
              <div className="shimmer-bar h-5 w-28 rounded-full" />
              <div className="shimmer-bar h-5 w-20 rounded-full" />
            </div>
          </div>
        )}

        {/* Estado pronto para gerar (conectado, mas sem resumo ainda) */}
        {!isProcessing && !summary && codexConnected && (
          <div className="py-3 text-xs text-[var(--text-muted)]">
            {hasSegments
              ? "Escolha o template acima e clique em Gerar resumo para extrair síntese, decisões e tarefas ligadas aos trechos exatos da transcrição."
              : "Nenhuma fala transcrita nesta reunião para resumir."}
          </div>
        )}

        {/* Documento editorial do resumo */}
        {summary && (
          <div className="animate-surface-in divide-y divide-[var(--border-subtle)]">
            {/* Síntese + Tópicos */}
            <div className="pb-5">
              <h3 className="text-[11px] font-semibold tracking-[0.06em] text-[var(--text-muted)] uppercase">
                Síntese
              </h3>
              <p className="mt-2 text-[14px] leading-[1.7] text-[var(--text-primary)]">
                {summary.summary}
              </p>

              {summary.topics.length > 0 && (
                <div className="mt-3.5 flex flex-wrap items-center gap-1.5">
                  <span className="sr-only">Tópicos</span>
                  {summary.topics.map((topic) => (
                    <span
                      key={topic}
                      className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]"
                    >
                      {topic}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Decisões */}
            {summary.decisions.length > 0 && (
              <div className="py-5">
                <div className="flex items-center justify-between">
                  <h3 className="text-[11px] font-semibold tracking-[0.06em] text-[var(--text-muted)] uppercase">
                    Decisões
                  </h3>
                  <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
                    {summary.decisions.length}
                  </span>
                </div>
                <ul className="mt-3 space-y-2.5">
                  {summary.decisions.map((dec) => {
                    const meta = statusBadgeMeta(dec.status);
                    return (
                      <li
                        key={dec.id}
                        className="group relative overflow-hidden rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5 pl-4 transition-[border-color,background-color] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-canvas)]"
                      >
                        <span
                          aria-hidden="true"
                          className={`absolute inset-y-0 left-0 w-[3px] transition-colors ${meta.barClass}`}
                        />
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <p
                            className={`flex-1 text-[13.5px] leading-relaxed text-[var(--text-primary)] ${
                              dec.status === "dismissed" ? "line-through opacity-55" : ""
                            }`}
                          >
                            {dec.text}
                          </p>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${meta.pillClass}`}
                          >
                            {meta.label}
                          </span>
                        </div>
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                          {renderEvidenceChips(dec.segmentIds)}
                          <div className="flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={itemBusyId === dec.id || dec.status === "confirmed"}
                              onClick={() => void handleDecisionStatus(dec, "confirmed")}
                            >
                              <Check className="h-3 w-3" />
                              Confirmar
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={itemBusyId === dec.id || dec.status === "dismissed"}
                              onClick={() => void handleDecisionStatus(dec, "dismissed")}
                            >
                              <X className="h-3 w-3" />
                              Descartar
                            </Button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {/* Tarefas */}
            {summary.actionItems.length > 0 && (
              <div className="py-5">
                <div className="flex items-center justify-between">
                  <h3 className="text-[11px] font-semibold tracking-[0.06em] text-[var(--text-muted)] uppercase">
                    Tarefas
                  </h3>
                  <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
                    {summary.actionItems.length}
                  </span>
                </div>
                <ul className="mt-3 space-y-2.5">
                  {summary.actionItems.map((item) => {
                    const isEditing = editingItemId === item.id;
                    const meta = statusBadgeMeta(item.status);
                    return (
                      <li
                        key={item.id}
                        className="group relative overflow-hidden rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5 pl-4 transition-[border-color,background-color] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-canvas)]"
                      >
                        <span
                          aria-hidden="true"
                          className={`absolute inset-y-0 left-0 w-[3px] transition-colors ${meta.barClass}`}
                        />
                        {isEditing ? (
                          <div className="space-y-2.5">
                            <input
                              aria-label="Título da tarefa"
                              type="text"
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              className="h-8 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                            />
                            <div className="grid grid-cols-2 gap-2">
                              <input
                                aria-label="Responsável da tarefa"
                                type="text"
                                value={editAssignee}
                                onChange={(e) => setEditAssignee(e.target.value)}
                                placeholder="Responsável (opcional)"
                                className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                              />
                              <input
                                aria-label="Prazo da tarefa"
                                type="text"
                                value={editDueDate}
                                onChange={(e) => setEditDueDate(e.target.value)}
                                placeholder="AAAA-MM-DD (opcional)"
                                className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                              />
                            </div>
                            <div className="flex justify-end gap-1.5">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setEditingItemId(null)}
                              >
                                Cancelar
                              </Button>
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={itemBusyId === item.id || !editTitle.trim()}
                                onClick={() => void commitEditActionItem(item)}
                              >
                                Salvar tarefa
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <p
                                  className={`text-[13.5px] font-medium leading-snug text-[var(--text-primary)] ${
                                    item.status === "dismissed" ? "line-through opacity-55" : ""
                                  }`}
                                >
                                  {item.title}
                                </p>
                                <p className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                                  <User className="h-3 w-3 shrink-0 opacity-75" />
                                  {`Responsável: ${item.assignee ?? "Não definido"} · Prazo: ${item.dueDate ?? "Não definido"}`}
                                </p>
                              </div>
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${meta.pillClass}`}
                              >
                                {meta.label}
                              </span>
                            </div>
                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                              {renderEvidenceChips(item.segmentIds)}
                              <div className="flex items-center gap-1">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={itemBusyId === item.id}
                                  onClick={() => beginEditActionItem(item)}
                                >
                                  <Edit3 className="h-3 w-3" />
                                  Editar
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={itemBusyId === item.id || item.status === "confirmed"}
                                  onClick={() => void handleActionStatus(item, "confirmed")}
                                >
                                  <Check className="h-3 w-3" />
                                  Confirmar
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={itemBusyId === item.id || item.status === "dismissed"}
                                  onClick={() => void handleActionStatus(item, "dismissed")}
                                >
                                  <X className="h-3 w-3" />
                                  Descartar
                                </Button>
                              </div>
                            </div>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {/* Perguntas em aberto */}
            {summary.openQuestions.length > 0 && (
              <div className="pt-5">
                <h3 className="text-[11px] font-semibold tracking-[0.06em] text-[var(--text-muted)] uppercase">
                  Perguntas em aberto
                </h3>
                <ul className="mt-2.5 space-y-1.5">
                  {summary.openQuestions.map((q) => (
                    <li
                      key={q}
                      className="flex items-start gap-2 text-[13px] leading-relaxed text-[var(--text-secondary)]"
                    >
                      <HelpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span>{q}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
