import type { MeetingSummaryOutput } from "./schema.ts";

export interface SummaryValidationSuccess {
  ok: true;
  data: MeetingSummaryOutput;
}

export interface SummaryValidationFailure {
  ok: false;
  errors: string[];
}

export type SummaryValidationResult = SummaryValidationSuccess | SummaryValidationFailure;

const ROOT_KEYS = new Set(["summary", "decisions", "actionItems", "openQuestions", "topics"]);
const DECISION_KEYS = new Set(["text", "segmentIds"]);
const ACTION_ITEM_KEYS = new Set(["title", "assignee", "dueDate", "segmentIds", "status"]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function checkExactKeys(
  obj: Record<string, unknown>,
  expected: ReadonlySet<string>,
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!expected.has(key)) {
      errors.push(`${path}: campo extra não permitido "${key}"`);
    }
  }
  for (const key of expected) {
    if (!Object.hasOwn(obj, key)) {
      errors.push(`${path}: campo obrigatório ausente "${key}"`);
    }
  }
}

function validateSegmentIds(
  value: unknown,
  allowedSegmentIds: ReadonlySet<string>,
  path: string,
  errors: string[],
): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${path}: segmentIds deve ser um array`);
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const id = value[i];
    if (typeof id !== "string" || id.trim().length === 0) {
      errors.push(`${path}[${i}]: segmentId deve ser string não vazia`);
      continue;
    }
    if (!allowedSegmentIds.has(id)) {
      errors.push(`${path}[${i}]: segmentId "${id}" não existe na transcrição (INV-05)`);
      continue;
    }
    out.push(id);
  }
  return out;
}

/**
 * Valida a saída estruturada do Codex contra o schema estrito (additionalProperties: false)
 * e contra a invariante INV-05 (segmentIds existentes, datas reais ou null, status pending_review).
 */
export function validateMeetingSummary(
  raw: unknown,
  allowedSegmentIds: ReadonlySet<string>,
): SummaryValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["raiz: saída deve ser um objeto JSON"] };
  }

  checkExactKeys(raw, ROOT_KEYS, "raiz", errors);

  const summary = typeof raw.summary === "string" ? raw.summary : "";
  if (typeof raw.summary !== "string") {
    errors.push("raiz.summary: deve ser string");
  }

  const decisions: MeetingSummaryOutput["decisions"] = [];
  if (!Array.isArray(raw.decisions)) {
    errors.push("raiz.decisions: deve ser array");
  } else {
    for (let i = 0; i < raw.decisions.length; i++) {
      const item = raw.decisions[i];
      const path = `decisions[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${path}: deve ser objeto`);
        continue;
      }
      checkExactKeys(item, DECISION_KEYS, path, errors);
      if (typeof item.text !== "string") {
        errors.push(`${path}.text: deve ser string`);
      }
      const segmentIds = validateSegmentIds(
        item.segmentIds,
        allowedSegmentIds,
        `${path}.segmentIds`,
        errors,
      );
      if (typeof item.text === "string") {
        decisions.push({ text: item.text, segmentIds });
      }
    }
  }

  const actionItems: MeetingSummaryOutput["actionItems"] = [];
  if (!Array.isArray(raw.actionItems)) {
    errors.push("raiz.actionItems: deve ser array");
  } else {
    for (let i = 0; i < raw.actionItems.length; i++) {
      const item = raw.actionItems[i];
      const path = `actionItems[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${path}: deve ser objeto`);
        continue;
      }
      checkExactKeys(item, ACTION_ITEM_KEYS, path, errors);
      if (typeof item.title !== "string") {
        errors.push(`${path}.title: deve ser string`);
      }
      let assignee: string | null = null;
      if (item.assignee === null) {
        assignee = null;
      } else if (typeof item.assignee === "string" && item.assignee.trim().length > 0) {
        assignee = item.assignee;
      } else {
        errors.push(`${path}.assignee: deve ser string não vazia ou null`);
      }

      let dueDate: string | null = null;
      if (item.dueDate === null) {
        dueDate = null;
      } else if (typeof item.dueDate === "string" && isValidIsoDate(item.dueDate)) {
        dueDate = item.dueDate;
      } else {
        errors.push(`${path}.dueDate: deve ser data válida AAAA-MM-DD ou null`);
      }

      if (item.status !== "pending_review") {
        errors.push(`${path}.status: deve ser "pending_review"`);
      }

      const segmentIds = validateSegmentIds(
        item.segmentIds,
        allowedSegmentIds,
        `${path}.segmentIds`,
        errors,
      );

      if (typeof item.title === "string" && item.status === "pending_review") {
        actionItems.push({
          title: item.title,
          assignee,
          dueDate,
          segmentIds,
          status: "pending_review",
        });
      }
    }
  }

  const openQuestions: string[] = [];
  if (!Array.isArray(raw.openQuestions)) {
    errors.push("raiz.openQuestions: deve ser array");
  } else {
    for (let i = 0; i < raw.openQuestions.length; i++) {
      if (typeof raw.openQuestions[i] !== "string") {
        errors.push(`openQuestions[${i}]: deve ser string`);
      } else {
        openQuestions.push(raw.openQuestions[i] as string);
      }
    }
  }

  const topics: string[] = [];
  if (!Array.isArray(raw.topics)) {
    errors.push("raiz.topics: deve ser array");
  } else {
    for (let i = 0; i < raw.topics.length; i++) {
      if (typeof raw.topics[i] !== "string") {
        errors.push(`topics[${i}]: deve ser string`);
      } else {
        topics.push(raw.topics[i] as string);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    data: { summary, decisions, actionItems, openQuestions, topics },
  };
}
