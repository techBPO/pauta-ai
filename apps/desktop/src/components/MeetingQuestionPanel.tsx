import { Clock, MessageSquareText, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { extractErrorMessage, type MeetingAnswer, type MeetingCitation } from "../lib/backend.ts";
import { formatDurationMs } from "../lib/format.ts";
import { Button } from "./ui/Primitives.tsx";

/** Mesmo teto de `SEARCH_QUERY_MAX_CHARS` no contrato da API. */
const QUESTION_MAX_CHARS = 500;

interface MeetingQuestionPanelProps {
  meetingId: string;
  /** Conta + workspace + geração. Qualquer mudança descarta respostas em voo e exibidas. */
  scopeKey: string;
  codexConnected: boolean;
  /** Segmentos do detalhe autorizado aberto; citações fora dele não navegam. */
  segmentIds: string[];
  onAsk: (meetingId: string, question: string) => Promise<MeetingAnswer>;
  onRevalidateCitation?: (meetingId: string, segmentId: string) => Promise<void>;
  onSelectCitation: (segmentIds: string[]) => void;
  onOpenSettings: () => void;
}

/**
 * Pergunta sobre a reunião aberta (Spec 006 — Fatia 1). Nada é enviado sem o clique em
 * **Perguntar**; pergunta e resposta vivem só em memória.
 */
export function MeetingQuestionPanel({
  meetingId,
  scopeKey,
  codexConnected,
  segmentIds,
  onAsk,
  onRevalidateCitation,
  onSelectCitation,
  onOpenSettings,
}: MeetingQuestionPanelProps) {
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<MeetingAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [citationNotice, setCitationNotice] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const scopeRef = useRef(`${scopeKey}::${meetingId}::${codexConnected}`);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Troca de escopo ou de reunião: invalida o pedido em voo e limpa o que estava na tela.
  useEffect(() => {
    scopeRef.current = `${scopeKey}::${meetingId}::${codexConnected}`;
    requestSeqRef.current += 1;
    setPending(false);
    setQuestion("");
    setAnswer(null);
    setError(null);
    setCitationNotice(null);
  }, [scopeKey, meetingId, codexConnected]);

  const trimmed = question.trim();
  const canSubmit = codexConnected && !pending && trimmed.length > 0;

  const handleAsk = async () => {
    if (!canSubmit) return;
    const seq = ++requestSeqRef.current;
    const startScope = scopeRef.current;
    const isCurrent = () =>
      mountedRef.current && seq === requestSeqRef.current && startScope === scopeRef.current;
    setPending(true);
    setAnswer(null);
    setError(null);
    setCitationNotice(null);
    try {
      const result = await onAsk(meetingId, trimmed);
      if (isCurrent()) setAnswer(result);
    } catch (err) {
      if (isCurrent()) setError(extractErrorMessage(err));
    } finally {
      if (isCurrent()) setPending(false);
    }
  };

  const handleCitation = async (citation: MeetingCitation) => {
    if (
      !onRevalidateCitation ||
      citation.meetingId !== meetingId ||
      !segmentIds.includes(citation.segmentId)
    ) {
      setCitationNotice("Trecho indisponível nesta cópia da reunião. Sincronize e tente de novo.");
      return;
    }
    const seq = requestSeqRef.current;
    const startScope = scopeRef.current;
    const isCurrent = () =>
      mountedRef.current && seq === requestSeqRef.current && startScope === scopeRef.current;
    setCitationNotice(null);
    try {
      await onRevalidateCitation(citation.meetingId, citation.segmentId);
    } catch {
      if (isCurrent()) {
        setAnswer(null);
        setCitationNotice(
          "Não foi possível confirmar o acesso ao trecho. Sincronize e tente de novo.",
        );
      }
      return;
    }
    if (!isCurrent()) return;
    onSelectCitation([citation.segmentId]);
  };

  return (
    <section className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-xs)]">
      <div className="flex items-center gap-2">
        <MessageSquareText className="h-3.5 w-3.5 text-[var(--text-muted)]" />
        <label
          htmlFor="meeting-question"
          className="text-[13px] font-semibold text-[var(--text-primary)]"
        >
          Pergunta sobre a reunião
        </label>
      </div>
      <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
        Ao selecionar Perguntar, a pergunta e os trechos autorizados recuperados desta reunião são
        enviados ao ChatGPT pelo seu plano individual. A pergunta e a resposta não são salvas.
      </p>

      <textarea
        id="meeting-question"
        rows={2}
        maxLength={QUESTION_MAX_CHARS}
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void handleAsk();
          }
        }}
        placeholder="Ex.: Qual prazo foi combinado para o contrato?"
        className="mt-3 w-full resize-y rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--bg-surface)] focus:outline-none"
      />

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        {codexConnected ? (
          <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
            {question.length}/{QUESTION_MAX_CHARS}
          </span>
        ) : (
          <span className="text-[11.5px] text-[var(--text-secondary)]">
            Conecte sua conta ChatGPT nos Ajustes para perguntar.{" "}
            <button
              type="button"
              onClick={onOpenSettings}
              className="cursor-pointer font-medium text-[var(--text-primary)] underline underline-offset-2"
            >
              Abrir Ajustes
            </button>
          </span>
        )}
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={() => void handleAsk()}>
          <Send className="h-3.5 w-3.5" />
          {pending ? "Perguntando…" : "Perguntar"}
        </Button>
      </div>

      {error && (
        <div
          role="alert"
          className="animate-surface-in mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
        >
          {error}
        </div>
      )}

      {answer && (
        <div className="animate-surface-in mt-4 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3">
          {answer.status === "answered" && answer.answer ? (
            <>
              <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-[var(--text-primary)]">
                {answer.answer}
              </p>
              {answer.citations.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    Fontes
                  </span>
                  {answer.citations.map((c) => {
                    const time = formatDurationMs(c.startMs);
                    return (
                      <button
                        key={`${c.meetingId}:${c.segmentId}`}
                        type="button"
                        aria-label={`Fonte ${c.label} ${time} — ${c.meetingTitle}`}
                        title={c.meetingTitle}
                        onClick={() => void handleCitation(c)}
                        className="font-mono-tabular inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-[background-color,border-color,color,transform] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                      >
                        <Clock className="h-2.5 w-2.5 opacity-70" />
                        {time}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <p className="text-[13px] text-[var(--text-secondary)]">
              Não há evidência suficiente nos trechos desta reunião para responder.
            </p>
          )}
        </div>
      )}

      {citationNotice && (
        <p role="status" className="mt-2 text-[11.5px] text-[var(--warning)]">
          {citationNotice}
        </p>
      )}
    </section>
  );
}
