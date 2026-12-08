import type {
  AutomationAction,
  AutomationRule,
  AutomationRuleInput,
  MeetingType,
} from "@pauta/shared";
import { type FormEvent, useState } from "react";
import { Button } from "./ui/Primitives.tsx";

export const automationInputClass =
  "mt-1.5 h-9 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)]";

const meetingTypes: Record<MeetingType, string> = {
  technical: "Técnica",
  commercial: "Comercial",
  management: "Gestão",
  general: "Geral",
};

export const automationActions: Record<AutomationAction, string> = {
  webhook: "Webhook HTTPS",
  clickup: "ClickUp",
};

export function isClickUpId(value: string) {
  return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
}

export function AutomationRuleForm({
  rule,
  busy,
  onSave,
  onCancel,
}: {
  rule: AutomationRule | null;
  busy: boolean;
  onSave: (input: AutomationRuleInput) => void;
  onCancel: () => void;
}) {
  const [action, setAction] = useState<AutomationAction>(rule?.action ?? "webhook");
  const [connector, setConnector] = useState<"keep" | "replace" | "remove">("keep");
  const [validation, setValidation] = useState("");
  const existingDestination = action === "webhook" ? rule?.webhookOrigin : rule?.clickup;
  const sameAction = rule?.action === action;
  const replaceDestination =
    connector === "replace" || !sameAction || (!existingDestination && connector !== "remove");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "");
    const input: AutomationRuleInput = {
      name: field("name").trim(),
      action,
      meetingType: (field("meetingType") || null) as MeetingType | null,
      requiresDecision: data.has("requiresDecision"),
      requiresActionItem: data.has("requiresActionItem"),
      enabled: data.has("enabled"),
    };
    if (!input.name) {
      setValidation("Informe o nome da regra.");
      return;
    }
    if (replaceDestination && action === "webhook") {
      const url = field("url").trim();
      const signingSecret = field("signingSecret");
      if (
        URL.parse(url)?.protocol !== "https:" ||
        new TextEncoder().encode(signingSecret).length < 32
      ) {
        setValidation(
          "Informe um destino HTTPS e um segredo de assinatura de pelo menos 32 bytes.",
        );
        return;
      }
      input.webhook = { url, signingSecret };
    } else if (replaceDestination && action === "clickup") {
      const workspaceId = field("clickupWorkspaceId").trim();
      const listId = field("listId").trim();
      const accessToken = field("accessToken").trim();
      if (!isClickUpId(workspaceId) || !isClickUpId(listId)) {
        setValidation("Informe os IDs numéricos do workspace e da lista do ClickUp.");
        return;
      }
      input.clickup = { workspaceId, listId, accessToken };
    } else if (connector === "remove") {
      if (action === "webhook") input.webhook = null;
      else input.clickup = null;
    }
    setValidation("");
    onSave(input);
  }

  return (
    <form
      onSubmit={submit}
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
    >
      <fieldset disabled={busy} className="grid min-w-0 gap-4 text-sm text-[var(--text-secondary)]">
        <legend className="mb-3 text-sm font-semibold text-[var(--text-primary)]">
          {rule ? "Editar regra" : "Nova regra"}
        </legend>
        <label>
          Nome da regra
          <input
            className={automationInputClass}
            name="name"
            defaultValue={rule?.name}
            required
            maxLength={100}
          />
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label>
            Ação
            <select
              className={automationInputClass}
              value={action}
              onChange={(event) => {
                setAction(event.target.value as AutomationAction);
                setConnector("keep");
                setValidation("");
              }}
            >
              <option value="webhook">Webhook HTTPS</option>
              <option value="clickup">ClickUp</option>
            </select>
          </label>
          <label>
            Tipo de reunião
            <select
              className={automationInputClass}
              name="meetingType"
              defaultValue={rule?.meetingType ?? ""}
            >
              <option value="">Todos os tipos</option>
              {Object.entries(meetingTypes).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              name="requiresDecision"
              defaultChecked={rule?.requiresDecision}
            />{" "}
            Exige decisão confirmada
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              name="requiresActionItem"
              defaultChecked={rule?.requiresActionItem}
            />{" "}
            Exige tarefa confirmada
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="enabled" defaultChecked={rule?.enabled ?? true} /> Regra
            ativa
          </label>
        </div>
        {sameAction && existingDestination && (
          <label>
            Configuração do destino
            <select
              className={automationInputClass}
              value={connector}
              onChange={(event) => setConnector(event.target.value as typeof connector)}
            >
              <option value="keep">Manter destino atual</option>
              <option value="replace">Substituir destino e credencial</option>
              <option value="remove">Remover destino e credencial</option>
            </select>
          </label>
        )}
        {replaceDestination &&
          (action === "webhook" ? (
            <div className="grid gap-4" key="webhook">
              <label>
                Destino HTTPS
                <input className={automationInputClass} name="url" type="url" required />
              </label>
              <label>
                Segredo de assinatura
                <input
                  className={automationInputClass}
                  name="signingSecret"
                  type="password"
                  autoComplete="new-password"
                  required
                  maxLength={256}
                />
              </label>
            </div>
          ) : (
            <div className="grid gap-4" key="clickup">
              <div className="grid gap-4 sm:grid-cols-2">
                <label>
                  ID do workspace no ClickUp
                  <input
                    className={automationInputClass}
                    name="clickupWorkspaceId"
                    inputMode="numeric"
                    required
                  />
                </label>
                <label>
                  ID da lista no ClickUp
                  <input
                    className={automationInputClass}
                    name="listId"
                    inputMode="numeric"
                    required
                  />
                </label>
              </div>
              <label>
                Token OAuth do ClickUp
                <input
                  className={automationInputClass}
                  name="accessToken"
                  type="password"
                  autoComplete="new-password"
                  required
                />
              </label>
            </div>
          ))}
        {validation && (
          <p role="alert" className="text-[var(--danger)]">
            {validation}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onCancel}>Cancelar</Button>
          <Button type="submit" variant="primary">
            Salvar regra
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
