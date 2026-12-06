"""Monta a amostra FLEURS pt-BR de ~5 minutos e a transcrição de referência.

Fonte: google/fleurs, config pt_br, split test (CC BY 4.0), baixado por
scripts/baixar.py na revisão fixada. Seleção determinística: percorre test.tsv na
ordem do arquivo, pega a primeira gravação de cada frase (id da coluna 1) e
concatena até passar de DURACAO_ALVO_S, com SILENCIO_MS de silêncio entre os
trechos. Os WAVs do FLEURS vêm em float 32 bits a 16 kHz;
são convertidos para PCM 16 bits mono.

Uso (a partir da pasta do spike):
    python -I scripts/preparar_fleurs.py

Gera:
    data/fleurs/amostra.wav          áudio concatenado
    data/fleurs/amostra.ref.txt      referência (coluna "transcrição bruta", um trecho por linha)
    data/fleurs/amostra.manifesto.tsv  inicio_ms, fim_ms, arquivo e frase de cada trecho
"""

from __future__ import annotations

import array
import struct
import sys
import tarfile
import wave
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
DIR = RAIZ / "data" / "fleurs"
TAXA = 16000
DURACAO_ALVO_S = 300.0
SILENCIO_MS = 500


def ler_wav_pcm16(dados: bytes, nome: str) -> bytes:
    """Lê um WAV (PCM 16 bits ou float 32 bits, formato 3 do FLEURS) e devolve PCM 16 bits."""
    if dados[:4] != b"RIFF" or dados[8:12] != b"WAVE":
        raise SystemExit(f"{nome}: não é WAV")
    pos, fmt, corpo = 12, None, None
    while pos + 8 <= len(dados):
        cid, tam = dados[pos : pos + 4], struct.unpack("<I", dados[pos + 4 : pos + 8])[0]
        bloco = dados[pos + 8 : pos + 8 + tam]
        if cid == b"fmt ":
            fmt = struct.unpack("<HHIIHH", bloco[:16])
        elif cid == b"data":
            corpo = bloco
        pos += 8 + tam + (tam & 1)
    if fmt is None or corpo is None:
        raise SystemExit(f"{nome}: WAV sem fmt/data")
    tag, canais, taxa, _, _, bits = fmt
    if canais != 1 or taxa != TAXA:
        raise SystemExit(f"{nome}: esperado mono {TAXA} Hz, veio {canais} canais {taxa} Hz")
    if tag == 1 and bits == 16:
        return corpo
    if tag == 3 and bits == 32:
        amostras = array.array("f", corpo)
        return array.array("h", (max(-32768, min(32767, round(x * 32767))) for x in amostras)).tobytes()
    raise SystemExit(f"{nome}: formato {tag}/{bits} bits não suportado")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    linhas = (DIR / "test.tsv").read_text(encoding="utf-8").splitlines()
    escolhidos: list[tuple[str, str]] = []  # (arquivo, transcrição bruta)
    vistos: set[str] = set()
    total_amostras = 0
    silencio = int(TAXA * SILENCIO_MS / 1000)
    for linha in linhas:
        col = linha.split("\t")
        frase_id, arquivo, bruta, n_amostras = col[0], col[1], col[2], int(col[5])
        if frase_id in vistos:
            continue
        vistos.add(frase_id)
        escolhidos.append((arquivo, bruta))
        total_amostras += n_amostras + silencio
        if total_amostras / TAXA >= DURACAO_ALVO_S:
            break

    nomes = {f"test/{a}" for a, _ in escolhidos}
    audios: dict[str, bytes] = {}
    with tarfile.open(DIR / "test.tar.gz") as tar:
        for membro in tar:
            if membro.name in nomes:
                f = tar.extractfile(membro)
                assert f is not None
                audios[membro.name] = f.read()
    faltando = nomes - audios.keys()
    if faltando:
        raise SystemExit(f"áudios ausentes no tar: {sorted(faltando)[:3]}")

    pcm = bytearray()
    manifesto = ["inicio_ms\tfim_ms\tarquivo\tfrase"]
    for arquivo, bruta in escolhidos:
        dados = ler_wav_pcm16(audios[f"test/{arquivo}"], arquivo)
        inicio = len(pcm) // 2
        pcm += dados
        fim = len(pcm) // 2
        manifesto.append(f"{inicio * 1000 // TAXA}\t{fim * 1000 // TAXA}\t{arquivo}\t{bruta}")
        pcm += b"\x00\x00" * silencio

    with wave.open(str(DIR / "amostra.wav"), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(TAXA)
        out.writeframes(bytes(pcm))
    (DIR / "amostra.ref.txt").write_text("\n".join(b for _, b in escolhidos) + "\n", encoding="utf-8")
    (DIR / "amostra.manifesto.tsv").write_text("\n".join(manifesto) + "\n", encoding="utf-8")
    print(f"{len(escolhidos)} trechos, {len(pcm) / 2 / TAXA:.1f} s -> data/fleurs/amostra.wav")


if __name__ == "__main__":
    main()
