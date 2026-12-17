/**
 * Codex's project-document cap, declared by the codex host contract
 * (`src/provider-contracts/codex.ts`); core composes AGENTS.md from the
 * canonical template with it.
 *
 * `project_doc_max_bytes` is mirrored in the container provider's config.toml
 * writer. Over the cap the shared composer degrades — it drops the largest
 * capability sections, logs what went, and says so in the document — rather
 * than throwing, which would ride `wakeContainer`'s retry contract and dark
 * the group.
 */

// Codex's own default is 32 KiB, but a default Slack install composes about
// 39 KB, and over the cap the composer drops whole sections (#4464).
export const CODEX_PROJECT_DOC_MAX_BYTES = 64 * 1024;
