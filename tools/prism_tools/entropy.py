"""Entropy helpers mirroring src/shared/entropy.ts."""

from __future__ import annotations

import math
from collections.abc import Sequence


def _positive_finite_weights(weights: Sequence[float]) -> list[float]:
    return [
        float(w)
        for w in weights
        if not isinstance(w, bool)
        and isinstance(w, (int, float))
        and math.isfinite(w)
        and w > 0.0
    ]


def shannon_entropy(weights: Sequence[float]) -> float:
    """Compute Shannon entropy (base 2) over non-negative finite weights.

    Example:
        >>> shannon_entropy([0.5, 0.5])
        1.0
    """
    positives = _positive_finite_weights(weights)
    if len(positives) <= 1:
        return 0.0
    max_weight = max(positives)
    if max_weight <= 0.0:
        return 0.0
    scaled = [w / max_weight for w in positives]
    total = sum(scaled)
    if not math.isfinite(total) or total <= 0.0:
        return 0.0
    entropy = 0.0
    for w in scaled:
        p = w / total
        if p > 0.0:
            entropy -= p * math.log2(p)
    return entropy


def normalized_entropy(weights: Sequence[float]) -> float:
    """Return Shannon entropy normalized to [0, 1].

    Example:
        >>> normalized_entropy([0.25, 0.25, 0.25, 0.25])
        1.0
    """
    positives = _positive_finite_weights(weights)
    if len(positives) <= 1:
        return 0.0
    return shannon_entropy(positives) / math.log2(len(positives))
