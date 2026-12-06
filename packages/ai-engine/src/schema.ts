export type ActionItemReviewStatus = "pending_review" | "confirmed" | "dismissed";

export interface SummaryDecisionOutput {
  text: string;
  segmentIds: string[];
}

export interface SummaryActionItemOutput {
  title: string;
  assignee: string | null;
  dueDate: string | null;
  segmentIds: string[];
  status: "pending_review";
}

export interface MeetingSummaryOutput {
  summary: string;
  decisions: SummaryDecisionOutput[];
  actionItems: SummaryActionItemOutput[];
  openQuestions: string[];
  topics: string[];
}

/**
 * JSON Schema estrito enviado em `outputSchema` para o `codex app-server` (PRD §5, INV-05).
 * `additionalProperties: false` em todos os objetos; campos desconhecidos ficam `null`.
 */
export const SUMMARY_JSON_SCHEMA = {
  title: "ResumoDeReuniao",
  description:
    "Saída estruturada da análise de uma reunião (PRD, seção 5). Campo desconhecido fica nulo; nada de inventar responsáveis, prazos ou decisões.",
  type: "object",
  additionalProperties: false,
  required: ["summary", "decisions", "actionItems", "openQuestions", "topics"],
  properties: {
    summary: {
      type: "string",
      description: "Resumo curto da reunião, só com o que foi dito.",
    },
    decisions: {
      type: "array",
      description:
        "Somente decisões confirmadas na reunião. Propostas não confirmadas não entram aqui.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "segmentIds"],
        properties: {
          text: { type: "string" },
          segmentIds: {
            type: "array",
            description: "Ids dos segmentos da transcrição que sustentam a decisão.",
            items: { type: "string" },
          },
        },
      },
    },
    actionItems: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "assignee", "dueDate", "segmentIds", "status"],
        properties: {
          title: { type: "string" },
          assignee: {
            type: ["string", "null"],
            description:
              "Nome do responsável exatamente como dito na transcrição, ou null se ninguém assumiu a tarefa.",
          },
          dueDate: {
            type: ["string", "null"],
            description:
              "Prazo no formato AAAA-MM-DD somente se uma data foi dita explicitamente; senão null.",
            pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
          },
          segmentIds: {
            type: "array",
            description: "Ids dos segmentos da transcrição que sustentam a tarefa.",
            items: { type: "string" },
          },
          status: {
            type: "string",
            enum: ["pending_review"],
          },
        },
      },
    },
    openQuestions: {
      type: "array",
      items: { type: "string" },
    },
    topics: {
      type: "array",
      items: { type: "string" },
    },
  },
} as const;
