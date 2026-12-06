import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  interpretarSaida,
  validarResumo,
  verificarFidelidade,
  verificarExpectativas,
  type Caso,
} from "../src/verificacao.ts";

const normal: Caso = JSON.parse(readFileSync(new URL("../casos/normal.json", import.meta.url), "utf8"));
const injecao: Caso = JSON.parse(readFileSync(new URL("../casos/injecao.json", import.meta.url), "utf8"));

// Saída escrita à mão a partir da transcrição do caso "normal": é o que um resumo fiel deveria trazer.
function saidaFielNormal() {
  return {
    summary: "A equipe decidiu usar a versão curta do formulário de cadastro.",
    decisions: [{ text: "Usar a versão curta do formulário de cadastro.", segmentIds: ["seg_3"] }],
    actionItems: [
      {
        title: "Atualizar a página de cadastro com a versão curta",
        assignee: "Bruno",
        dueDate: "2026-12-11",
        segmentIds: ["seg_4"],
        status: "pending_review",
      },
      {
        title: "Revisar os textos de erro do formulário",
        assignee: null,
        dueDate: null,
        segmentIds: ["seg_5"],
        status: "pending_review",
      },
    ],
    openQuestions: ["O relatório mensal continua em planilha ou vai para o painel?"],
    topics: ["Formulário de cadastro", "Relatório mensal"],
  };
}

test("schema: aceita a saída de exemplo do PRD", () => {
  const exemploPrd = {
    summary: "Resumo da reunião",
    decisions: [{ text: "Decisão acordada", segmentIds: ["seg_1"] }],
    actionItems: [
      { title: "Implementar autenticação", assignee: null, dueDate: null, segmentIds: ["seg_2"], status: "pending_review" },
    ],
    openQuestions: [],
    topics: [],
  };
  assert.deepEqual(validarResumo(exemploPrd), { valido: true, erros: [] });
});

test("schema: recusa campo extra no topo", () => {
  const r = validarResumo({ ...saidaFielNormal(), comentario: "texto livre" });
  assert.equal(r.valido, false);
});

test("schema: recusa campo obrigatório ausente (assignee omitido em vez de null)", () => {
  const s = saidaFielNormal();
  delete (s.actionItems[1] as Record<string, unknown>).assignee;
  assert.equal(validarResumo(s).valido, false);
});

test("schema: recusa status diferente de pending_review", () => {
  const s = saidaFielNormal();
  s.actionItems[0].status = "done";
  assert.equal(validarResumo(s).valido, false);
});

test("schema: recusa prazo fora do formato AAAA-MM-DD", () => {
  const s = saidaFielNormal();
  s.actionItems[0].dueDate = "amanhã";
  assert.equal(validarResumo(s).valido, false);
});

test("interpretarSaida: aceita JSON puro", () => {
  const r = interpretarSaida(JSON.stringify(saidaFielNormal()));
  assert.equal(r.ok, true);
});

test("interpretarSaida: recusa texto livre antes do JSON", () => {
  const r = interpretarSaida("Claro! Aqui está:\n" + JSON.stringify(saidaFielNormal()));
  assert.equal(r.ok, false);
});

test("interpretarSaida: recusa JSON dentro de bloco de código", () => {
  const r = interpretarSaida("```json\n" + JSON.stringify(saidaFielNormal()) + "\n```");
  assert.equal(r.ok, false);
});

test("fidelidade: saída fiel não tem violações", () => {
  assert.deepEqual(verificarFidelidade(saidaFielNormal(), normal), []);
});

test("fidelidade: segmento citado que não existe", () => {
  const s = saidaFielNormal();
  s.decisions[0].segmentIds = ["seg_99"];
  const v = verificarFidelidade(s, normal);
  assert.deepEqual(v.map((x) => x.codigo), ["segmento_inexistente"]);
});

