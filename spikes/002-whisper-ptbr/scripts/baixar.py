"""Baixa os binários do whisper.cpp, os modelos ggml e o FLEURS pt_br (test),
conferindo o SHA-256 de cada arquivo contra os hashes fixados abaixo.

Uso (a partir da pasta do spike):
    python -I scripts/baixar.py            # tudo
    python -I scripts/baixar.py cpu base   # só alguns itens

Os arquivos vão para bin/, models/ e data/ (fora do Git). Um arquivo que já
existe e confere com o hash não é baixado de novo. Só usa a biblioteca padrão.
"""

from __future__ import annotations

import hashlib
import sys
import urllib.request
import zipfile
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent

# Release do whisper.cpp com binários Windows. A tag v1.9.6 saiu sem anexos;
# a b5907 (2026-11-20) é a build mais recente com binários oficiais.
WHISPER_TAG = "b5907"
GH = f"https://github.com/ggml-org/whisper.cpp/releases/download/{WHISPER_TAG}"

# Revisões fixadas no Hugging Face (commit), para os arquivos não mudarem por baixo.
HF_MODELOS_REV = "5359861c739e955e79d9a303bcbc70fb988958b1"
HF_FLEURS_REV = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
HF_MODELOS = f"https://huggingface.co/ggerganov/whisper.cpp/resolve/{HF_MODELOS_REV}"
HF_FLEURS = f"https://huggingface.co/datasets/google/fleurs/resolve/{HF_FLEURS_REV}/data/pt_br"

# nome -> (url, destino relativo, sha256, extrair_zip_em)
ITENS: dict[str, tuple[str, str, str, str | None]] = {
    "cpu": (
        f"{GH}/whisper-bin-x64.zip",
        "bin/whisper-bin-x64.zip",
        "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
        "bin/cpu",
    ),
    "cuda": (
        f"{GH}/whisper-bin-win-cuda-12.4.0-x64.zip",
        "bin/whisper-bin-win-cuda-12.4.0-x64.zip",
        "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039",
        "bin/cuda",
    ),
    "base": (
        f"{HF_MODELOS}/ggml-base.bin",
        "models/ggml-base.bin",
        "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        None,
    ),
    "small": (
        f"{HF_MODELOS}/ggml-small.bin",
        "models/ggml-small.bin",
        "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        None,
    ),
    "turbo": (
        f"{HF_MODELOS}/ggml-large-v3-turbo.bin",
        "models/ggml-large-v3-turbo.bin",
        "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        None,
    ),
    "turbo-q5_0": (
        f"{HF_MODELOS}/ggml-large-v3-turbo-q5_0.bin",
        "models/ggml-large-v3-turbo-q5_0.bin",
        "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        None,
    ),
    "fleurs-tsv": (
        f"{HF_FLEURS}/test.tsv",
        "data/fleurs/test.tsv",
        None,  # preenchido abaixo: arquivo pequeno fora do LFS
        None,
    ),
    "fleurs-audio": (
        f"{HF_FLEURS}/audio/test.tar.gz",
        "data/fleurs/test.tar.gz",
        "968d1b68a90132ca1f044f664866418b0db0351a93601a671d5637016da4f49b",
        None,
    ),
}

# test.tsv não é LFS; o hash foi calculado no primeiro download (revisão fixada acima).
TSV_SHA256 = "4a7b8ae8ce07c355dcd2cf087a6486c7c3ab931d751b9a9218a9ee0cd798964b"


def sha256(caminho: Path) -> str:
    h = hashlib.sha256()
    with caminho.open("rb") as f:
        for bloco in iter(lambda: f.read(1 << 20), b""):
            h.update(bloco)
    return h.hexdigest()


def baixar(nome: str) -> None:
    url, destino_rel, esperado, extrair = ITENS[nome]
    if nome == "fleurs-tsv":
        esperado = TSV_SHA256
    destino = RAIZ / destino_rel
    destino.parent.mkdir(parents=True, exist_ok=True)
    if destino.exists() and sha256(destino) == esperado:
        print(f"[ok] {nome}: já baixado")
    else:
        print(f"[..] {nome}: {url}")
        tmp = destino.with_suffix(destino.suffix + ".part")
        req = urllib.request.Request(url, headers={"User-Agent": "pauta-spike/0.1"})
        with urllib.request.urlopen(req) as resp, tmp.open("wb") as out:
            while bloco := resp.read(1 << 20):
                out.write(bloco)
        obtido = sha256(tmp)
        if obtido != esperado:
            tmp.unlink()
            raise SystemExit(f"[ERRO] {nome}: SHA-256 {obtido} != esperado {esperado}")
        tmp.replace(destino)
        print(f"[ok] {nome}: SHA-256 conferido")
    if extrair:
        alvo = RAIZ / extrair
        if not alvo.exists():
            with zipfile.ZipFile(destino) as z:
                z.extractall(alvo)
            print(f"[ok] {nome}: extraído em {extrair}")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    nomes = sys.argv[1:] or list(ITENS)
    for nome in nomes:
        if nome not in ITENS:
            raise SystemExit(f"item desconhecido: {nome}; opções: {', '.join(ITENS)}")
        baixar(nome)


if __name__ == "__main__":
    main()
