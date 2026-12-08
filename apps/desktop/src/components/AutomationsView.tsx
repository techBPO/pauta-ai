import type { AutomationReview, AutomationRule, AutomationRun, WorkspaceRole } from "@pauta/shared";
import { Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AutomationBackend,
  type AutomationScope,
  extractErrorMessage,
} from "../lib/backend.ts";
import {
  AutomationRuleForm,
  automationActions,
  automationInputClass,
  isClickUpId,
} from "./AutomationRuleForm.tsx";
import { Button } from "./ui/Primitives.tsx";

type Section = "runs" | "rules";
const runStatus = {
  pending_approval: "Aguardando aprovação",
  approved: "Aprovada",
  superseded: "Revisão substituída",
  queued: "Na fila",
  sending: "Enviando",
  delivered: "Entregue",
  rejected: "Entrega recusada",
  uncertain: "Resultado incerto",
  cancelled: "Cancelada",
};
const cardClass = "rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4";
const dateFormat = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });

function destination(value: Pick<AutomationRule, "action" | "webhookOrigin" | "clickup">) {
  if (value.clickup)
    return `ClickUp · workspace ${value.clickup.workspaceId} · lista ${value.clickup.listId}`;
  return value.webhookOrigin ?? automationActions[value.action];
}

function ApprovalReview({
  review,
  busy,
  onApprove,
  onCancel,
}: {
  review: AutomationReview;
  busy: boolean;
  onApprove: (assignee?: string) => void;
  onCancel: () => void;
}) {
  const [assignee, setAssignee] = useState("");
  const { run } = review;
  const clickup = run.action === "clickup";
  return (
    <section
      aria-labelledby="automation-review-title"
      className={`${cardClass} grid gap-3 text-sm text-[var(--text-secondary)]`}
    >
      <h2 id="automation-review-title" className="font-semibold text-[var(--text-primary)]">
        Revisar envio
      </h2>
      <p className="break-words text-[var(--text-primary)]">{run.meetingTitle}</p>
      <p className="break-all">{destination(run)}</p>
      <p>
        Resumo v{run.summaryRevision} · regra v{run.ruleRevision}
      </p>
      {clickup ? (
        <>
          <p className="break-words">{review.actionItemTitle}</p>
          <label className="max-w-xs">
            ID do responsável no ClickUp
            <input
              className={automationInputClass}
              inputMode="numeric"
              value={assignee}
              maxLength={16}
              disabled={busy}
              onChange={(event) => setAssignee(event.target.value)}
            />
          </label>
        </>
      ) : (
        <p>O webhook envia os identificadores da reunião e da revisão do resumo.</p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={onCancel}>
          Cancelar
        </Button>
        <Button
          variant="primary"
          disabled={busy || (clickup && !isClickUpId(assignee))}
          onClick={() => onApprove(clickup ? assignee : undefined)}
        >
          Aprovar envio
        </Button>
      </div>
    </section>
  );
}

export function AutomationsView({
  backend,
  scope,
  role,
  workspaceName,
}: {
  backend: AutomationBackend;
  scope: AutomationScope;
  role?: WorkspaceRole | null;
  workspaceName?: string | null;
}) {
  const canManage = role === "owner" || role === "admin";
  const [section, setSection] = useState<Section>("runs");
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ rule: AutomationRule | null } | null>(null);
  const [review, setReview] = useState<AutomationReview | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const requestId = useRef(0);

  const perform = useCallback(
    async <T,>(request: () => Promise<T>, receive: (result: T) => void) => {
      const id = ++requestId.current;
      setBusy(true);
      setError("");
      try {
        const result = await request();
        if (id === requestId.current) receive(result);
      } catch (err) {
        if (id === requestId.current) setError(extractErrorMessage(err));
      } finally {
        if (id === requestId.current) setBusy(false);
      }
    },
    [],
  );

  const load = useCallback(
    (after?: string) => {
      if (section === "rules") {
        return perform(
          () => backend.listRules(scope, after),
          (page) => {
            setRules((previous) => (after ? [...previous, ...page.items] : page.items));
            setCursor(page.nextCursor);
          },
        );
      }
      return perform(
        () => backend.listRuns(scope, after),
        (page) => {
          setRuns((previous) => (after ? [...previous, ...page.items] : page.items));
          setCursor(page.nextCursor);
        },
      );
    },
    [backend, perform, scope, section],
  );

  useEffect(() => {
    void load();
    return () => {
      requestId.current += 1;
    };
  }, [load]);

  function changeSection(next: Section) {
    if (next === section) return;
    setEditor(null);
    setReview(null);
    setCursor(null);
    setSection(next);
  }

  return (
    <section
      aria-labelledby="automations-title"
      className="h-full w-full overflow-y-auto text-[var(--text-primary)]"
    >
      <div className="mx-auto grid w-full max-w-4xl content-start gap-4 px-5 py-6 sm:px-8 sm:py-8">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 id="automations-title" className="text-xl font-semibold tracking-tight">
              Automações
            </h1>
            {workspaceName && (
              <p className="mt-1 break-words text-sm text-[var(--text-secondary)]">
                {workspaceName}
              </p>
            )}
          </div>
          <Button
            size="sm"
            disabled={busy || Boolean(editor)}
            onClick={() => {
              setReview(null);
              void load();
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Atualizar
          </Button>
        </header>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <nav aria-label="Seções de automações" className="flex gap-2">
            <Button
              size="sm"
              variant={section === "runs" ? "secondary" : "ghost"}
              aria-pressed={section === "runs"}
              onClick={() => changeSection("runs")}
            >
              Execuções
            </Button>
            {canManage && (
              <Button
                size="sm"
                variant={section === "rules" ? "secondary" : "ghost"}
                aria-pressed={section === "rules"}
                onClick={() => changeSection("rules")}
              >
                Regras
              </Button>
            )}
          </nav>
          {section === "rules" && !editor && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => setEditor({ rule: null })}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Nova regra
            </Button>
          )}
        </div>
        {busy && (
          <p role="status" className="text-sm text-[var(--text-secondary)]">
            Carregando…
          </p>
        )}
        {error && (
          <p role="alert" className={`${cardClass} text-sm text-[var(--danger)]`}>
            {error}
          </p>
        )}
        {editor && (
          <AutomationRuleForm
            key={editor.rule?.id ?? "new"}
            rule={editor.rule}
            busy={busy}
            onCancel={() => setEditor(null)}
            onSave={(input) => {
              const current = editor.rule
                ? { id: editor.rule.id, revision: editor.rule.revision }
                : null;
              void perform(
                () => backend.saveRule(scope, current, input),
                ({ rule }) => {
                  setRules((previous) =>
                    current
                      ? previous.map((item) => (item.id === rule.id ? rule : item))
                      : [rule, ...previous],
                  );
                  setEditor(null);
                },
              );
            }}
          />
        )}
        {review && (
          <ApprovalReview
            key={review.run.id}
            review={review}
            busy={busy}
            onCancel={() => setReview(null)}
            onApprove={(assignee) => {
              void perform(
                () => backend.approve(scope, review.run.id, assignee),
                ({ run }) => {
                  setRuns((previous) => previous.map((item) => (item.id === run.id ? run : item)));
                  setReview(null);
                },
              );
            }}
          />
        )}
        {section === "runs" &&
          (runs.length ? (
            <ul className="grid gap-2">
              {runs.map((run) => (
                <li
                  key={run.id}
                  className={`${cardClass} flex flex-wrap items-start justify-between gap-3`}
                >
                  <div className="min-w-0 space-y-1">
                    <p className="break-words text-sm font-medium">{run.meetingTitle}</p>
                    <p className="break-all text-xs text-[var(--text-secondary)]">
                      {destination(run)}
                    </p>
                    <p className="text-xs text-[var(--text-muted)]">
                      <time dateTime={run.createdAt}>
                        {dateFormat.format(new Date(run.createdAt))}
                      </time>{" "}
                      · resumo v{run.summaryRevision} · regra v{run.ruleRevision}
                    </p>
                    {run.delivery?.externalTaskId && (
                      <p className="break-all text-xs text-[var(--text-secondary)]">
                        Tarefa ClickUp{" "}
                        <span className="font-mono-tabular">{run.delivery.externalTaskId}</span>
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)]">
                      {runStatus[run.delivery?.status ?? run.status]}
                    </span>
                    {run.canApprove && (
                      <Button
                        size="sm"
                        disabled={busy || Boolean(review)}
                        aria-label={`Revisar ${run.meetingTitle}`}
                        onClick={() => void perform(() => backend.review(scope, run.id), setReview)}
                      >
                        Revisar
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            !busy &&
            !error && (
              <p className={`${cardClass} text-sm text-[var(--text-secondary)]`}>
                Nenhuma execução neste workspace.
              </p>
            )
          ))}
        {section === "rules" &&
          (rules.length ? (
            <ul className="grid gap-2">
              {rules.map((rule) => (
                <li
                  key={rule.id}
                  className={`${cardClass} flex flex-wrap items-center justify-between gap-3`}
                >
                  <div className="min-w-0 space-y-1">
                    <p className="break-words text-sm font-medium">{rule.name}</p>
                    <p className="break-all text-xs text-[var(--text-secondary)]">
                      {destination(rule)} · {rule.enabled ? "Ativa" : "Desativada"}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => setEditor({ rule })}
                    disabled={busy || Boolean(editor)}
                    aria-label={`Editar ${rule.name}`}
                  >
                    Editar
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            !busy &&
            !error &&
            !editor && (
              <p className={`${cardClass} text-sm text-[var(--text-secondary)]`}>
                Nenhuma regra cadastrada.
              </p>
            )
          ))}
        {cursor && (
          <Button
            className="justify-self-center"
            disabled={busy || Boolean(editor || review)}
            onClick={() => void load(cursor)}
          >
            Carregar mais
          </Button>
        )}
      </div>
    </section>
  );
}
