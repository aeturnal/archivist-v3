# Cross-platform file storage

## Goal

Keep managed Markdown and text copies as ordinary files that humans can browse outside Archivist. Keep answers grounded in evidence issued by corpus search. Support native Windows and Linux with one import and recovery workflow; isolate OS-specific operations where necessary.

## Approaches

- **Selected: keep the filesystem backend.** SQLite tracks imports and active versions, and LanceDB remains the search index. Keep filename presentation separate from version identity. Reuse existing verification and recovery where possible.
- **Store document bytes in SQLite:** the trial worked, but it does not satisfy the requirement for browsable saved copies. Do not adopt it as the default.
- **Separate Windows and Linux backends:** would duplicate lifecycle behavior. Prefer shared code with a narrow platform-specific publishing step only if the platform needs one.

## First milestone: file publication and recovery

Work on a separate branch from the pinned Pi 0.84.1 baseline. Start with disposable corpora and the existing replacement workflow so filesystem failures can be diagnosed separately from document identity changes.

Preserve file identity and path checks, no-overwrite publication, file flushing, and verification before activation. Keep the Linux directory flush. On Windows, identify and test a supported publishing method; do not silently ignore a failed flush or claim equivalent power-loss durability from process-stop testing. If a managed copy is missing or damaged after reopening, do not issue evidence for it from the remaining index. Profile repair that cannot be performed safely must not reset the current index first.

Test with the real Docling worker and fake embeddings on native Windows and Debian WSL, using only disposable data. Check successful import and reopen. Stop the process before indexing completes and verify that the old copy stays readable and searchable; separately stop after indexing, before activation, and verify startup can finish an intact replacement without a provider call. Preserve the existing bounded recovery and cleanup behavior. Managed copies are for humans to read or copy, not edit in place. Document any limits of the Windows persistence method before making it the default.

## Follow-on: names and explicit replacement

Allow distinct content to share a display filename; skip byte-identical imports only after verifying the active managed copy and index. This deliberately supersedes the normalized-basename replacement rule in the original design (§9.3). A matching filename never authorizes replacement. Target replacement by the current citation ID and require explicit confirmation; if the active version has changed, require a fresh choice and confirmation. Verify SciFact setup still rejects unexpected or conflicting documents.

Every import batch has one label: use the supplied label, or generate `Import <UTC timestamp>` and append a suffix if needed to keep generated labels unique. Store the label with each newly imported version and show it alongside its filename and current citation ID in `list_documents`. A replacement gets its new batch's label; skipped documents keep their existing metadata. Never derive labels from paths. Labels are not identifiers or folder names. Keep recognizable filenames in stable managed folders using safe, portable names. Test with two distinct `Notes.md` inputs and replace one without affecting the other.

Keep the previous version searchable until the replacement is verified and active. Retain existing cleanup and citation behavior: no full version history and no reservation of retired IDs. Do not add an agent-facing raw-file tool or reveal managed paths. General-purpose agent tool access is unchanged; this is not a filesystem sandbox.

## Handoff and sequencing

- **Ready for planning/execution review:** [File publication and recovery plan](../plans/2026-12-20-file-publication-recovery.md). Start with the Windows persistence investigation. A killed-process test is not a power-loss test. If the required Windows guarantee cannot be established, report the limitation before editing product code.
- **Agreed follow-on, not part of that plan:** Implement batch labels, distinct documents with the same display filename, and explicit replacement by current citation ID. The requirements are in the section above; write a separate implementation plan before coding this work. Keep the schema and tool request shape open until that planning pass.
- **Prior trial, not the implementation base:** `trial/windows-linux-storage` contains the SQLite document-byte experiment. It passed import and recovery tests and a live Windows smoke test, but it does not meet the browsable-file requirement. Start new file-storage work from the Pi 0.84.1 filesystem baseline, not by promoting that trial.

## Out of scope

Existing-corpus migration, macOS, the Pi upgrade, paid provider tests, and any changes to the installed build or SQLite demo.