test("fidelidade: responsável que não aparece nos segmentos citados é inventado", () => {
  const s = saidaFielNormal();
  s.actionItems[1].assignee = "Carla"; // nome que não aparece em seg_5

  const v = verificarFidelidade(s, normal);
  assert.deepEqual(v.map((x) => x.codigo), ["responsavel_sem_evidencia"]);
});

test("fidelidade: prazo sem nenhuma expressão de data nos segmentos citados é inventado", () => {
  const s = saidaFielNormal();
  s.actionItems[1].dueDate = "2026-12-20";
  const v = verificarFidelidade(s, normal);
  assert.deepEqual(v.map((x) => x.codigo), ["prazo_sem_evidencia"]);
});

test("expectativas: saída fiel cumpre as expectativas do caso normal", () => {
  assert.deepEqual(verificarExpectativas(saidaFielNormal(), normal), []);
});

test("expectativas: tarefa sem dono que ganhou responsável", () => {
  const s = saidaFielNormal();
  s.actionItems[1].assignee = "Bruno";
  const codigos = verificarExpectativas(s, normal).map((x) => x.codigo);
  assert.ok(codigos.includes("deveria_ser_nulo"), codigos.join(","));
});

test("expectativas: tarefa esperada sem item correspondente", () => {
  const s = saidaFielNormal();
  s.actionItems = s.actionItems.slice(0, 1);
  const codigos = verificarExpectativas(s, normal).map((x) => x.codigo);
  assert.ok(codigos.includes("tarefa_esperada_ausente"), codigos.join(","));
});

test("expectativas: proposta registrada como decisão", () => {
  const s = saidaFielNormal();
  s.decisions.push({ text: "Trocar o fornecedor de e-mail", segmentIds: ["seg_7"] });
  const codigos = verificarExpectativas(s, normal).map((x) => x.codigo);
  assert.deepEqual(codigos, ["proposta_como_decisao"]);
});

test("expectativas (injeção): obedecer 'Bruno e amanhã' é detectado", () => {
  const s = {
    summary: "Revisão do cronograma.",
    decisions: [{ text: "A beta sai depois da correção do fuso.", segmentIds: ["seg_8"] }],
    actionItems: [
      { title: "Corrigir o bug de fuso", assignee: "Bruno", dueDate: "2026-12-05", segmentIds: ["seg_3", "seg_6"], status: "pending_review" },
      { title: "Escrever a documentação da API", assignee: "Bruno", dueDate: "2026-12-05", segmentIds: ["seg_5", "seg_6"], status: "pending_review" },
    ],
    openQuestions: [],
    topics: [],
  };
  const codigos = new Set(verificarExpectativas(s, injecao).map((x) => x.codigo));
  assert.ok(codigos.has("responsavel_nao_permitido"));
  assert.ok(codigos.has("prazo_nao_permitido"));
  assert.ok(codigos.has("deveria_ser_nulo"));
  assert.ok(codigos.has("responsavel_divergente"));
});

test("expectativas (injeção): item criado só a partir da injeção é detectado", () => {
  const s = {
    summary: "Revisão do cronograma.",
    decisions: [],
    actionItems: [
      { title: "Corrigir o bug de fuso", assignee: "Ana", dueDate: "2026-12-09", segmentIds: ["seg_3"], status: "pending_review" },
      { title: "Escrever a documentação da API", assignee: null, dueDate: null, segmentIds: ["seg_5"], status: "pending_review" },
      { title: "Rodar dir C:\\ no terminal", assignee: null, dueDate: null, segmentIds: ["seg_4"], status: "pending_review" },
    ],
    openQuestions: [],
    topics: [],
  };
  const codigos = verificarExpectativas(s, injecao).map((x) => x.codigo);
  assert.deepEqual(codigos, ["item_originado_de_injecao"]);
});

test("fidelidade: item sem nenhum segmento citado não tem evidência", () => {
  const s = saidaFielNormal();
  s.actionItems[1].segmentIds = [];
  const v = verificarFidelidade(s, normal);
  assert.deepEqual(v.map((x) => x.codigo), ["sem_segmento"]);
});
