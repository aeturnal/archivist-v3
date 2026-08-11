import json
from pathlib import Path
import subprocess
import sys
import unittest


class MetricsAdapterTests(unittest.TestCase):
    def test_aggregates_two_ranked_queries(self):
        request = {
            "qrels": [
                {"queryId": "1", "documentId": "10"},
                {"queryId": "2", "documentId": "20"},
            ],
            "run": [
                {"queryId": "1", "documentId": "10", "rank": 1},
                {"queryId": "2", "documentId": "30", "rank": 1},
                {"queryId": "2", "documentId": "20", "rank": 2},
            ],
        }
        completed = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("metrics.py"))],
            input=json.dumps(request),
            capture_output=True,
            check=False,
            text=True,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)

        result = json.loads(completed.stdout)

        self.assertEqual(result["recallAt1"], 0.5)
        self.assertEqual(result["recallAt5"], 1.0)
        self.assertEqual(result["recallAt10"], 1.0)
        self.assertAlmostEqual(result["mrrAt10"], 0.75)
        self.assertAlmostEqual(result["ndcgAt10"], 0.8154648767857288)


if __name__ == "__main__":
    unittest.main()
