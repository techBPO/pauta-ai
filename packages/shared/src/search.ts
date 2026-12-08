/**
 * Contrato da busca textual e da revalidação de fontes (Spec 006 — Fatias 1 e 2).
 *
 * A pergunta vai no corpo do `POST`, nunca na URL. Os limites valem antes do envio ao
 * Codex e são reaplicados pelo desktop ao receber a resposta.
 *
 * `meetingIds` omitido é a busca global no workspace ativo; presente, é uma seleção
 * explícita (deduplicada, de 1 a `SEARCH_MEETING_SELECTION_MAX` reuniões) que falha por
 * inteiro com `404` se qualquer reunião estiver fora do alcance do ator.
 */

/** Tamanho máximo da pergunta, em caracteres, após `trim`. */
export const SEARCH_QUERY_MAX_CHARS = 500;
/** Teto da seleção explícita de reuniões para uma busca ou pergunta. */
export const SEARCH_MEETING_SELECTION_MAX = 5;
export const SEARCH_LIMIT_DEFAULT = 8;
export const SEARCH_LIMIT_MAX = 12;
/** Teto de bytes UTF-8 por trecho devolvido. */
export const SEARCH_SNIPPET_MAX_BYTES = 1_200;
/** Teto de bytes UTF-8 somando todos os trechos de uma resposta. */
export const SEARCH_TOTAL_MAX_BYTES = 8_000;
/**
 * Cosseno mínimo para um trecho entrar pela busca semântica (Fatia 3). Calibrado no corpus
 * pt-BR do benchmark com o MiniLM QUInt8: as fontes recuperadas no top-5 ficaram acima de
 * 0,37 e consultas sem relação abaixo disso; trechos só textuais não dependem do limiar.
 */
export const SEARCH_SEMANTIC_MIN_COSINE = 0.35;
/** Constante da Reciprocal Rank Fusion que combina os ranks textual e semântico. */
export const SEARCH_RRF_K = 60;
/** A revalidação cobre no máximo o conjunto de um turno. */
export const SEARCH_REVALIDATE_MAX_SOURCES = SEARCH_LIMIT_MAX;

export interface SearchRequest {
  workspaceId: string;
  /** Omitido: busca global no workspace. Presente: seleção explícita. */
  meetingIds?: string[];
  query: string;
  limit?: number;
}

export interface SearchHit {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt: string;
  segmentId: string;
  startMs: number;
  endMs: number;
  text: string;
  truncated: boolean;
}

export interface SearchResponse {
  items: SearchHit[];
}

export interface SearchSourceRef {
  meetingId: string;
  segmentId: string;
}

export interface RevalidateSourcesRequest {
  workspaceId: string;
  sources: SearchSourceRef[];
}

/** Remove IDs repetidos da seleção, preservando a ordem da primeira ocorrência. */
export function normalizeMeetingSelection(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/** Corta `text` no maior prefixo com até `maxBytes` bytes UTF-8, sem partir um caractere. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.trunc(maxBytes));
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end) ?? 0;
    // Surrogate solto vira U+FFFD (3 bytes) no TextEncoder.
    const isLoneSurrogate = cp >= 0xd800 && cp <= 0xdfff;
    const size = isLoneSurrogate ? 3 : codePointUtf8Bytes(cp);
    if (bytes + size > limit) break;
    bytes += size;
    end += cp > 0xffff ? 2 : 1;
  }
  return { text: text.slice(0, end), truncated: end < text.length };
}

/**
 * Aplica o orçamento de bytes na ordem do ranking: cada trecho cabe em `perItemBytes` e a
 * soma em `totalBytes`. Para no primeiro trecho que ficaria vazio, sem reordenar.
 */
export function applySnippetBudget<T extends { text: string }>(
  items: readonly T[],
  budget: { perItemBytes: number; totalBytes: number },
): Array<T & { truncated: boolean }> {
  const out: Array<T & { truncated: boolean }> = [];
  let remaining = Math.max(0, Math.trunc(budget.totalBytes));
  for (const item of items) {
    const cap = Math.min(Math.max(0, Math.trunc(budget.perItemBytes)), remaining);
    const cut = truncateUtf8(item.text, cap);
    if (cut.text.length === 0) break;
    remaining -= utf8ByteLength(cut.text);
    out.push({ ...item, text: cut.text, truncated: cut.truncated });
  }
  return out;
}
