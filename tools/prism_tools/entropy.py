"""Entropy helpers mirroring src/shared/entropy.ts."""

from __future__ import annotations

import math
from collections.abc import Sequence


def shannon_entropy(weights: Sequence[float]) -> float:
    """Compute Shannon entropy (base 2) over non-negative finite weights.

    Example:
        >>> shannon_entropy([0.5, 0.5])
        1.0
    """
    positives = [w for w in weights if math.isfinite(w) and w > 0.0]
    if len(positives) <= 1:
        return 0.0
    total = sum(positives)
    if total <= 0.0:
        return 0.0
    return -sum((w / total) * math.log2(w / total) for w in positives)


def normalized_entropy(weights: Sequence[float]) -> float:
    """Return Shannon entropy normalized to [0, 1].

    Example:
        >>> normalized_entropy([0.25, 0.25, 0.25, 0.25])
        1.0
    """
    positives = [w for w in weights if math.isfinite(w) and w > 0.0]
    if len(positives) <= 1:
        return 0.0
    return shannon_entropy(positives) / math.log2(len(positives))
