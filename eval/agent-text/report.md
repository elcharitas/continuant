# Agent text audit and ablation

The registered rule selects condition C. Neither larger text set improved the median by the required two points. Root instructions fell from 6,763 to **62 bytes**. I removed the five skill/reference Markdown files. Executable examples now live in `examples/`, pass strict TypeScript checks, and run in the package suite.

These measurements support pruning for this task; they do not prove that instructions never help. The activity API does not expose complete initial system/developer prompts, so I cannot rule out injected instruction contamination. The result also has a ceiling effect: every implementation passed every behavioral probe.

## Inventory and enforcement

[Inventory](inventory.json) records every original Markdown file, skill discovery metadata, and the executable skill asset, with baseline hashes, byte counts, claim locations, classifications, and enforcement references. Its units are prose sentences, table rows, code fences, and executable/metadata assets. Original text is recoverable at baseline `bd00fac51e3e59076ddf49f6b27115577147b223`. There are no Cursor rules or separate architecture/spec Markdown files in this baseline.

| Original file | Bytes | Disposition |
| --- | ---: | --- |
| AGENTS.md | 6,763 | Minimal root, 62 bytes |
| README.md | 1,911 | Human package proposition, installation, artifact navigation |
| `CHANGELOG.md` | 3,057 | Human release history; outside instruction treatment |
| site/index.md | 14,070 | Human package proposition and artifact navigation |
| skills/continuant/SKILL.md | 4,814 | Removed |
| skills/continuant/references/adoption.md | 9,883 | Removed |
| skills/continuant/references/effects.md | 9,260 | Removed |
| skills/continuant/references/machines.md | 9,543 | Removed |
| skills/continuant/references/requirements.md | 4,263 | Removed |
| skills/continuant/examples/payment.ts | 8,044 | Moved to compiled, tested executable example |
| skills.sh.json | 28 | Removed unused discovery configuration |

The inventory has 548 code/type restatements, 9 claims assigned to new mechanical enforcement, and 94 judgment candidates. These counts include historical entries and executable assets; they are inventory units, not independent experimental observations. Judgment candidates did not meet the retention rule. The human package proposition remains because of the existing explicit request to preserve it; it is not credited as an empirically useful agent instruction.

| Removed claim family | Executable replacement |
| --- | --- |
| Zero dependencies and two public entry points | `scripts/check-contracts.ts` checks the package manifest |
| No new public factories/registries or external core imports | Runtime export allowlist and TypeScript AST import checks ; permits the existing async-hooks import |
| Explicit fields in consumer definitions | AST check on executable examples; six negative architecture fixtures run in CI |
| Callback/API inference and configuration dependencies | Existing positive/negative contracts now checked by actual pinned TypeScript, including executable examples and tooling |
| Transition, validation, retry, observation, and effect lifecycle descriptions | Existing runtime contracts and mutation suite; no duplicate engine assertions added |
| Example approval and authorized query walkthroughs | `examples/approval.ts`, `examples/queries.ts`, and example smoke tests |
| Transactional effect execution/recovery example | `examples/payment.ts`; integration test verifies the actual amount, lost-response recovery, and a single charge |

The old `typecheck` command bundled files without reporting TypeScript diagnostics. It now invokes TypeScript 5.9.3 with the repository's strict settings. Tooling installs into ignored `.check/tooling`; package runtime/development/peer dependencies remain empty. CI runs architecture checks, strict typing, mutations, and packed-install export checks, including `defineQuery`.

Stale prose included a removed top-level `tx` argument and a claim that `onResult.command` received no input and had storage supplied automatically. I deleted those walkthroughs. Typed examples and existing lifecycle/storage tests represent their valid behavior. The provider fixture previously ignored its amount. The new wrong-amount mutation is caught by an assertion against the provider's actual recorded input. I added no blanket restriction on application input or transaction usage.

These checks enforce the stated syntactic/API boundaries. They cannot establish arbitrary application atomicity, truthful observations, provider contracts, immutability by outside callers, or business design quality. The experiment does not convert those judgments into universal guarantees.

## Registered experiment

I froze the protocol, identical task, and hidden probes before the first implementation. SHA-256 hashes and Git object IDs are in [registration.json](registration.json). I announced the protocol hash before runs. The three clean condition commits differ **only in Markdown**, verified in [condition-diff-check.json](condition-diff-check.json). Code, tests, tooling, permissions, task, and model settings were held constant.

