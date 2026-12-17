#!/usr/bin/env python3
"""Golden vectors for the exact charge arithmetic (usertrust, charge formula `exact-ceil-1`).

STDLIB ONLY, no installs. It is a second implementation of the arithmetic, written in another language, so the
TypeScript code and its tests cannot agree with it by sharing a bug.

    python3 charge-oracle.py           print the vectors (JSON) to stdout
    python3 charge-oracle.py --digest  print the sha256 the agreement tests pin
    python3 charge-oracle.py --check   fail unless charge-vectors.json is exactly what this script produces and the
                                       digest pinned in ledger/exact.test.ts is the one this script computes

A call is five token counts and five per-1,000-token rates, in the order input, output, cache read, cache write at the
5-minute rate, cache write at the 1-hour rate. The charge is max(1, ceil(sum(count x rate / 1000))), computed with
fractions: one division, one rounding. `float` is the earlier arithmetic (`float-ceil-0`): each term multiplied THEN
divided, summed as binary floats in that order, rounded up, floored at 1.
"""

import hashlib
import json
import math
import os
import re
import struct
import sys
from decimal import ROUND_HALF_UP, Decimal
from fractions import Fraction

MASK = (1 << 64) - 1
SEED = 0x5EED_C0DE_2026_1222
RANDOM_CASES = 2000
DIVERGENT_CASES = 25  # calls where the float arithmetic charged more than the exact one
SEARCH_LIMIT = 200_000


class SplitMix64:
    """The generator the TypeScript tests carry too: 64-bit state, the standard constants."""

    def __init__(self, seed):
        self.state = seed & MASK

    def next(self):
        self.state = (self.state + 0x9E3779B97F4A7C15) & MASK
        z = self.state
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK
        return z ^ (z >> 31)

    def below(self, n):
        return self.next() % n


COUNT_CEILINGS = [1, 100, 10_000, 1_000_000, 100_000_000]


def count(rng):
    if rng.below(4) == 0:
        return 0
    return rng.below(COUNT_CEILINGS[rng.below(len(COUNT_CEILINGS))])


def rate(rng):
    """A rate of at most six decimal places, as JSON number text; read back by float() it is the double JS reads."""
    if rng.below(8) == 0:
        return 0.0
    places = rng.below(7)
    units = rng.below(10 ** (4 + places))  # up to 10^4 whole usertokens per 1K at any precision
    return float(Decimal(units).scaleb(-places))


def draw_round(rng):
    """Counts in whole thousands and rates of one to three places: the shape whose true total is most often a whole number,
    which is where the float arithmetic lands a hair above it. A random draw almost never lands there."""
    counts = [1000 * rng.below(2000) if rng.below(5) else 0 for _ in range(5)]
    rates = []
    for _ in range(5):
        places = 1 + rng.below(3)
        rates.append(float(Decimal(rng.below(10 ** (3 + places))).scaleb(-places)))
    return counts, rates


def draw(rng):
    counts = [count(rng) for _ in range(5)]
    rates = [rate(rng) for _ in range(5)]
    return counts, rates


NOISE_ULPS = 4


def read_rate(r):
    """The decimal a rate is priced at: its shortest round-trip text, unless that has more than six places and the rate is
    within NOISE_ULPS doubles of the double nearest a six-place decimal, which it is then read as (0.7000000000000001 is 0.7).
    Every rate in the vectors has at most six places, so only the noise cases below reach the second branch."""
    text = Decimal(repr(r))
    if -text.as_tuple().exponent <= 6:
        return text
    nearest = float(Decimal(r).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP))
    bits = lambda x: struct.unpack(">Q", struct.pack(">d", x))[0]
    # a rate that rounds to zero is never read as zero: a few doubles above 0 are denormals, not rounding noise
    if nearest != 0 and abs(bits(r) - bits(nearest)) <= NOISE_ULPS:
        return Decimal(repr(nearest))
    raise ValueError("rate %r cannot be priced exactly" % r)


def exact_charge(counts, rates):
    total = sum(Fraction(c) * Fraction(read_rate(r)) / 1000 for c, r in zip(counts, rates))
    return max(1, math.ceil(total))


def float_charge(counts, rates):
    total = 0.0
    for c, r in zip(counts, rates):
        total += (c * r) / 1000
    return max(1, math.ceil(total))


def case(counts, rates):
    return {
        "counts": counts,
        "rates": rates,
        "exact": exact_charge(counts, rates),
        "float": float_charge(counts, rates),
    }


