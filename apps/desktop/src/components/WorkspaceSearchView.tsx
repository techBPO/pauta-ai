import { Clock, MessageSquareText, Search, Send } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  extractErrorCode,
  extractErrorMessage,
  type MeetingAnswer,
  type MeetingCitation,
  type SearchHit,
} from "../lib/backend.ts";
import { formatDurationMs } from "../lib/format.ts";
import { Button } from "./ui/Primitives.tsx";

/** Mesmos tetos de `SEARCH_QUERY_MAX_CHARS` e `SEARCH_MEETING_SELECTION_MAX` do contrato. */
const QUERY_MAX_CHARS = 500;
const SELECTION_MAX = 5;

const SOURCE_UNAVAILABLE =
  "Não foi possível confirmar o acesso ao trecho. Sincronize e tente de novo.";
const SOURCE_RETRY = "Não foi possível carregar a fonte agora. Tente abrir o trecho novamente.";

interface SelectedMeeting {
  id: string;
  title: string;
}

interface WorkspaceSearchViewProps {
  /** Conta + workspace + geração. Qualquer mudança descarta tudo o que estava em voo ou na tela. */
  scopeKey: string;
  workspaceName?: string | null;
  codexConnected: boolean;
  onSearch: (query: string) => Promise<SearchHit[]>;
  onAsk: (meetingIds: string[], question: string) => Promise<MeetingAnswer>;
  /** Confirma o acesso e abre o detalhe. Retorna false ao cancelar uma navegação. */
  onOpenSource: (meetingId: string, segmentId: string) => Promise<boolean>;
  onOpenSettings: () => void;
}

function titleOf(title: string): string {
  return title.trim() || "Reunião sem título";
}

/** Agrupa os trechos por reunião na ordem do ranking. */
function groupByMeeting(
  hits: SearchHit[],
): Array<{ id: string; title: string; hits: SearchHit[] }> {
  const groups: Array<{ id: string; title: string; hits: SearchHit[] }> = [];
  for (const hit of hits) {
    const group = groups.find((g) => g.id === hit.meetingId);
    if (group) group.hits.push(hit);
    else groups.push({ id: hit.meetingId, title: titleOf(hit.meetingTitle), hits: [hit] });
  }
  return groups;
}

/**
 * Busca global no workspace ativo e pergunta sobre reuniões selecionadas (Spec 006 — Fatia 2).
 * A busca usa só a conta Pauta. Nada vai ao ChatGPT sem o clique em **Perguntar**. Termos,
 * resultados, pergunta e resposta vivem só em memória.
 */
