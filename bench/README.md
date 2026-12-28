# ReceiptBench CLI

Test vision models on receipts from the command line, score every reply against a checked answer, and rank the models on accuracy, speed and cost.

It is a plain Node program with no dependencies: no `npm install`, no container, no browser. One trial is one HTTP request plus scoring, so there is nothing to sandbox, and a container start would only blur the timings.

## Quick start

Needs Node 20.19+ or 22.12+.

```bash
# Free: made-up results, to see how it works
npm run bench -- run --adapter mock

# What would the real comparison cost? Needs no key.
npm run bench -- run --dry-run

# Are the models in models.json still on OpenRouter? Free, needs no key.
npm run bench -- models --check
```

For real runs, put a key with a low spend limit in `.env.local` (see `.env.example`) or in the environment as `OPENROUTER_API_KEY`:

```bash
# One cheap request first
npm run bench -- run -m google/gemini-3.1-flash-lite -l 1 -k 1

# Every model in models.json, 12 receipts, 3 attempts each
npm run bench -- run --job-name first-comparison
```

A paid run prints its likely and highest cost and asks before it starts. Without a terminal it needs `--yes`. `--max-cost` (default $1.00) stops the job before it would pass the cap; `resume` picks it up again.

## Commands

| Command | What it does |
| --- | --- |
| `run` | Run models over a dataset and rank them |
| `resume <job>` | Finish a job that stopped early; `--retry-errors` repeats failed trials |
| `report <job>` | Print a saved ranking; `--sort accuracy\|exact\|latency\|cost`, `--format table\|md\|csv\|json`, `--out file` |
| `show <job>` | What each trial got wrong; narrow with `-m model` and `-t receipt` |
| `compare <jobA> <jobB>` | Two saved jobs side by side |
| `check [dataset]` | Validate a dataset; run it after adding receipts |
| `models` | List `models.json`; `--check` compares it with OpenRouter's public list |

`npm run bench -- <command> --help` lists every flag. Exit codes: 0 ok, 1 failure, 2 wrong usage or not confirmed, 3 stopped early and resumable, 130 interrupted.

### Reasoning effort

Reasoning models can spend seconds and most of the token limit thinking. The effort is part of the model's name in a run, so you can compare settings:

```bash
npm run bench -- run -m meta/muse-ember-1.1@minimal,meta/muse-ember-1.1@low,meta/muse-ember-1.1@default
```

`@default` sends no effort, which is what an app gets when it doesn't set one. Without `@`, the effort in `models.json` applies.

### Behind a proxy

Node's `fetch` ignores `HTTPS_PROXY` unless you set `NODE_USE_ENV_PROXY=1` (Node 22.21+ or 24+).

## Reading the ranking

- **accuracy**: weighted share of fields read correctly, with a 95% interval. Receipts are resampled, not attempts, because three attempts at one receipt are not three receipts. When the top intervals overlap, the report says it is too close to call.
- **exact**: share of trials where splitting the bill would come out right: every item's price and quantity, tax, tip and total, nothing missing or invented, and no prices swapped between items. For a bill-splitting app this is the number to watch.
- **p50, p95, mean±sd**: seconds from sending the request to the full reply, network included. p95 is the slow case a user notices.
- **$/1k**: dollars per 1,000 receipts, from the cost OpenRouter reports.
- **failed**: errors, timeouts and unusable replies. They count as 0 accuracy, so a model can't look good by failing on the hard ones.
- **\***: no other model in the job is at least as accurate, fast and cheap, and better on one of them.

Trials are spread so that every model meets the same time of day. They run four at a time by default; use `-n 1` for the cleanest timings.

### Weights

| Items | Total | Tax | Subtotal | Tip | Merchant | Date | Place |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 45% | 20% | 10% | 5% | 5% | 5% | 5% | 5% |

Only fields printed on the receipt count, and the rest are scaled up. Amounts must match to the cent. Items are matched one to one whatever their order: half for the line price, 0.2 for the quantity, 0.3 for the name. Two "Beer 7.00" lines and one "2 Beer 14.00" are the same thing. An invented tip counts as wrong.

This is a different metric from the browser app's `calculateAccuracy`, so don't compare numbers between the two.

## Datasets

`datasets/starter` has 12 made-up receipts: counts, automatic and handwritten tips, modifiers, a discount, a 29-line grocery bill, faded print, a tilted photo, a crumpled one and a German bill. `scripts/make-receipts.py` (Python and Pillow) generates them. Made-up receipts are easier than real photos, so use the starter set to rule models out, and your own photos to decide.

```
datasets/<name>/
  dataset.json            name, version, description, license
  <receipt-id>/
    task.json             id, description, tags, image
    receipt.jpg
    expected.json         the checked answer
```

```json
{
  "merchant": "Corner Cafe",
  "location": "12 Example St, Springfield, IL 62701",
  "zip": "62701", "city": "Springfield", "state": "IL",
  "date": "2025-03-09",
  "items": [{ "item": "Iced Tea", "price": 7.00, "quantity": 2, "unit_price": 3.50 }],
  "summary": { "subtotal": 7.00, "tax": 0.56, "total": 7.56 }
}
```

`price` is the line total. Leave out what is not printed. If the sums don't add up for a good reason, such as a discount, say why in `"sumNote"` in `task.json`.

**Real receipts are personal data.** Keep them in `datasets/private/`, which git ignores, or anywhere else on disk with `-d path/to/dataset`. Every run sends the images to OpenRouter and the model's provider.

## Prompts

The default is `prompts/bill-split-v1.txt`. To test with the prompt your app uses, save it in `prompts/private/` (ignored by git) and pass `--prompt prompts/private/mine.txt`. Any prompt works as long as it asks for the JSON shape above. `compare` warns when two jobs used different prompts or datasets.

## What a job saves

```
jobs/<job>/
  config.json             models, prompt, settings, dataset fingerprint; never the key
  result.json, report.md  the ranking
  <receipt>__<model>__<n>/
    result.json           score, mismatches, latency, tokens, cost
    response.txt          the model's reply
```

`jobs/` is ignored by git. Replies repeat what is on the receipt, so treat them like the receipts.

## Design

The ideas of a folder per task, jobs made of trials, resuming, and an oracle that proves the dataset is sound come from [Harbor](https://github.com/harbor-framework/harbor). The code doesn't use Harbor: it runs agents in containers, and this needs neither.

Tests: `npm test`. They call no model; the OpenRouter client is tested against a local server.
