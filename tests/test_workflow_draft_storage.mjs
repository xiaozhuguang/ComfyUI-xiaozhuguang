import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../web/lib/xzg_workflow_draft_storage.mjs", import.meta.url), "utf8")
    .replace(/^export /gm, "");

async function storageWithDrafts(physical, database, limit) {
    class Storage {
        get length() { return physical.size; }
        key(index) { return [...physical.keys()][index] ?? null; }
        getItem(key) { return physical.get(key) ?? null; }
        setItem(key, value) {
            const used = [...physical].reduce((sum, [k, v]) => k === key ? sum : sum + k.length + v.length, 0);
            if (used + key.length + value.length > limit) throw new DOMException("Full", "QuotaExceededError");
            physical.set(key, value);
        }
        removeItem(key) { physical.delete(key); }
        clear() { physical.clear(); }
    }
    const db = {
        transaction() {
            const transaction = {};
            const writes = [];
            transaction.objectStore = () => ({
                put(value, key) { writes.push(() => database.set(key, value)); },
                delete(key) { writes.push(() => database.delete(key)); },
                openCursor() {
                    const request = {};
                    const entries = [...database][Symbol.iterator]();
                    function next() {
                        const item = entries.next().value;
                        request.result = item && { key: item[0], value: item[1], continue: next };
                        request.onsuccess();
                    }
                    queueMicrotask(next);
                    return request;
                },
            });
            setImmediate(() => {
                for (const write of writes) write();
                transaction.oncomplete?.();
            });
            return transaction;
        },
    };
    const context = vm.createContext({
        Storage, localStorage: new Storage(), queueMicrotask, console,
        indexedDB: { open() {
            const request = { result: db };
            queueMicrotask(() => request.onsuccess());
            return request;
        } },
        window: { addEventListener() {} },
        document: { addEventListener() {} },
    });
    vm.runInContext(source, context);
    const nativeSet = Storage.prototype.setItem;
    await vm.runInContext("installWorkflowDraftStorage()", context);
    assert.equal(Storage.prototype.setItem, nativeSet);
    return context.localStorage;
}

test("autosave keeps draft index writable by compacting only already committed draft payloads", async () => {
    const previous = "Comfy.Workflow.Draft.v2:personal:previous";
    const current = "Comfy.Workflow.Draft.v2:personal:current";
    const index = "Comfy.Workflow.DraftIndex.v2:personal";
    const oldData = JSON.stringify({ data: "x".repeat(350), updatedAt: 1 });
    const newData = JSON.stringify({ data: JSON.stringify({ extra: { xzg_workflow_media_clipboard: { open: true } } }), updatedAt: 2 });
    const indexData = JSON.stringify({ v: 2, updatedAt: 2, order: ["current"], entries: { current: { path: "test.json" } } });
    const physical = new Map([[previous, oldData], ["unrelated", "x".repeat(120)]]);
    const database = new Map();
    const storage = await storageWithDrafts(physical, database, 660);
    storage.setItem(current, newData);
    storage.setItem(index, indexData);
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(physical.get(previous), '{"__xzgIndexedDBDraft":true}');
    assert.equal(physical.get(current), '{"__xzgIndexedDBDraft":true}');
    assert.equal(physical.get("unrelated"), "x".repeat(120));
    assert.equal(database.get(previous), oldData);
    assert.equal(database.get(current), newData);
    const restored = await storageWithDrafts(physical, database, 660);
    assert.equal(restored.getItem(index), indexData);
    assert.equal(restored.getItem(current), newData);
    assert.equal(restored.getItem(previous), oldData);
});

test("a completely full localStorage can save and restore the draft and its index from IndexedDB", async () => {
    const draft = "Comfy.Workflow.Draft.v2:personal:current";
    const index = "Comfy.Workflow.DraftIndex.v2:personal";
    const unrelated = "x".repeat(191);
    const physical = new Map([["unrelated", unrelated]]);
    const database = new Map();
    const payload = '{"data":"{}","updatedAt":2}';
    const indexData = '{"v":2,"updatedAt":2,"order":["current"],"entries":{"current":{}}}';
    const storage = await storageWithDrafts(physical, database, 200);
    storage.setItem(draft, payload);
    storage.setItem(index, indexData);
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...physical], [["unrelated", unrelated]]);
    assert.equal(database.get(draft), payload);
    assert.equal(database.get(index), indexData);

    const restored = await storageWithDrafts(physical, database, 200);
    assert.equal(restored.getItem(draft), payload);
    assert.equal(restored.getItem(index), indexData);
    assert.ok(Array.from({ length: restored.length }, (_, i) => restored.key(i)).includes(draft));
});