export function WorkspaceSearchView({
  scopeKey,
  workspaceName = null,
  codexConnected,
  onSearch,
  onAsk,
  onOpenSource,
  onOpenSettings,
}: WorkspaceSearchViewProps) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectedMeeting[]>([]);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<MeetingAnswer | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const scopeRef = useRef(scopeKey);
  const searchSeqRef = useRef(0);
  const askSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Troca de conta, workspace ou geração: invalida pedidos em voo e limpa a tela inteira.
  useEffect(() => {
    scopeRef.current = scopeKey;
    searchSeqRef.current += 1;
    askSeqRef.current += 1;
    setQuery("");
    setSearching(false);
    setResults(null);
    setSearchError(null);
    setSelected([]);
    setQuestion("");
    setAsking(false);
    setAnswer(null);
    setAskError(null);
    setNotice(null);
  }, [scopeKey]);

  // Desconectar o Codex descarta a resposta (exibida ou em voo); a busca continua válida.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reage só à conexão do Codex.
  useEffect(() => {
    askSeqRef.current += 1;
    setQuestion("");
    setAsking(false);
    setAnswer(null);
    setAskError(null);
  }, [codexConnected]);

  const trimmedQuery = query.trim();
  const trimmedQuestion = question.trim();
  const canSearch = !searching && trimmedQuery.length > 0;
  const canAsk = codexConnected && !asking && selected.length > 0 && trimmedQuestion.length > 0;

  const handleSearch = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSearch) return;
    const seq = ++searchSeqRef.current;
    const startScope = scopeRef.current;
    const isCurrent = () =>
      mountedRef.current && seq === searchSeqRef.current && startScope === scopeRef.current;
    setSearching(true);
    setSearchError(null);
    setNotice(null);
    try {
      const hits = await onSearch(trimmedQuery);
      if (isCurrent()) setResults(hits);
    } catch (err) {
      if (isCurrent()) {
        setResults(null);
        setSearchError(extractErrorMessage(err));
        const code = extractErrorCode(err);
        if (code === "chat_sources_unavailable" || code === "workspace_not_available") {
          askSeqRef.current += 1;
          setAsking(false);
          setAnswer(null);
          setSelected([]);
        }
      }
    } finally {
      if (isCurrent()) setSearching(false);
    }
  };

  const toggleMeeting = (id: string, title: string) => {
    setSelected((prev) => {
      if (prev.some((m) => m.id === id)) return prev.filter((m) => m.id !== id);
      if (prev.length >= SELECTION_MAX) return prev;
      return [...prev, { id, title }];
    });
  };

  const handleAsk = async () => {
    if (!canAsk) return;
    const seq = ++askSeqRef.current;
    const startScope = scopeRef.current;
    const isCurrent = () =>
      mountedRef.current && seq === askSeqRef.current && startScope === scopeRef.current;
    setAsking(true);
    setAnswer(null);
    setAskError(null);
    setNotice(null);
    try {
      const result = await onAsk(
        selected.map((m) => m.id),
        trimmedQuestion,
      );
      if (isCurrent()) setAnswer(result);
    } catch (err) {
      if (isCurrent()) setAskError(extractErrorMessage(err));
    } finally {
      if (isCurrent()) setAsking(false);
    }
  };

  /** Fonte indisponível: some da tela junto com a resposta que a citava. */
  const dropUnavailable = (meetingId: string) => {
    askSeqRef.current += 1;
    setAsking(false);
    setAnswer(null);
    setResults((prev) => (prev ? prev.filter((h) => h.meetingId !== meetingId) : prev));
    setSelected((prev) => prev.filter((m) => m.id !== meetingId));
    setNotice(SOURCE_UNAVAILABLE);
  };

  const openSource = async (meetingId: string, segmentId: string) => {
    const startScope = scopeRef.current;
    setNotice(null);
    try {
      await onOpenSource(meetingId, segmentId);
    } catch (error) {
      if (!mountedRef.current || startScope !== scopeRef.current) return;
      const code = extractErrorCode(error);
      if (
        code === "not_found" ||
        code === "meeting_deleted" ||
        code === "meeting_not_available" ||
        code === "chat_sources_unavailable"
      ) {
        dropUnavailable(meetingId);
      } else {
        setNotice(SOURCE_RETRY);
      }
    }
  };

  const groups = results ? groupByMeeting(results) : [];
  const selectionFull = selected.length >= SELECTION_MAX;

  return (
    <div className="animate-surface-in min-h-0 flex-1 overflow-y-auto px-6 py-6">
      <div className="mx-auto max-w-[760px] space-y-6">
        <header>
          <h1 className="text-lg font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
            Buscar nas reuniões
          </h1>
          <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            Trechos finais das reuniões que você pode ler
            {workspaceName ? ` em ${workspaceName}` : " no workspace ativo"}. A busca usa a sua
            conta Pauta e não envia nada ao ChatGPT.
          </p>
        </header>

        <section className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-xs)]">
          <form onSubmit={(e) => void handleSearch(e)} className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <label
                htmlFor="workspace-search-query"
                className="text-[13px] font-semibold text-[var(--text-primary)]"
              >
                Buscar trechos nas reuniões do workspace
              </label>
              <div className="relative mt-2">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  id="workspace-search-query"
                  type="search"
                  maxLength={QUERY_MAX_CHARS}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Ex.: cláusula de reajuste"
                  className="h-9 w-full rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-3 pl-8 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--bg-surface)] focus:outline-none"
                />
              </div>
            </div>
            <Button type="submit" variant="primary" size="sm" disabled={!canSearch}>
              {searching ? "Buscando…" : "Buscar"}
            </Button>
          </form>

          <p role="status" aria-label="Resultados da busca" className="sr-only">
            {searching
              ? "Buscando trechos."
              : results === null
                ? ""
                : results.length === 1
                  ? "1 trecho encontrado."
                  : `${results.length} trechos encontrados.`}
          </p>

          {searchError && (
            <div
              role="alert"
              className="animate-surface-in mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
            >
              {searchError}
            </div>
          )}

          {results !== null && groups.length === 0 && !searchError && (
            <p className="mt-4 text-[13px] text-[var(--text-secondary)]">
              Nenhum trecho encontrado nas reuniões que você pode ler.
            </p>
          )}

          {groups.length > 0 && (
            <ul className="mt-4 space-y-3">
              {groups.map((group) => {
                const checked = selected.some((m) => m.id === group.id);
                const inputId = `search-select-${group.id}`;
                return (
                  <li
                    key={group.id}
                    className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <input
                        id={inputId}
                        type="checkbox"
                        aria-label={`Selecionar ${group.title}`}
                        checked={checked}
                        disabled={!checked && selectionFull}
                        onChange={() => toggleMeeting(group.id, group.title)}
                        className="h-3.5 w-3.5 cursor-pointer accent-[var(--action-primary)] disabled:cursor-not-allowed"
                      />
                      <label
                        htmlFor={inputId}
                        className="truncate text-[13px] font-medium text-[var(--text-primary)]"
                      >
                        {group.title}
                      </label>
                    </div>
                    <ul className="mt-2 space-y-1">
                      {group.hits.map((hit) => {
                        const time = formatDurationMs(hit.startMs);
                        return (
                          <li key={`${hit.meetingId}:${hit.segmentId}`}>
                            <button
                              type="button"
                              aria-label={`Abrir trecho ${time} — ${group.title}`}
                              onClick={() => void openSource(hit.meetingId, hit.segmentId)}
                              className="flex w-full cursor-pointer items-start gap-2 rounded-[8px] px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-subtle)]"
                            >
                              <span className="font-mono-tabular mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                                <Clock className="h-2.5 w-2.5 opacity-70" />
                                {time}
                              </span>
                              <span className="text-[13px] leading-relaxed text-[var(--text-primary)]">
                                {hit.text}
                                {hit.truncated ? "…" : ""}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-xs)]">
          <div className="flex items-center gap-2">
            <MessageSquareText className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <label
              htmlFor="workspace-question"
              className="text-[13px] font-semibold text-[var(--text-primary)]"
            >
              Pergunta sobre as reuniões selecionadas
            </label>
          </div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
            Ao selecionar Perguntar, a pergunta e os trechos autorizados recuperados das reuniões
            selecionadas são enviados ao ChatGPT pelo seu plano individual. A pergunta e a resposta
            não são salvas.
          </p>
          <p className="mt-2 text-[11.5px] font-medium text-[var(--text-secondary)]">
            {selected.length} de {SELECTION_MAX} reuniões selecionadas
          </p>

          <textarea
            id="workspace-question"
            rows={2}
            maxLength={QUERY_MAX_CHARS}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void handleAsk();
              }
            }}
            placeholder="Ex.: Como ficou o reajuste nessas reuniões?"
            className="mt-3 w-full resize-y rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--bg-surface)] focus:outline-none"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            {codexConnected ? (
              <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
                {question.length}/{QUERY_MAX_CHARS}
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
            <Button variant="primary" size="sm" disabled={!canAsk} onClick={() => void handleAsk()}>
              <Send className="h-3.5 w-3.5" />
              {asking ? "Perguntando…" : "Perguntar"}
            </Button>
          </div>

          {askError && (
            <div
              role="alert"
              className="animate-surface-in mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
            >
              {askError}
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
                      {answer.citations.map((c: MeetingCitation) => {
                        const time = formatDurationMs(c.startMs);
                        const title = titleOf(c.meetingTitle);
                        return (
                          <button
                            key={`${c.meetingId}:${c.segmentId}`}
                            type="button"
                            aria-label={`Fonte ${c.label} ${time} — ${title}`}
                            onClick={() => void openSource(c.meetingId, c.segmentId)}
                            className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-[background-color,border-color,color,transform] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                          >
                            <Clock className="h-2.5 w-2.5 shrink-0 opacity-70" />
                            <span className="truncate">{title}</span>
                            <span className="font-mono-tabular shrink-0">· {time}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <p className="text-[13px] text-[var(--text-secondary)]">
                  Não há evidência suficiente nos trechos das reuniões selecionadas para responder.
                </p>
              )}
            </div>
          )}
        </section>

        {notice && (
          <p role="status" className="text-[11.5px] text-[var(--warning)]">
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}
