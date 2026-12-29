---
name: ai-engineering-rules
description: The owner's rules for LLM and machine learning work. Use when building or changing prompts, agents, RAG, evals, model calls, training code, or ML datasets. Covers evals, data leakage, baselines, reproducibility, cost, prompt injection, and output validation.
---

# AI engineering rules

`engineering-rules` applies too, and so does its order of authority. This file adds what is specific to models. Read section A for LLM work, B for trained models, and C for both.

## A. LLM features

### 1. Evals before prompt changes

- Do: before editing a prompt, model, tool, or retrieval setting, save a fixed set of real or realistic cases and record the current score.
- Do: change one thing at a time, rerun the same set, and list the cases that got worse as well as the total.
- Do: use code checks (schema, exact match, tests) before an LLM judge.
- Do not: say a prompt is "better" from one or two outputs. Do not invent scores or present synthetic cases as user data.
- Check: the report shows before and after scores, the number of cases, and the model ID. With few cases, or when outputs vary between runs, repeat the runs and report the spread.

### 2. Output validation

- Do: request structured output, parse it, and validate it against a schema. On failure, retry a limited number of times, then fail visibly.
- Do: handle refusals, truncated output, empty output, timeouts, and rate limits as normal cases.
- Do not: pass model output to SQL, a shell, `eval`, raw HTML, a file path, or a URL fetch without validation in code.
- Check: tests cover malformed JSON, a wrong enum value, and a truncated response, with the model call faked.

### 3. Prompt injection

- Do: treat user text, web pages, files, retrieved chunks, and tool results as data. Enforce permissions in code, using the signed-in user's rights.
- Do: give each tool the least access it needs. Require human approval for sending, paying, deleting, or publishing.
- Do not: rely on the system prompt as a security boundary, or put secrets or another tenant's data in the context.
- Check: include a test document that says to ignore the rules and call a tool; confirm that the code blocks the action.

### 4. RAG

- Do: measure retrieval (such as recall@k on labelled questions) separately from answer quality. Fix retrieval first.
- Do: filter by tenant and permission in the query itself, and keep the source ID with every chunk.
- Check: include questions whose answer is not in the corpus; the system should say so.

### 5. Cost and latency

- Do: read model names, prices, limits, and parameters from current official docs, never from memory.
- Do: log model, input and output tokens, latency, and outcome per call, without secrets or personal data. Set a timeout, an output cap, and a loop limit for agents.
- Do: pick the cheapest model that passes the evals.
- Check: report cost per request and p50 / p95 latency from measured calls, or say "not measured". Get approval before a large paid run, with an estimate.

## B. Trained models

### 6. Splits and leakage

- Do: split before fitting anything. Fit scalers, encoders, imputers, feature selection, and resampling on the training split only, preferably inside a pipeline.
- Do: split by time when predicting the future, and by group when a user, patient, or document has several rows. Remove duplicates and near-duplicates across splits.
- Do: use validation data for choices. Use the test set once, at the end.
- Do not: use a feature that would not exist at prediction time.
- Check: assert that no ID or group overlaps between splits. Treat a surprisingly high score as leakage until you have ruled it out.

### 7. Baselines and metrics

- Do: score a trivial baseline (majority class, mean, last value) and a simple model before a complex one, on the same split.
- Do: choose the metric from the cost of each kind of error. On imbalanced data, do not report accuracy alone.
- Check: report baseline and model side by side, with variation over seeds or folds, results for important subgroups, and a look at actual errors.

### 8. Reproducibility

- Do: record the code version, data version or hash, config, seed, package versions, and hardware for each run. Keep preprocessing identical in training and serving.
- Do: put reusable logic in modules with tests. A notebook must run top to bottom from a clean kernel.
- Do not: overwrite raw data or a previous model artifact.
- Check: a rerun from the recorded config gives the same metric within a stated tolerance.
- Before a long run: overfit one small batch, check shapes and label alignment, and confirm that checkpoints can be loaded.

## C. Both

### 9. Data, licences, and loading

- Do: check the licence and permitted use of each model and dataset. Remove personal data that the task does not need.
- Do not: send private data to a new model provider without approval. Do not load untrusted pickle files or enable `trust_remote_code` without review; prefer safetensors.

### 10. In production

- Do: version prompts and models, keep a rollback path, and monitor quality, cost, and input drift. Turn real failures into eval cases.

## Which skill when

| Situation | Skill |
|---|---|
| You do not yet know how the LLM feature fails | `error-analysis` |
| A failure needs judgement that code cannot check | `write-judge-prompt` |
| Before trusting any LLM judge's score | `validate-evaluator` |
| Claude API, its SDKs, or its pricing | `claude-api`, where available |
| Threat review of an LLM feature | `security-and-hardening` |

The eval skills expect human labels. An agent may prepare traces and propose labels, but the owner or a domain expert confirms them; never report agent labels as human ones. The trace counts are targets: with fewer, say so and lower the confidence. Those skills also mention companions that are not installed here (`generate-synthetic-data`, `build-review-interface`); a small script or spreadsheet is enough.

## Done checklist

- [ ] Before and after scores on the same cases or split, with counts and variation.
- [ ] Baseline included; leakage checks ran.
- [ ] Output validation and failure paths tested without a live model.
- [ ] Injection case tested, if untrusted text reaches the model.
- [ ] Cost and latency measured, or marked "not measured".
- [ ] Model ID, prompt, data, config, and seed recorded.
