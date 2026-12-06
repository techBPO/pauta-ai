export interface TimedWord {
  word: string;
  startMs: number;
  endMs: number;
}

function normalizeToken(word: string): string {
  return word
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function findBoundaryOverlap(
  committed: readonly TimedWord[],
  incoming: readonly TimedWord[],
  maxLookback: number,
): number {
  const maxOverlap = Math.min(committed.length, incoming.length, maxLookback);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      const prev = committed[committed.length - overlap + i];
      const next = incoming[i];
      if (!prev || !next || normalizeToken(prev.word) !== normalizeToken(next.word)) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return overlap;
    }
  }
  return 0;
}

export function deduplicateWordWindows(
  windows: readonly (readonly TimedWord[])[],
  maxLookback = 12,
): TimedWord[] {
  const committed: TimedWord[] = [];

  for (const windowWords of windows) {
    const ordered = windowWords
      .filter((w) => w.endMs >= w.startMs && w.startMs >= 0)
      .slice()
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

    if (ordered.length === 0) {
      continue;
    }

    if (committed.length === 0) {
      for (const word of ordered) {
        const last = committed[committed.length - 1];
        if (!last || word.startMs >= last.endMs) {
          committed.push({ ...word });
        }
      }
      continue;
    }

    const overlap = findBoundaryOverlap(committed, ordered, maxLookback);
    const tail = ordered.slice(overlap);

    for (const word of tail) {
      const last = committed[committed.length - 1];
      if (!last) {
        committed.push({ ...word });
        continue;
      }
      if (word.endMs <= last.endMs) {
        continue;
      }
      const startMs = Math.max(word.startMs, last.endMs);
      if (startMs <= word.endMs) {
        committed.push({ word: word.word, startMs, endMs: word.endMs });
      }
    }
  }

  return committed;
}
