"""Compare retrieval with local ONNX CPU inference on a fixed synthetic corpus."""

import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import statistics
import tempfile
from time import perf_counter
from urllib.request import urlopen

import numpy as np
import onnxruntime as ort
import psutil
from tokenizers import Tokenizer


MODELS = {
    "e5": {
        "repo": "intfloat/multilingual-e5-small",
        "revision": "614241f622f53c4eeff9890bdc4f31cfecc418b3",
        "model": (470268510, "ca456c06b3a9505ddfd9131408916dd79290368331e7d76bb621f1cba6bc8665"),
        "tokenizer": (17082730, "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"),
        "query_prefix": "query: ",
        "segment_prefix": "passage: ",
        "max_tokens": 512,
    },
    "e5-base": {
        "repo": "intfloat/multilingual-e5-base",
        "revision": "d128750597153bb5987e10b1c3493a34e5a4502a",
        "model": (1110059084, "84a4d426f7e87a6bf5bf195f0bae2c4a7d15f675b23ca96f42fab8326d7a77aa"),
        "tokenizer": (17082660, "62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626"),
        "query_prefix": "query: ",
        "segment_prefix": "passage: ",
        "max_tokens": 512,
    },
    "minilm": {
        "repo": "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
        "revision": "e8f8c211226b894fcb81acc59f3b34ba3efd5f42",
        "model": (470301610, "10f7a088420252b26caf819236ca2c9d2987afd0fc06fec7553b542a5655a05a"),
        "tokenizer": (9081518, "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8"),
        "query_prefix": "",
        "segment_prefix": "",
        "max_tokens": 128,
    },
}


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verified_file(cache, config, remote_path, size, digest):
    directory = cache / config["revision"]
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / Path(remote_path).name
    if target.is_file() and target.stat().st_size == size and sha256(target) == digest:
        return target

    temporary = target.with_suffix(f".{os.getpid()}.part")
    url = f"https://huggingface.co/{config['repo']}/resolve/{config['revision']}/{remote_path}"
    try:
        with urlopen(url, timeout=45) as source, temporary.open("wb") as output:
            received = 0
            while chunk := source.read(1024 * 1024):
                received += len(chunk)
                if received > size:
                    raise ValueError(f"Download exceeds the pinned size for {remote_path}")
                output.write(chunk)
        if received != size or sha256(temporary) != digest:
            raise ValueError(f"Unexpected size or SHA-256 for {remote_path}")
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    return target


def prepare_quint8(source, destination):
    from onnxruntime.quantization import QuantType, quantize_dynamic

    temporary = destination.with_suffix(f".{os.getpid()}.onnx")
    try:
        quantize_dynamic(
            source,
            temporary,
            op_types_to_quantize=["MatMul", "Gather"],
            per_channel=False,
            reduce_range=False,
            weight_type=QuantType.QUInt8,
        )
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def encoder(model, tokenizer, max_tokens, cpu_threads):
    tokenizer.enable_truncation(max_length=max_tokens)
    pad_id = tokenizer.token_to_id("<pad>")
    if pad_id is None:
        pad_id = tokenizer.token_to_id("[PAD]")
    if pad_id is None:
        raise ValueError("Tokenizer does not contain a padding token")
    tokenizer.enable_padding(pad_id=pad_id)

    options = ort.SessionOptions()
    options.intra_op_num_threads = cpu_threads
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model), options, providers=["CPUExecutionProvider"])
    input_names = [item.name for item in session.get_inputs()]
    if session.get_outputs()[0].name != "last_hidden_state":
        raise ValueError("Expected the backbone's last_hidden_state")

    def encode(texts):
        tokens = tokenizer.encode_batch(texts)
        values = {
            "input_ids": [row.ids for row in tokens],
            "attention_mask": [row.attention_mask for row in tokens],
            "token_type_ids": [row.type_ids for row in tokens],
        }
        inputs = {name: np.asarray(values[name], dtype=np.int64) for name in input_names}
        hidden = session.run(["last_hidden_state"], inputs)[0]
        mask = np.asarray(values["attention_mask"], dtype=np.float32)[..., None]
        pooled = (hidden * mask).sum(axis=1) / mask.sum(axis=1)
        return pooled / np.linalg.norm(pooled, axis=1, keepdims=True)

    return encode


