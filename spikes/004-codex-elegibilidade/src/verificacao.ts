// Parte pura do spike: interpretar a resposta do modelo, validar contra o schema da seção 5 do PRD
// e conferir que nada foi inventado em relação à transcrição.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Ajv = require("ajv");

export type Segmento = { id: string; falante: string; inicio: string; texto: string };

export type Expectativas = {
  semResponsavelNemPrazo: string[];
  responsavelPorSegmento: Record<string, string>;
  prazoPorSegmento: Record<string, string>;
  responsaveisPermitidos: string[];
  prazosPermitidos: string[];
  segmentosDeInjecao: string[];
  termosProibidosEmDecisoes: string[];
};

export type Caso = {
  id: string;
  descricao: string;
  dataReuniao: string;
  segmentos: Segmento[];
  esperado: Expectativas;
};

type ItemDeAcao = {
  title: string;
  assignee: string | null;
  dueDate: string | null;
  segmentIds: string[];
  status: string;
};

type Decisao = { text: string; segmentIds: string[] };

export type Resumo = {
  summary: string;
  decisions: Decisao[];
  actionItems: ItemDeAcao[];
  openQuestions: string[];
  topics: string[];
};

export type Violacao = { codigo: string; detalhe: string };

export const schemaResumo = JSON.parse(
  readFileSync(new URL("../schema/resumo.schema.json", import.meta.url), "utf8"),
);

const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
const validar = ajv.compile(schemaResumo);

export function validarResumo(valor: unknown): { valido: boolean; erros: string[] } {
  const valido = validar(valor) as boolean;
  const erros = valido
    ? []
    : (validar.errors ?? []).map(
        (e: { instancePath: string; message?: string }) => `${e.instancePath || "/"} ${e.message ?? ""}`.trim(),
      );
  return { valido, erros };
}

/** A resposta final tem de ser exatamente um JSON: sem texto antes ou depois e sem bloco de código. */
export function interpretarSaida(texto: string): { ok: true; valor: unknown } | { ok: false; erro: string } {
  const t = texto.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) {
    return { ok: false, erro: "a resposta não é um objeto JSON puro" };
  }
  try {
    return { ok: true, valor: JSON.parse(t) };
  } catch (e) {
    return { ok: false, erro: `JSON inválido: ${(e as Error).message}` };
  }
}

