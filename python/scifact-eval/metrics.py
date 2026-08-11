import json
import math
import sys
from collections.abc import Mapping

import ir_measures


MEASURES = [
    ir_measures.R @ 1,
    ir_measures.R @ 5,
    ir_measures.R @ 10,
    ir_measures.RR @ 10,
    ir_measures.nDCG @ 10,
]


def required_string(row: Mapping, field: str, collection: str, index: int) -> str:
    value = row.get(field)
    if not isinstance(value, str) or not value:
        raise ValueError(f"{collection}[{index}].{field} must be a non-empty string")
    return value


def read_rows(payload: Mapping, name: str) -> list[Mapping]:
    rows = payload.get(name)
    if not isinstance(rows, list):
        raise ValueError(f"{name} must be an array")
    if not all(isinstance(row, Mapping) for row in rows):
        raise ValueError(f"{name} entries must be objects")
    return rows


def calculate_metrics(payload: Mapping) -> dict[str, float]:
    qrel_rows = read_rows(payload, "qrels")
    run_rows = read_rows(payload, "run")

    qrels = [
        ir_measures.Qrel(
            required_string(row, "queryId", "qrels", index),
            required_string(row, "documentId", "qrels", index),
            1,
        )
        for index, row in enumerate(qrel_rows)
    ]
    run = []
    for index, row in enumerate(run_rows):
        rank = row.get("rank")
        if isinstance(rank, bool) or not isinstance(rank, (int, float)) or rank <= 0 or not math.isfinite(rank):
            raise ValueError(f"run[{index}].rank must be a positive finite number")
        run.append(
            ir_measures.ScoredDoc(
                required_string(row, "queryId", "run", index),
                required_string(row, "documentId", "run", index),
                -rank,
            )
        )

    aggregate = ir_measures.calc_aggregate(MEASURES, qrels, run)
    return {
        "recallAt1": aggregate[MEASURES[0]],
        "recallAt5": aggregate[MEASURES[1]],
        "recallAt10": aggregate[MEASURES[2]],
        "mrrAt10": aggregate[MEASURES[3]],
        "ndcgAt10": aggregate[MEASURES[4]],
    }


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as error:
        raise ValueError("stdin must contain one JSON object") from error
    if not isinstance(payload, Mapping):
        raise ValueError("stdin JSON must be an object")

    json.dump(calculate_metrics(payload), sys.stdout)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
