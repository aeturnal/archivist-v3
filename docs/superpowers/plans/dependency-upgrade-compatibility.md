# Dependency Upgrade Compatibility Implementation Plan

> **For agentic workers:** Use systematic debugging and verify each change against the Windows baseline.

**Goal:** Keep the security upgrades without introducing Windows test regressions.

**Approach:** Adapt Pi tests to supported models and public module exports. Verify LanceDB write-time rejection separately from Archivist read-time verification and test an old index with the new reader.

- [ ] Reproduce and repair Pi runtime/agent-loop fixture failures without relaxing isolation or publication assertions.
- [ ] Preserve malformed-vector coverage at the correct boundary and verify existing-index search.
- [ ] Run the full Windows suite, compare failure names to `00453b7`, rebuild, run CLI health and both audits, and report unresolved failures separately.
