-- Spec 006 — Fatia 3: vetores locais dos segmentos finais (busca semântica).
-- A relação guarda só o vínculo com o segmento, a versão do modelo, o vetor e o SHA-256 do
-- texto de origem. Texto da transcrição e título nunca são copiados para cá.
-- Sem índice aproximado (HNSW/IVFFlat): a busca é exata por distância cosseno dentro do
-- conjunto autorizado. Qualquer índice novo exige benchmark (AGENTS.md).

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateTable
CREATE TABLE "segment_embeddings" (
    "segment_id" TEXT NOT NULL,
    "model_version" TEXT NOT NULL,
    "embedding" vector(384) NOT NULL,
    "content_sha256" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "segment_embeddings_pkey" PRIMARY KEY ("segment_id","model_version")
);

-- AddForeignKey (exclusão explícita e purga de workspace removem os vetores por cascata)
ALTER TABLE "segment_embeddings" ADD CONSTRAINT "segment_embeddings_segment_id_fkey" FOREIGN KEY ("segment_id") REFERENCES "transcript_segments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CheckConstraints
ALTER TABLE "segment_embeddings"
  ADD CONSTRAINT "segment_embeddings_model_version_check"
  CHECK (length(btrim("model_version")) > 0);

ALTER TABLE "segment_embeddings"
  ADD CONSTRAINT "segment_embeddings_content_sha256_check"
  CHECK ("content_sha256" ~ '^[0-9a-f]{64}$');
