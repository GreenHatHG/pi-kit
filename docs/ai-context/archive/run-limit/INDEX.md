# Run-limit historical documents

Historical reference only. The [current package README](../../../../packages/run-limit/README.md) and [current handover](../../handovers/run-limit/20261213-comment-cleanup-knowledge-map.md) take priority over these originals.

These files preserve original bytes and basenames, with source directories flattened here:

| Archived file | Original source path |
| --- | --- |
| [20261102-run-limit-overrun-steer-plugin.md](20261102-run-limit-overrun-steer-plugin.md) | `/Users/jooooody/Projects/pi-extension-run-limit/docs/ai-context/handovers/20261102-run-limit-overrun-steer-plugin.md` |
| [20261102-agent-overthinking-harness-mitigation-patterns.md](20261102-agent-overthinking-harness-mitigation-patterns.md) | `/Users/jooooody/Projects/pi-extension-run-limit/docs/ai-context/handovers/20261102-agent-overthinking-harness-mitigation-patterns.md` |
| [20261210-repeated-identical-tool-call-breaker.md](20261210-repeated-identical-tool-call-breaker.md) | `/Users/jooooody/Projects/pi-extension-run-limit/docs/ai-context/handovers/20261210-repeated-identical-tool-call-breaker.md` |
| [work_ms.md](work_ms.md) | `/Users/jooooody/Projects/pi-extension-run-limit/docs/human/work_ms.md` |

Old paths, commands, references, and hard constraints are not guaranteed current. In particular, the old 10-second stall cutoff, 20-minute default, once-per-exchange fuse, and no-timer instructions are historical; current guidance describes 60 seconds, 30 minutes, at most two fuse fires, and open-tool accounting. The originals also contain conflicting delivery-era notes; current guidance requires delivery after `agent_settled`.

Historical test results, incident evidence, research claims, and environment behavior are preserved as recorded, without fresh verification. This archive adds no new runtime verification claims.
