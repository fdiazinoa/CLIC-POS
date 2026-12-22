import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function component(name: string) {
  const source = readFileSync(new URL(`../components/${name}.tsx`, import.meta.url), 'utf8');
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const elements: ts.JsxElement[] = [];
  const declarations = new Map<string, ts.Expression>();
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node)) elements.push(node);
    if (ts.isVariableDeclaration(node) && node.initializer) declarations.set(node.name.getText(), node.initializer);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { elements, declarations };
}

function attribute(element: ts.JsxElement, key: string) {
  const attr = element.openingElement.attributes.properties.find(
    (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText() === key,
  );
  const value = attr?.initializer;
  return value && ts.isStringLiteral(value) ? value.text : value?.getText();
}

const sync = component('SyncSettings');

test('Android neutral controls have a white surface without native button styling', () => {
  const catalog = component('LargeMasterSyncV3CatalogManager');
  const inventory = component('Settings').elements.find(el =>
    el.openingElement.tagName.getText() === 'header' && el.getText().includes('Inventario y Catálogo'));
  assert.ok(inventory);
  const close = inventory.children.find((child): child is ts.JsxElement =>
    ts.isJsxElement(child) && child.openingElement.tagName.getText() === 'button');
  const pages = ['Anterior', 'Siguiente'].map(label => catalog.elements.find(el =>
    el.openingElement.tagName.getText() === 'button' && el.children.some(child => child.getText().trim() === label)));
  const syncClose = sync.elements.find(el => attribute(el, 'aria-label') === 'Cerrar centro de sincronización');
  for (const button of [close, ...pages, syncClose]) {
    assert.ok(button);
    const classes = attribute(button, 'className')?.split(/\s+/);
    assert.ok(classes?.includes('bg-white') && classes.includes('appearance-none'), button.getText());
  }
});

test('restoring data requires explicit confirmation even after opening diagnostics', async () => {
  const button = sync.elements.find(el => attribute(el, 'onClick') === '{handleForcePull}');
  assert.ok(button);
  assert.equal(attribute(button, 'disabled'), '{isSyncing}');
  assert.ok(ts.findAncestor(button, node => ts.isJsxElement(node) && node.openingElement.tagName.getText() === 'details'));
  const action = sync.declarations.get('handleForcePull');
  assert.ok(action);
  const js = ts.transpileModule(`(${action.getText()})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const approved of [false, true]) {
    const calls: string[] = [];
    const restore = runInNewContext(js, {
      clicConfirm: async () => { calls.push('confirm'); return approved; },
      syncManager: { forcePullAll: async () => { calls.push('pull'); } },
    });
    await restore();
    assert.deepEqual(calls, approved ? ['confirm', 'pull'] : ['confirm']);
  }
});

// Render only the two control groups, without mounting network or database effects.
function buttons(label: string, state: Record<string, unknown>) {
  const group = sync.elements.find(el => attribute(el, 'aria-label') === label);
  assert.ok(group, label);
  const js = ts.transpileModule(`(${group.getText()})`, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const controls: Array<{ onClick: () => void; 'aria-pressed': boolean }> = [];
  runInNewContext(js, {
    React: { createElement(tag: string, props: any) { if (tag === 'button') controls.push(props); } },
    Database: null, Monitor: null, Globe: null, ShieldCheck: null,
    ...state,
  });
  return controls;
}

test('the monitor selects only the tools available to the current role', () => {
  for (const isMaster of [true, false]) {
    const selected: string[] = [];
    const tabs = buttons('Secciones de sincronización', {
      isMaster, activeTab: 'MONITOR', setActiveTab: (tab: string) => selected.push(tab),
    });
    assert.deepEqual(tabs.map(tab => tab['aria-pressed']), [true, false, false]);
    tabs.forEach(tab => tab.onClick());
    assert.deepEqual(selected, ['MONITOR', isMaster ? 'TERMINALS' : 'CONFIG', 'HELP']);
  }
});

test('status shortcuts select the original audit filters and reflect the active one', () => {
  const selected: string[] = [];
  const filters = buttons('Filtrar documentos por estado', {
    statusFilter: 'PENDING', setStatusFilter: (value: string) => selected.push(value),
  });
  assert.deepEqual(filters.map(filter => filter['aria-pressed']), [false, true, false]);
  filters.forEach(filter => filter.onClick());
  assert.deepEqual(selected, ['ALL', 'PENDING', 'ERROR']);
});
