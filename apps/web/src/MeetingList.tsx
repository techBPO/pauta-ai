import type { MeetingStatus, MeetingVisibility, PaginatedResponse } from "@pauta/shared";
import { CalendarDays } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, listMeetings, type Meeting } from "./api.ts";

const statusLabels: Record<MeetingStatus, string> = {
  draft: "Rascunho",
  recording: "Gravando",
  paused: "Pausada",
  finalizing: "Finalizando",
  transcribed: "Transcrita",
  processing: "Processando",
  ready: "Concluída",
  failed: "Falha",
};

const visibilityLabels: Record<MeetingVisibility, string> = {
  private: "Privada",
  shared: "Compartilhada",
  workspace: "Workspace",
};

const formatDate = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function MeetingList({
  token,
  workspaceId,
  onExpired,
}: {
  token: string;
  workspaceId: string;
  onExpired: () => void;
}) {
  const request = useRef<AbortController | null>(null);
  const [page, setPage] = useState<PaginatedResponse<Meeting> | null>(null);
  const [busy, setBusy] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(
    async (cursor: string | null) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setBusy(true);
      setProblem(null);
      try {
        const data = await listMeetings(token, workspaceId, cursor, controller.signal);
        if (controller.signal.aborted) return;
        setPage((current) => {
          if (!current || cursor === null) return data;
          const seen = new Set(current.items.map((item) => item.id));
          return {
            items: [...current.items, ...data.items.filter((item) => !seen.has(item.id))],
            nextCursor: data.nextCursor,
          };
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) {
          onExpired();
        } else if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          setPage(null);
          setProblem("Workspace indisponível.");
        } else {
          setProblem("Não foi possível carregar as reuniões.");
        }
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    },
    [token, workspaceId, onExpired],
  );

  useEffect(() => {
    void load(null);
    return () => request.current?.abort();
  }, [load]);

  const items = page?.items ?? [];
  const cursor = page?.nextCursor ?? null;
  return (
    <section className="panel" aria-label="Lista de reuniões" aria-busy={busy}>
      {items.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col">Título</th>
              <th scope="col">Início</th>
              <th scope="col">Status</th>
              <th scope="col">Visibilidade</th>
            </tr>
          </thead>
          <tbody>
            {items.map((meeting) => (
              <tr key={meeting.id}>
                <th scope="row">{meeting.title}</th>
                <td>
                  <time dateTime={meeting.startedAt}>
                    {formatDate.format(new Date(meeting.startedAt))}
                  </time>
                </td>
                <td>
                  <span className="status" data-status={meeting.status}>
                    {statusLabels[meeting.status]}
                  </span>
                </td>
                <td>{visibilityLabels[meeting.visibility]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {busy && (
        <p className="panel-message" role="status">
          Carregando reuniões…
        </p>
      )}
      {problem && (
        <div className="panel-message">
          <p className="message" role="alert">
            {problem}
          </p>
          <button className="button" type="button" onClick={() => void load(cursor)}>
            Tentar novamente
          </button>
        </div>
      )}
      {!busy && !problem && items.length === 0 && (
        <p className="panel-empty">
          <CalendarDays size={24} aria-hidden="true" /> Nenhuma reunião neste workspace.
        </p>
      )}
      {!problem && cursor !== null && (
        <div className="panel-footer">
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={() => void load(cursor)}
          >
            Carregar mais
          </button>
        </div>
      )}
    </section>
  );
}
