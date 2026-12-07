# Benchmark de embeddings da Spec 006

Execute na raiz, com Python 3.13.7 e quatro threads de inferência por padrão. Os [resultados da comparação](../../.specs/006-busca-chat/embeddings.md) usam Windows 11 e AMD Ryzen 5 5500.

```powershell
$benchmarkEnv = Join-Path ([System.IO.Path]::GetTempPath()) 'pauta-006-benchmark-venv'
python -m venv $benchmarkEnv
$benchmarkPython = Join-Path $benchmarkEnv 'Scripts/python.exe'
& $benchmarkPython -m pip install -r bench/006-embeddings/requirements.txt

foreach ($model in @('e5', 'minilm', 'e5-base')) {
  & $benchmarkPython bench/006-embeddings/benchmark.py $model --prepare
  if ($LASTEXITCODE -ne 0) { throw "Falha de preparação: $model" }
  & $benchmarkPython bench/006-embeddings/benchmark.py $model --precision fp32
  if ($LASTEXITCODE -ne 0) { throw "Falha de inferência FP32: $model" }
  & $benchmarkPython bench/006-embeddings/benchmark.py $model --precision quint8
  if ($LASTEXITCODE -ne 0) { throw "Falha de inferência QUInt8: $model" }
}
```

A preparação baixa cerca de 2,1 GB em pesos FP32 e tokenizers públicos, valida tamanho e SHA-256 e gera os artefatos QUInt8 em cache temporário. Reserve espaço também para os artefatos derivados e os arquivos temporários da quantização. O benchmark lê `corpus.json` e roda inferência local. Para reproduzir as faixas de latência, execute cada comando de medição duas vezes. Cada medição roda em um processo separado da preparação.
