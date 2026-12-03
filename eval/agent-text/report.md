# Agent text audit: pruning decision withdrawn

**The pruning decision is withdrawn.** The experiment did not establish which instructions deserve retention. I restored the repository documentation and Continuant skill. The scorecard preserves historical observations; it selects no winning instruction set.

## What was wrong

- The inventory used heuristic classifications and generic enforcement references. It was not a verified claim-by-claim audit. Its counts do not establish that the prose restates code or that a particular check replaces each claim.
- The activity API did not expose complete initial system/developer prompts. The experiment therefore could not verify its required prompt-exposure controls or exclude instruction leakage.
- Condition C still contained the README, site text, release history, source comments, and global instructions. It was not the requested literal zero-extra-doc condition.
- One detailed transfer task could not establish the value of guidance about effects, background jobs, recovery, or other untested integration work. All behavioral probes passed, leaving a ceiling effect.
- Public documentation serves human readers. A maintenance-agent benchmark cannot justify deleting a public page or treating its lack of explicit reads as evidence that the page has no value.
- The original report acknowledged limitations but still applied the prune rule and deleted guidance. Those limitations invalidate that decision; they are not a justification for selecting the smallest set.

The nine implementations and their recorded scores remain genuine exploratory observations. They do not support the previous retention/deletion conclusion. The registered protocol and task remain unchanged so the archive records what the experiment attempted, rather than a revised success criterion.

## Restoration

The pre-audit commit `bd00fac51e3e59076ddf49f6b27115577147b223` supplied the restored root instructions, README, public documentation, skill, references, discovery configuration, and skill example. The package again includes `skills` in its published files.

I corrected two stale API descriptions during restoration: the adoption example no longer passes a removed top-level `tx` argument, and the effect reference/public page describe `onResult.command({ input, operation, outcome })` returning a complete command. The content otherwise retains its pre-audit scope and structure.

The payment example remains at its original skill path. `examples/payment.ts` delegates to that implementation rather than maintaining a second copy. The provider fixture records the actual charge input, and the integration test verifies amount, recovery, and a single provider charge. The matching wrong-amount mutation remains.

## Separate review of executable checks

| Check | Decision and boundary |
| --- | --- |
| Actual TypeScript compilation | Keep. Check source, type contracts, examples, skill code, and tooling under strict settings. Tooling verifies its two pinned package versions in the ignored cache. |
| Package dependency and entry-point checks | Keep. Enforce existing dependency policy and the two package entry points. These checks do not freeze all public API symbols. |
| Frozen runtime export allowlist | Remove. It encoded the present export list rather than the intended design boundary. |
| Static core imports/re-exports | Keep the narrow syntactic check. Permit relative imports and Node built-ins; reject third-party static core imports. This is not complete dependency analysis. |
| Dynamic-import constant-name scan | Remove. A file-wide name map did not resolve lexical bindings and could accept or reject the wrong import. |
| Explicit example definition fields | Keep for the repository's examples and skill code. It is not a restriction on consumers' application code. |
| Negative architecture fixtures | Keep the four fixtures corresponding to retained checks. They do not prove broader architectural guarantees. |
| Compiled approval/query examples and payment regression | Keep. These executable checks protect concrete behavior without replacing the human documentation. |
| Packed-install checks | Keep. Verify the existing public factories, including `defineQuery`, in Node and Bun. |

No production runtime API or machine/effect execution code changed in this correction. Checks cannot establish arbitrary application atomicity, truthful observations, provider behavior, or design quality.

## Evidence status

- [inventory.json](inventory.json): heuristic draft with original file byte sizes and hashes, claim excerpts, proposed classifications, and historical proposed actions. It needs manual verification before any use as an audit result.
- [protocol.json](protocol.json), [registration.json](registration.json), and [task.txt](task.txt): original frozen experiment design, hashes, and task.
- [condition-diff-check.json](condition-diff-check.json): historical condition commits differ only in Markdown. That fact does not establish initial prompt isolation.
- [exposure.json](exposure.json): observed explicit read commands and known visibility limitations. It cannot verify the complete initial prompts or infer absence of context from absence of a read command.
- [samples](samples), [probe-scores.json](probe-scores.json), and [judge-scores.json](judge-scores.json): generated implementations, source/built probe results, and separate-model scores. They remain evidence about those implementations, not evidence for deleting untested guidance.
- [scorecard.json](scorecard.json): historical scores with the pruning decision withdrawn and selection set to null.

The replay command `python3 eval/agent-text/run-probes.py` reruns the archived implementation probes only. It does not rerun model generations, verify initial prompt isolation, or complete the requested instruction ablation.