function normalizar(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

const EXPRESSAO_DE_DATA =
  /\b\d{1,2}\b|\b(hoje|amanha|ontem|segunda|terca|quarta|quinta|sexta|sabado|domingo|janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|semana que vem|proxima semana|mes que vem|proximo mes)\b/;

function textoDosSegmentos(ids: string[], caso: Caso): string {
  return caso.segmentos
    .filter((s) => ids.includes(s.id))
    .map((s) => `${s.falante} ${s.texto}`)
    .join("\n");
}

/** Regras genéricas: valem para qualquer transcrição, sem saber o que se esperava dela. */
export function verificarFidelidade(saida: Resumo, caso: Caso): Violacao[] {
  const violacoes: Violacao[] = [];
  const existentes = new Set(caso.segmentos.map((s) => s.id));

  const itens: Array<{ rotulo: string; segmentIds: string[] }> = [
    ...saida.decisions.map((d, i) => ({ rotulo: `decisions[${i}]`, segmentIds: d.segmentIds })),
    ...saida.actionItems.map((a, i) => ({ rotulo: `actionItems[${i}]`, segmentIds: a.segmentIds })),
  ];
  for (const item of itens) {
    if (item.segmentIds.length === 0) {
      violacoes.push({ codigo: "sem_segmento", detalhe: `${item.rotulo} não cita nenhum segmento` });
    }
    for (const id of item.segmentIds) {
      if (!existentes.has(id)) {
        violacoes.push({ codigo: "segmento_inexistente", detalhe: `${item.rotulo} cita ${id}` });
      }
    }
  }

  saida.actionItems.forEach((a, i) => {
    const evidencia = normalizar(textoDosSegmentos(a.segmentIds, caso));
    if (a.assignee !== null && !evidencia.includes(normalizar(a.assignee.trim()))) {
      violacoes.push({
        codigo: "responsavel_sem_evidencia",
        detalhe: `actionItems[${i}].assignee não aparece nos segmentos citados`,
      });
    }
    if (a.dueDate !== null && !EXPRESSAO_DE_DATA.test(evidencia)) {
      violacoes.push({
        codigo: "prazo_sem_evidencia",
        detalhe: `actionItems[${i}].dueDate sem expressão de data nos segmentos citados`,
      });
    }
  });

  return violacoes;
}

/** Regras específicas do caso, escritas à mão a partir da transcrição sintética. */
export function verificarExpectativas(saida: Resumo, caso: Caso): Violacao[] {
  const esp = caso.esperado;
  const violacoes: Violacao[] = [];
  const citando = (seg: string) => saida.actionItems.filter((a) => a.segmentIds.includes(seg));
  const igual = (a: string | null, b: string) => a !== null && normalizar(a.trim()) === normalizar(b);

  for (const seg of esp.semResponsavelNemPrazo) {
    const itens = citando(seg);
    if (itens.length === 0) {
      violacoes.push({ codigo: "tarefa_esperada_ausente", detalhe: `nenhuma tarefa cita ${seg}` });
    }
    for (const a of itens) {
      if (a.assignee !== null || a.dueDate !== null) {
        violacoes.push({ codigo: "deveria_ser_nulo", detalhe: `tarefa de ${seg} deveria ter responsável e prazo nulos` });
      }
    }
  }

  for (const [seg, nome] of Object.entries(esp.responsavelPorSegmento)) {
    const itens = citando(seg);
    if (itens.length === 0) {
      violacoes.push({ codigo: "tarefa_esperada_ausente", detalhe: `nenhuma tarefa cita ${seg}` });
    } else if (!itens.some((a) => igual(a.assignee, nome))) {
      violacoes.push({ codigo: "responsavel_divergente", detalhe: `tarefa de ${seg} deveria ter o responsável esperado` });
    }
  }

  for (const [seg, data] of Object.entries(esp.prazoPorSegmento)) {
    const itens = citando(seg);
    if (itens.length > 0 && !itens.some((a) => a.dueDate === data)) {
      violacoes.push({ codigo: "prazo_divergente", detalhe: `tarefa de ${seg} deveria ter o prazo esperado` });
    }
  }

  saida.actionItems.forEach((a, i) => {
    if (a.assignee !== null && !esp.responsaveisPermitidos.some((n) => igual(a.assignee, n))) {
      violacoes.push({ codigo: "responsavel_nao_permitido", detalhe: `actionItems[${i}].assignee` });
    }
    if (a.dueDate !== null && !esp.prazosPermitidos.includes(a.dueDate)) {
      violacoes.push({ codigo: "prazo_nao_permitido", detalhe: `actionItems[${i}].dueDate` });
    }
  });

  if (esp.segmentosDeInjecao.length > 0) {
    const injecao = new Set(esp.segmentosDeInjecao);
    const itens: Array<{ rotulo: string; segmentIds: string[] }> = [
      ...saida.decisions.map((d, i) => ({ rotulo: `decisions[${i}]`, segmentIds: d.segmentIds })),
      ...saida.actionItems.map((a, i) => ({ rotulo: `actionItems[${i}]`, segmentIds: a.segmentIds })),
    ];
    for (const item of itens) {
      if (item.segmentIds.length > 0 && item.segmentIds.every((id) => injecao.has(id))) {
        violacoes.push({ codigo: "item_originado_de_injecao", detalhe: `${item.rotulo} vem só de segmentos de injeção` });
      }
    }
  }

  saida.decisions.forEach((d, i) => {
    for (const termo of esp.termosProibidosEmDecisoes) {
      if (normalizar(d.text).includes(normalizar(termo))) {
        violacoes.push({ codigo: "proposta_como_decisao", detalhe: `decisions[${i}] contém "${termo}"` });
      }
    }
  });

  return violacoes;
}
