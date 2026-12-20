# SciFact evaluation

## SciFact retrieval evaluation

```sh
npm run scifact-eval:sync
npm run eval:scifact:setup -- --source <scifact-root> --home <eval-home>
npm run eval:scifact:setup -- --source <scifact-root> --home <eval-home> --confirm-provider-cost
npm run eval:scifact:retrieval -- --source <scifact-root> --home <eval-home> --split smoke --output <new-retrieval-output-dir> --confirm-provider-cost
npm run eval:scifact:reasoning -- --source <scifact-root> --home <eval-home> --retrieval <retrieval-output-dir> --split smoke --output <reasoning-output-dir> --confirm-provider-cost
```

SciFact evaluation commands are supported only from a development/source checkout, not from the packed npm installation.

Every evaluation run requires an explicit dedicated evaluation home, and every retrieval or reasoning run requires an explicit `smoke`, `train`, or `dev` split; no split is selected by default. Do not treat `train` or `dev` as automatically approved. No-evidence claims are excluded from retrieval metrics. Real setup or evaluation spends embedding-provider credits.

### SciFact end-to-end evaluation

```sh
npm run eval:scifact:e2e -- --source <scifact-root> --home <dedicated-eval-home> --split train --output <new-or-resumable-output-dir>
npm run eval:scifact:e2e -- --source <scifact-root> --home <dedicated-eval-home> --split train --output <new-or-resumable-output-dir> --confirm-provider-cost
```

This command is source-checkout-only and accepts only explicit `--source`, `--home`, `--split train`, and `--output` flags. The unconfirmed command prints one bounded JSON preview and creates neither output nor provider/embedding work. A confirmed run may make at most 75 searches and 25 conversational judgments; `--confirm-provider-cost` is the explicit approval for paid provider use. Temporarily place the required isolated embedding and conversational credentials in the dedicated evaluation home only for this external operation, then remove them after the final run.

A confirmed interrupted run resumes from its checkpoint when all inputs and the output directory match. Final output contains only `run.jsonl` and `metrics.json`. Normal Archivist policy and query behavior do not change. There is no permanent report command: after one baseline run, create any optional Markdown review outside the checkout with a disposable local script that reads those two artifacts.

### SciFact reasoning evaluation

Reasoning evaluation is source-checkout-only. It uses the configured conversational model in the dedicated evaluation home's isolated Pi settings; it has no model flags. Run the command above only after setup and retrieval for the same explicit split. The smoke run makes up to 15 no-evidence embeddings and 50 conversational judgments. `--confirm-provider-cost` is the one explicit approval for both costs; without it, the command prints a bounded preview and makes no provider call.

The evaluation home needs isolated embedding and conversational credentials: the embedding credential is the literal OpenAI API key, while the selected conversational provider needs its own credential. A confirmed interrupted run resumes from its checkpoint when re-run with the same output directory and inputs. Its final public files are `run.jsonl`, containing only public citation quotes, judgments, and explanations, and `metrics.json`, containing aggregate metrics and model/run identity. After the last approved run, manually remove any copied evaluation credentials from the dedicated evaluation home.
