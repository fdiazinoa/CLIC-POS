import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React, { useSyncExternalStore } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { createInventoryPresentationPicker } from '../components/InventoryPresentationDialogHost';
import type { Product } from '../types';

const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('POSInterface.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const code = new Map<string, ts.Node>();
function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        code.set(node.name.text, node.initializer);
    }
    if (ts.isFunctionDeclaration(node) && node.name) code.set(node.name.text, node);
    ts.forEachChild(node, visit);
}
visit(ast);

function run<T>(program: string, bindings: Record<string, unknown>): T {
    const { outputText } = ts.transpileModule(program, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
    return new Function(...Object.keys(bindings), outputText)(...Object.values(bindings));
}

function expression(name: string) {
    const node = code.get(name);
    assert.ok(node, name);
    return node.getText(ast);
}

test('desktop supermarket dispatches live SKU or name search and other layouts keep the debounced query', () => {
    const program = `const liveCatalogSearchQuery = ${expression('liveCatalogSearchQuery')};
        return [liveCatalogSearchQuery, ${expression('nativeCatalogSearchQuery')}, ${expression('presentationSearchPending')}];`;
    for (const searchTerm of ['AGUA', '42424 ']) {
        const bindings = { searchTerm, catalogSearchQuery: 'AG', usesSupermarketLayout: true };
        assert.deepEqual(run(program, bindings), [searchTerm, searchTerm.trim(), true]);
        assert.deepEqual(run(program, { ...bindings, usesSupermarketLayout: false }), ['AG', 'AG', false]);
    }
    assert.match(source, /v3Operational\.search\(nativeCatalogSearchQuery,/);
    assert.match(source, /normalizeSearchToken\(liveCatalogSearchQuery\)/);
});

test('dropdown renders before presentation hydration and hides for both selectors', () => {
    const component = run<React.ComponentType<{ picker: ReturnType<typeof createInventoryPresentationPicker>; children: React.ReactNode }>>(
        `${expression('RetailSearchDropdown')}\nreturn RetailSearchDropdown;`, { useSyncExternalStore });
    const picker = createInventoryPresentationPicker();
    const render = () => renderToStaticMarkup(React.createElement(component, { picker, children: 'Agua' }));
    assert.equal(render(), 'Agua');
    picker.set({ id: 'agua', name: 'Agua' } as Product);
    assert.equal(render(), '');
    picker.set(null);
    assert.equal(render(), 'Agua');
    assert.match(source, /SEARCH RESULTS DROPDOWN \*\/}[\s\S]*?searchTerm && !formatSelection && filteredProducts\.length > 0 && \(\s*<RetailSearchDropdown picker=\{presentationPicker\}>/);
});

test('previews require the same result group, presentation scope and preparation', () => {
    const snapshot = {};
    const preparation = {};
    const preview = { key: 'water|juice', scope: 'terminal-a', preparation, snapshot };
    const runPreview = (patch = {}) => run(`return ${expression('matchingRetailPreview')};`, {
        retailPreviewKey: preview.key, presentationSearchScope: preview.scope, retailPreview: preview,
        presentationPreparationRef: { current: preparation }, ...patch,
    });
    assert.strictEqual(runPreview(), snapshot);
    assert.equal(runPreview({ retailPreviewKey: 'beer' }), null);
    assert.equal(runPreview({ presentationSearchScope: 'terminal-b' }), null);
    assert.equal(runPreview({ presentationPreparationRef: { current: {} } }), null);
});

test('authoritative selection after unprepared search retains late known format and ignores retired selections', async () => {
    const handler = code.get('handleProductClick');
    assert.ok(handler && ts.isCallExpression(handler));
    const program = `return ${handler.arguments[0].getText(ast)};`;
    const product = { id: 'water' };
    const boundary = {};
    const known = { current: { scope: 'terminal-a', itemIds: new Set<string>() } };
    let finishRead!: (value: null) => void;
    const read = new Promise<null>(resolve => { finishRead = resolve; });
    let addCalls = 0;
    let masterReads = 0;
    let toast = '';
    const scope = () => true;
    const select = run<(product: unknown, preview: null, current: () => boolean) => Promise<void>>(program, {
        knownSearchPresentations: known, presentationSearchScope: 'terminal-a',
        isReturnMode: false, isInventoryPresentationEligible: () => true, v3Operational: boundary,
        suppressProductInputUntilMs: 0, rejectFormatQuickReturn: () => false, isMobileViewport: false,
        isWeightedProduct: () => false, productHasRestaurantConfiguration: () => false,
        ensureSalesWithOpenZPermission: () => true, articleFormatsEnabled: false,
        presentationPreparationRef: { current: { previewAllowed: true, runtime: {}, ready: Promise.resolve(true) } },
        uiLifetime: { current: { capture: () => scope } }, addContext: { current: boundary },
        readPreparedSalePresentation: () => null,
        readSalePresentation: () => { masterReads++; return read; },
        setErrorToast: (message: string) => { toast = message; },
        addToCart: () => { addCalls++; },
    });
    const pending = select(product, null, scope);
    assert.equal(masterReads, 1);
    known.current.itemIds.add(product.id);
    finishRead(null);
    await pending;
    assert.equal(addCalls, 0);
    assert.match(toast, /presentaciones están actualizándose/);

    known.current.itemIds.clear();
    await select(product, null, () => false);
    assert.equal(addCalls, 0);
    await select(product, null, scope);
    assert.equal(addCalls, 1);
});

test('closing a search picker cannot clear newer input', () => {
    const cleared: string[] = [];
    const clear = run<(current: () => boolean) => void>(`return ${expression('clearRetailFormatSearch')};`, {
        setSearchTerm: (value: string) => cleared.push(value),
    });
    clear(() => false);
    assert.deepEqual(cleared, []);
    clear(() => true);
    assert.deepEqual(cleared, ['']);
});