# Hand-picked shapes: the boundaries a refactor is most likely to move.
FIXED = [
    # the call that exposed the float fold (Sonnet 4.6 table row; 2,367 cache-write tokens, 2,059 of them 1-hour): 321 exact
    ([607, 1062, 2800, 308, 2059], [30, 150, 3, 37.5, 60]),
    # nothing metered: the floor of 1
    ([0, 0, 0, 0, 0], [30, 150, 3, 37.5, 60]),
    ([1, 0, 0, 0, 0], [0.000001, 0, 0, 0, 0]),
    # a total that is exactly a whole number
    ([1000, 0, 0, 0, 0], [1, 0, 0, 0, 0]),
    ([1000, 1000, 0, 0, 0], [0.5, 0.5, 0, 0, 0]),
    # one millionth over a whole number, and the finest rate on its own
    ([1000, 0, 0, 0, 0], [1.000001, 0, 0, 0, 0]),
    ([1, 0, 0, 0, 0], [999.999999, 0, 0, 0, 0]),
    # large counts
    ([100_000_000, 100_000_000, 100_000_000, 100_000_000, 100_000_000], [30, 150, 3, 37.5, 60]),
    ([2**53 - 1, 0, 0, 0, 0], [0.000001, 0, 0, 0, 0]),
    # a fractional count keeps its exact value (a request's max_tokens: 990.5): rounding it up first would give 656
    ([16879.5, 990.5, 0, 0, 0], [30, 150, 0, 0, 0]),
    ([10.286260631068732, 2344.5, 0, 0, 0], [30, 150, 0, 0, 0]),
    ([0.4, 0, 0, 0, 0], [3000, 0, 0, 0, 0]),
    ([5e-324, 0, 0, 0, 0], [999.999999, 0, 0, 0, 0]),
    # a total of exactly 579 that the float fold charged as 580 (claude-opus-5-5 rates 40/200/2/50 per 1,000 tokens)
    ([2, 340, 237110, 734, 0], [40, 200, 2, 50, 0]),
    # the rates the old `usertrust init` wrote (dollars per million x 10: 0.07, 0.3 and 0.57 give these): read as 0.7, 3, 5.7
    ([1000000, 1000000, 1000000, 0, 0], [0.07 * 10, 0.3 * 10, 0.57 * 10, 0, 0]),
    ([1, 0, 0, 0, 0], [0.07 * 10, 0, 0, 0, 0]),
]


def build():
    rng = SplitMix64(SEED)
    cases = [case(c, r) for c, r in FIXED]
    for _ in range(RANDOM_CASES):
        cases.append(case(*draw(rng)))
    divergent = []
    tries = 0
    while len(divergent) < DIVERGENT_CASES and tries < SEARCH_LIMIT:
        tries += 1
        counts, rates = draw_round(rng)
        found = case(counts, rates)
        if found["float"] != found["exact"]:
            divergent.append(found)
    if len(divergent) < DIVERGENT_CASES:
        raise SystemExit("could not find enough calls where the float arithmetic differs")
    return {
        "generator": "splitmix64",
        "seed": SEED,
        "order": ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"],
        "cases": cases,
        "divergent": divergent,
    }


def render(vectors):
    """One call per line, so the file reads and diffs as a table."""
    one = lambda c: json.dumps(c, separators=(",", ":"))
    head = {"generator": vectors["generator"], "seed": "0x%016X" % vectors["seed"], "order": vectors["order"]}
    lines = ["{"]
    for k, v in head.items():
        lines.append(f"{json.dumps(k)}:{json.dumps(v)},")
    for name in ("cases", "divergent"):
        lines.append(f'"{name}":[')
        lines.append(",\n".join(one(c) for c in vectors[name]))
        lines.append("]" + ("," if name == "cases" else ""))
    lines.append("}")
    return "\n".join(lines) + "\n"


AGREEMENT_SEED = 0xC0FFEE0000000001
AGREEMENT_CALLS = 100_000


def agreement_digest():
    """sha256 of the first 100,000 calls of the seeded agreement run, one `counts|rate millionths|charge` line each.

    The TypeScript test generates the same calls and pins this figure; so does the proxy's, so the two repositories are
    held to one list of answers without importing each other.
    """
    rng = SplitMix64(AGREEMENT_SEED)
    digest = hashlib.sha256()
    for i in range(AGREEMENT_CALLS):
        counts, rates = draw(rng) if i % 2 == 0 else draw_round(rng)
        units = [int(Decimal(repr(r)) * 10**6) for r in rates]
        line = "%s|%s|%d\n" % (",".join(map(str, counts)), ",".join(map(str, units)), exact_charge(counts, rates))
        digest.update(line.encode())
    return digest.hexdigest()


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "charge-vectors.json")
    if "--digest" in sys.argv:
        print(agreement_digest())
        return 0
    text = render(build())
    if "--check" in sys.argv:
        with open(path, encoding="utf-8") as f:
            on_disk = f.read()
        if on_disk != text:
            sys.stderr.write("charge-vectors.json is not what charge-oracle.py produces\n")
            return 1
        print("charge-vectors.json matches the oracle")
        # The 100,000-call digest the TypeScript test pins must be the one this script computes.
        with open(os.path.join(here, "..", "ledger", "exact.test.ts"), encoding="utf-8") as f:
            pinned = re.search(r'AGREEMENT_SHA256\s*=\s*"([0-9a-f]{64})"', f.read())
        if pinned is None:
            sys.stderr.write("exact.test.ts has no AGREEMENT_SHA256 pin\n")
            return 1
        digest = agreement_digest()
        if pinned.group(1) != digest:
            sys.stderr.write("exact.test.ts pins %s, the oracle computes %s\n" % (pinned.group(1), digest))
            return 1
        print("the pinned agreement digest matches the oracle")
        return 0
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