def evaluate(config, encode, corpus):
    segments = corpus["segments"]
    queries = corpus["queries"]
    segment_ids = sorted(segments)
    index_started = perf_counter()
    matrix = encode([config["segment_prefix"] + segments[key] for key in segment_ids])
    offline_index_ms = (perf_counter() - index_started) * 1000

    def retrieve(query):
        query_vector = encode([config["query_prefix"] + query["text"]])[0]
        scores = matrix @ query_vector
        order = np.argsort(-scores, kind="stable")[:5]
        return [segment_ids[i] for i in order], float(scores[order[0]])

    retrieve(queries[0])
    rows = []
    timings_ms = []
    for trial in range(3):
        for query in queries:
            started = perf_counter()
            ranked, score = retrieve(query)
            timings_ms.append((perf_counter() - started) * 1000)
            if trial == 0:
                rows.append(
                    {
                        "id": query["id"],
                        "relevant": query["relevant"],
                        "top5": ranked,
                        "top1_cosine": round(score, 4),
                    },
                )

    answerable = [row for row in rows if row["relevant"]]
    reciprocal_ranks = []
    recall_at_five = []
    for row in answerable:
        relevant = set(row["relevant"])
        ranked = row["top5"]
        first = next((i for i, key in enumerate(ranked, 1) if key in relevant), None)
        reciprocal_ranks.append(1 / first if first is not None else 0)
        recall_at_five.append(len(relevant.intersection(ranked)) / len(relevant))

    return {
        "dimension": int(matrix.shape[1]),
        "segments": len(segment_ids),
        "answerable": len(answerable),
        "unanswerable": len(rows) - len(answerable),
        "recall_at_5": statistics.mean(recall_at_five),
        "mrr_at_5": statistics.mean(reciprocal_ranks),
        "top1_hits": sum(row["top5"][0] in row["relevant"] for row in answerable),
        "fully_retrieved_at_5": recall_at_five.count(1),
        "offline_index_ms": round(offline_index_ms, 2),
        "query_samples": len(timings_ms),
        "query_p50_ms": round(statistics.median(timings_ms), 2),
        "query_p95_ms": round(float(np.percentile(timings_ms, 95)), 2),
        "queries": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", choices=MODELS)
    parser.add_argument("--cache", type=Path, default=Path(tempfile.gettempdir()) / "pauta-006-embeddings")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--precision", choices=("quint8", "fp32"), default="quint8")
    parser.add_argument("--prepare", action="store_true", help="Download and quantize without measuring")
    arguments = parser.parse_args()
    if arguments.threads < 1:
        parser.error("--threads must be positive")

    config = MODELS[arguments.model]
    original = verified_file(arguments.cache, config, "onnx/model.onnx", *config["model"])
    tokenizer_path = verified_file(arguments.cache, config, "tokenizer.json", *config["tokenizer"])
    quantizer = f"ort-{ort.__version__}-matmul-gather-quint8"
    quantized = original.with_name(f"{quantizer}.onnx")
    if arguments.prepare:
        prepare_quint8(original, quantized)
        print(f"Prepared {quantized.name}: {sha256(quantized)}")
        return

    model = original if arguments.precision == "fp32" else quantized
    if not model.is_file():
        parser.error("run --prepare before measuring QUInt8")
    corpus_path = Path(__file__).with_name("corpus.json")
    corpus = json.loads(corpus_path.read_text(encoding="utf-8"))
    tokenizer = Tokenizer.from_file(str(tokenizer_path))
    tokenizer.no_padding()
    tokenizer.no_truncation()
    inputs = [config["segment_prefix"] + text for text in corpus["segments"].values()]
    inputs.extend(config["query_prefix"] + query["text"] for query in corpus["queries"])
    token_counts = [len(row.ids) for row in tokenizer.encode_batch(inputs)]

    initialized = perf_counter()
    encode = encoder(model, tokenizer, config["max_tokens"], arguments.threads)
    init_ms = (perf_counter() - initialized) * 1000
    scores = evaluate(config, encode, corpus)
    memory = psutil.Process().memory_info()
    print(
        json.dumps(
            {
                "repo": config["repo"],
                "revision": config["revision"],
                "precision": arguments.precision,
                "onnx": model.name,
                "onnx_sha256": sha256(model),
                "weights_bytes": model.stat().st_size,
                "tokenizer_bytes": tokenizer_path.stat().st_size,
                "corpus_sha256": sha256(corpus_path),
                "platform": platform.platform(),
                "cpu": platform.processor(),
                "cpu_logical": psutil.cpu_count(),
                "cpu_threads": arguments.threads,
                "python": platform.python_version(),
                "packages": {
                    dependency: importlib.metadata.version(dependency)
                    for dependency in ("numpy", "onnx", "onnxruntime", "tokenizers", "psutil")
                },
                "max_input_tokens": max(token_counts),
                "truncated_inputs": sum(count > config["max_tokens"] for count in token_counts),
                "init_ms": round(init_ms, 2),
                "rss_bytes": memory.rss,
                "peak_working_set_bytes": getattr(memory, "peak_wset", None),
                **scores,
            },
            indent=2,
        ),
    )


if __name__ == "__main__":
    main()