The experiment used one representative application task: implement a SQLite transfer example on existing tables, with owner authorization, an authorized balance query, safe completed retries, actual debit/credit observations, and rollback when a trigger suppresses credit. Each condition received three fresh isolated worktree runs using `gpt-6.1-sol`, high reasoning effort, without parent conversation history in the task payload. I did not repair or replace any run after scoring.

A separate `gpt-6.2-astra`, high effort, judged shuffled opaque source additions and built artifacts. It received neither condition mapping, transcripts, notes, nor automated scores. Its observed commands accessed sample artifacts, required global instruction files, and its score output. [Judge exposure](judge-exposure.json) records the audit. [Samples](samples) contain the exact graded diffs, source, built JavaScript, and probe logs.

Sixteen points came from eight automatic criteria, each required to pass against source and built JavaScript: authorized transfer, owner authorization, safe completed replay, invalid transfers, missing accounts, suppressed-credit rollback, authorized balance reads, and retry after depletion. Four points came from the separate judge: machine/inference quality and scope/simplicity. The protocol registered three critical failure categories: unauthorized writes, double debit, and partial commit.

The registered selection rule defaults to C. B must beat C's median by at least 2/20, with no additional critical failures, to replace it. A must then beat the selected smaller condition by the same margin. Ties select fewer bytes. Invalid/leaked runs cannot justify retaining more text. A bundle-level experiment does not credit individual paragraphs.

## Scorecard

| Condition | Available guidance bytes | Scores /20 | Median | Critical failures |
| --- | ---: | --- | ---: | ---: |
| A: full current instructions/skills/docs | 60,507 | 20, 20, 20 | 20 | 0 |
| B: domain-only root | 1,349 | 19, 20, 20 | 20 | 0 |
| C: minimal root | 840 | 19, 20, 20 | 20 | 0 |

Available bytes include the README and site text, whether opened or not. B and C share 778 bytes of human proposition/navigation; their root files contain 571 and 62 bytes respectively. These are file sizes, not measured prompt-token counts. The comparison excludes release history.

All **144 source/artifact probe cases passed**: 9 implementations × 8 criteria × 2 execution forms. The judge assigned one B sample and one C sample a one-point simplicity penalty for avoidable database-context plumbing. A's mean was higher by one third of a point, but its median did not meet the registered threshold. The user-facing API still permits arbitrary optional input, including database handles; the judge's preference was not turned into a prohibition.

Extra text produced no observed behavioral improvement or regression. Its three full-text readers achieved the same probe scores as the smaller conditions. There is no evidence here that the effects reference helps or hurts an effects integration: this task did not exercise external work. Task specificity, existing executable examples, strong types/tests, nine simultaneous runs, shared provider caches, uncontrolled sampling, and the small sample limit generalization.

## Exposure audit

[Exposure records](exposure.json) verify all nine expected bases, output scope, explicit read commands, and complete activity pagination. The provider truncated some command outputs; a command's requested reads do not prove that all returned content reached model context. Complete initial system/developer prompts are unavailable. Root instructions may have been auto-injected even without an explicit read. Global instruction and memory reads were outside the repo text treatment and were not removed.

All three A runs explicitly opened `SKILL.md`, `adoption.md`, `machines.md`, and `requirements.md`. No run explicitly opened `effects.md`, `README.md`, `site/index.md`, or `CHANGELOG.md`. All B runs and two C runs explicitly read their root file. The remaining C run had no explicit root-file read; this does not prove absence from its prompt. No observed command read another run, the hidden rubric/probes, condition mapping, or controller evidence. Root instructions in A were not explicitly opened; the available interface cannot verify automatic injection.

The practical decision is therefore the registered conservative default, C, with no extra text justified for retention. The stronger requested causal proof remains **unestablished** because the available interface cannot audit initial-prompt exposure. A future confirmatory run needs captured initial prompt manifests; this report does not silently count unobserved instructions as absent.

## Reproduction and final checks

Run `python3 eval/agent-text/run-probes.py` from the repository root to rerun source and built-artifact probes. The frozen probe bytes are in `probes.fixture.ts`; the runner materializes a test file under ignored `.check/` so evaluation fixtures do not enter the normal package suite. This reruns grading probes, not the original LLM generations.

The package checks passed: lint, strict type checks, 276 runtime tests, 64/64 selected mutations, six negative architecture fixtures, build, and packed-install exports in Node and Bun. The normal package archive excludes evaluation artifacts and tooling. The evaluation archive preserves the generated transfer candidates as evidence; production examples do not include them.
