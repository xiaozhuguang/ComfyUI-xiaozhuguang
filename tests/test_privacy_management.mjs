import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../web/xzg_node_tools.js', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '');
const cipher = ch => 'gAAAAAB' + ch.repeat(120);

for (const mode of [true, false]) {
    for (const outcome of ['ok', 'mismatch', 'concurrent', 'invalid']) {
        test(`no_machine_bind=${mode}, ${outcome}`, async () => {
            const row = {
                pwd: 'test-only',
                widget: { value: cipher('a') },
                node: { properties: { hiddenJson: cipher('a') }, widgets_values_named: {} },
            };
            const requests = [];
            const ctx = vm.createContext({
                app: {}, window: { addEventListener() {} }, console: { log() {}, error() {} },
                setTimeout: fn => fn(),
                async fetch(url, opts) {
                    requests.push(opts);
                    if (url.endsWith('/updateauth')) {
                        return { json: () => ({ success: true,
                            new_execEncryptText: outcome === 'invalid' ? '' : cipher('b') }) };
                    }
                    if (outcome === 'concurrent') row.widget.value = cipher('c');
                    return { json: () => ({ success: true,
                        no_machine_bind: outcome === 'mismatch' ? !mode : mode }) };
                },
            });
            vm.runInContext(source, ctx);
            ctx.toast = () => {};
            const result = await ctx.updateNode(row, { no_machine_bind: mode }, { silent: true });
            assert.equal(Boolean(result), outcome === 'ok');
            const expected = outcome === 'ok' ? cipher('b') : cipher('a');
            assert.equal(row.node.properties.hiddenJson, expected);
            assert.equal(row.widget.value, outcome === 'concurrent' ? cipher('c') : expected);
            if (result) assert.equal(row.node.widgets_values_named.hiddenJson, expected);
            assert.ok(requests.length);
            for (const req of requests) {
                assert.equal(req.mode, 'same-origin');
                assert.equal(req.redirect, 'error');
                assert.equal(req.cache, 'no-store');
            }
        });
    }
}
