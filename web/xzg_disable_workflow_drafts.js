import { installWorkflowDraftStorage } from "./lib/xzg_workflow_draft_storage.mjs?v=20261213-local";

// Keep the filename to replace the earlier disable-persistence workaround.
const ready = installWorkflowDraftStorage().catch(error => {
    console.error("[XZG] Could not initialize workflow draft storage", error);
    return false;
});
await ready;
if (globalThis.__xzgWorkflowDraftStorageNeedsReload) {
    location.reload();
}
