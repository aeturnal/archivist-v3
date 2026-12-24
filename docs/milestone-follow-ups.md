# Possible follow-ups from the original milestones

This is a backlog of outcomes to consider, not an implementation commitment. The [original 01–08 plans](superpowers/plans/) are historical; their role pipelines, fixed budgets, and storage choices are not requirements for Archivist v3. The core outcomes of 01 and 02 are already in place, as is the [SciFact evaluation workflow](scifact-evaluation.md) that covers much of 08.

| Plan | Outcome worth revisiting |
| --- | --- |
| 03 — Query intelligence | Recover when a first search misses relevant passages, without losing useful hits or blindly adding more searches. Compare against what the agent already does with its bounded search calls. |
| 04 — Ranking | Put more of the useful passages into the evidence the agent actually sees. Test simpler selection changes before adding a reranker. |
| 05 — Synthesis | Let Archivist abstain when search returns hits but none support even a narrow claim. Keep that distinct from no hits, weak but citable evidence, and retrieval failure. Consider clearer partial-answer limitations and one bounded retry for an invalid quote, without requiring separate specialist sessions. |
| 06 — Grounding | Check that a real citation actually supports the claim, not just that the quote exists. Measure unsupported claims first; consider an independent check before publication if it helps. |
| 07 — Document cards | Help users ask about the collection itself: **“What does the corpus contain?”, “What topics are covered?”, “Which documents should I start with?”** A file list tells users what was imported; cards could describe what’s in those documents. Start with this overview use case, not hybrid retrieval. Keep cards linked to active documents and point users to source passages when making factual claims about the contents. |
| 08 — Operations | If users need to understand what happened, start with a deterministic explanation of the last run. Revisit durable history and retention only if there’s a clear need. Use the existing SciFact workflow to measure changes rather than reviving the old evaluation design. |

Documentation follow-up for 01–02: update the layer guides to reflect Docling and the current search limits. Do not restore retired chunking, filename-based replacement, or old tool contracts.
