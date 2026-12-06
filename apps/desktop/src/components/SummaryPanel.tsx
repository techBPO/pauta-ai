import type { MeetingFailureStage, MeetingStatus } from "@pauta/shared";
import {
  AlertTriangle,
  Check,
  Edit3,
  ExternalLink,
  Loader2,
  RotateCcw,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  type ActionItemStatus,
  extractErrorMessage,
  type SummaryActionItem,
  type SummaryDecision,
  type SummaryTemplate,
  type SummaryVersion,
} from "../lib/backend.ts";
import { Button } from "./ui/Primitives.tsx";

const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/#settings/Account";

interface SummaryPanelProps {
  meetingStatus: MeetingStatus;
  failedStage: MeetingFailureStage | null;
  hasSegments: boolean;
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

function statusBadgeLabel(status: ActionItemStatus): string {
  switch (status) {
    case "pending_review":
      return "Pendente de revisão";
    case "confirmed":
      return "Confirmado";
    case "dismissed":
      return "Descartado";
  }
}

export function SummaryPanel({
  meetingStatus,
  failedStage,
  hasSegments,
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

  useEffect(() => {
    const first = templates[0];
    if (summary?.templateId) {
      setSelectedTemplateId(summary.templateId);
    } else if (first && !templates.some((t) => t.id === selectedTemplateId)) {
      setSelectedTemplateId(first.id);
    }
  }, [summary?.templateId, templates, selectedTemplateId]);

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

  return (
    <section
      aria-label="Resumo estruturado"
      className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--text-secondary)]" />
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">Resumo estruturado</h2>
          {codexConnected && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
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
              className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-primary)]"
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
            className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)]"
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

      {!codexConnected && (
        <p className="mt-3 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-secondary)]">
          Nenhuma transcrição sai do dispositivo sem sua escolha explícita. Conecte sua assinatura
          ChatGPT nos Ajustes para gerar resumos estruturados com o Codex (apenas texto, nunca
          áudio).
        </p>
      )}

      {customEditorOpen && (
        <div className="mt-3 space-y-2 rounded-[8px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-3 text-xs">
          <div className="font-medium text-[var(--text-primary)]">Template personalizado</div>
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

      {panelError && (
        <div
          role="alert"
          className="mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3.5 py-2 text-xs text-[var(--danger)]"
        >
          {panelError}
        </div>
      )}

      {(errorMessage || failedStage === "ai_processing") && (
        <div
          role="alert"
          className="mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3.5 py-2.5 text-xs text-[var(--danger)]"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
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
                    <strong>Não foi possível gerar o resumo.</strong> Sua transcrição foi preservada
                    localmente. {errorMessage ?? ""}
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
                  className="inline-flex h-7 items-center gap-1 rounded-[6px] bg-[var(--action-primary)] px-2.5 text-xs font-medium text-[var(--bg-surface)] hover:opacity-90"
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

      {summary && (
        <div className="mt-4 space-y-4 text-xs">
          <div>
            <h3 className="font-semibold text-[var(--text-primary)]">Síntese</h3>
            <p className="mt-1 leading-relaxed text-[var(--text-secondary)]">{summary.summary}</p>
          </div>

          {summary.topics.length > 0 && (
            <div>
              <h3 className="font-semibold text-[var(--text-primary)]">Tópicos</h3>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {summary.topics.map((topic) => (
                  <span
                    key={topic}
                    className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                  >
                    {topic}
                  </span>
                ))}
              </div>
            </div>
          )}

          {summary.decisions.length > 0 && (
            <div>
              <h3 className="font-semibold text-[var(--text-primary)]">Decisões</h3>
              <ul className="mt-1.5 space-y-2">
                {summary.decisions.map((dec) => (
                  <li
                    key={dec.id}
                    className="rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p
                        className={`text-[var(--text-primary)] ${
                          dec.status === "dismissed" ? "line-through opacity-60" : ""
                        }`}
                      >
                        {dec.text}
                      </p>
                      <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                        {statusBadgeLabel(dec.status)}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-1">
                        {dec.segmentIds.map((segId) => (
                          <button
                            key={segId}
                            type="button"
                            onClick={() => onSelectEvidence([segId])}
                            className="font-mono-tabular rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:border-[var(--action-primary)] hover:text-[var(--text-primary)]"
                          >
                            Evidência {segId}
                          </button>
                        ))}
                      </div>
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
                ))}
              </ul>
            </div>
          )}

          {summary.actionItems.length > 0 && (
            <div>
              <h3 className="font-semibold text-[var(--text-primary)]">Tarefas</h3>
              <ul className="mt-1.5 space-y-2">
                {summary.actionItems.map((item) => {
                  const isEditing = editingItemId === item.id;
                  return (
                    <li
                      key={item.id}
                      className="rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5"
                    >
                      {isEditing ? (
                        <div className="space-y-2">
                          <input
                            aria-label="Título da tarefa"
                            type="text"
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            className="h-8 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)]"
                          />
                          <div className="grid grid-cols-2 gap-2">
                            <input
                              aria-label="Responsável da tarefa"
                              type="text"
                              value={editAssignee}
                              onChange={(e) => setEditAssignee(e.target.value)}
                              placeholder="Responsável (opcional)"
                              className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)]"
                            />
                            <input
                              aria-label="Prazo da tarefa"
                              type="text"
                              value={editDueDate}
                              onChange={(e) => setEditDueDate(e.target.value)}
                              placeholder="AAAA-MM-DD (opcional)"
                              className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)]"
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
                            <div>
                              <p
                                className={`font-medium text-[var(--text-primary)] ${
                                  item.status === "dismissed" ? "line-through opacity-60" : ""
                                }`}
                              >
                                {item.title}
                              </p>
                              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                                Responsável: {item.assignee ?? "Não definido"} · Prazo:{" "}
                                {item.dueDate ?? "Não definido"}
                              </p>
                            </div>
                            <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                              {statusBadgeLabel(item.status)}
                            </span>
                          </div>
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap gap-1">
                              {item.segmentIds.map((segId) => (
                                <button
                                  key={segId}
                                  type="button"
                                  onClick={() => onSelectEvidence([segId])}
                                  className="font-mono-tabular rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:border-[var(--action-primary)] hover:text-[var(--text-primary)]"
                                >
                                  Evidência {segId}
                                </button>
                              ))}
                            </div>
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

          {summary.openQuestions.length > 0 && (
            <div>
              <h3 className="font-semibold text-[var(--text-primary)]">Perguntas em aberto</h3>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-[var(--text-secondary)]">
                {summary.openQuestions.map((q) => (
                  <li key={q}>{q}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
