import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { Tag } from 'lucide-react';
import React from 'react';
import ts from 'typescript';

const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('POSInterface.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function compileTicketTariff() {
  let selector: ts.VariableDeclaration | undefined;
  const mounts = new Map<string, string>();
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'retailTicketTariff') selector = node;
    if (ts.isJsxExpression(node) && node.expression && ts.isBinaryExpression(node.expression)
        && node.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        && node.expression.right.getText(ast) === 'retailTicketTariff') {
      const parent = node.parent;
      assert.ok(ts.isJsxElement(parent) && parent.openingElement.tagName.getText(ast) === 'TicketStatusControls');
      mounts.set(parent.openingElement.attributes.getText(ast).includes('mobile-sidebar-tabs') ? 'mobile' : 'desktop', node.expression.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(selector, 'selector de tarifa compartido en el ticket');
  assert.deepEqual([...mounts.keys()].sort(), ['desktop', 'mobile']);
  const markup = `const retailTariffName = activeTariff?.name || 'General'; const ${selector.getText(ast)}; [${mounts.get('desktop')}, ${mounts.get('mobile')}];`;
  return ts.transpileModule(markup, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
}

test('Supermercado abre el selector desde el icono en escritorio y móvil regular', () => {
  const compiled = compileTicketTariff();
  const general = { id: 'GENERAL', name: 'General' };
  const wholesale = { id: 'MAYORISTA', name: 'Mayorista' };
  for (const isMobile of [false, true]) for (const canChangeTariff of [false, true]) {
    let changed = '';
    const [desktop, mobile] = runInNewContext(compiled, {
      React, Tag, isMobile, canChangeTariff, isRetailMode: true, isCompactHandheld: false,
      activeTariff: general, activeTariffId: general.id, allowedTariffs: [general, wholesale],
      changeActiveTariff: (id: string) => { changed = id; },
    });
    assert.equal(isMobile ? desktop : mobile, false);
    const label = isMobile ? mobile : desktop;
    const selector = React.Children.toArray(label.props.children).find(node => React.isValidElement(node) && node.type === 'select') as React.ReactElement<any>;
    assert.ok(selector);
    assert.match(label.props.className, /h-12 w-12/);
    assert.match(selector.props.className, /opacity-0/);
    assert.equal(selector.props['aria-label'], 'Tarifa activa');
    assert.equal(selector.props.value, general.id);
    assert.equal(selector.props.disabled, !canChangeTariff);
    assert.deepEqual(React.Children.toArray(selector.props.children).map((option: any) => option.props.value), [general.id, wholesale.id]);
    if (canChangeTariff) {
      selector.props.onChange({ target: { value: wholesale.id } });
      assert.equal(changed, wholesale.id);
    }
  }
  for (const flags of [{ isRetailMode: false, isCompactHandheld: false }, { isRetailMode: true, isCompactHandheld: true }]) {
    assert.deepEqual(Array.from(runInNewContext(compiled, { React, Tag, activeTariff: undefined, isMobile: true, ...flags })), [false, false]);
  }
});

test('el catálogo y el encabezado compacto conservan sus selectores existentes', () => {
  const compact = source.slice(source.indexOf('{isCompactHandheld && <HandheldPOSHeader'), source.indexOf('{/* LEFT AREA: PRODUCTS */}'));
  assert.match(compact, /aria-label="Tarifa activa"[\s\S]*?changeActiveTariff\(event.target.value\)/);
  const catalog = source.slice(source.indexOf('{/* LEFT AREA: PRODUCTS */}'), source.indexOf('<div className={`pos-ticket-sidebar'));
  assert.match(catalog, /tariffSelectorRef[\s\S]*?changeActiveTariff\(tariff.id\)/);
});

test('el selector conserva el nombre de la tarifa aplicada durante un cambio de opciones', () => {
  const compiled = compileTicketTariff();
  for (const allowedTariffs of [[], [{ id: 'GENERAL', name: 'General' }]]) {
    const [label] = runInNewContext(compiled, {
      React, Tag, isMobile: false, canChangeTariff: true, isRetailMode: true, isCompactHandheld: false,
      activeTariff: { id: 'ESPECIAL', name: 'Especial' }, activeTariffId: 'ESPECIAL', allowedTariffs,
      changeActiveTariff: () => {},
    });
    const selector = React.Children.toArray(label.props.children).find(node => React.isValidElement(node) && node.type === 'select') as React.ReactElement<any>;
    assert.equal(selector.props.disabled, allowedTariffs.length === 0);
    const active = React.Children.toArray(selector.props.children).find(node => React.isValidElement<{value:string;disabled?:boolean;children:string}>(node) && node.props.value === selector.props.value);
    assert.ok(React.isValidElement<{disabled?:boolean;children:string}>(active));
    assert.equal(active.props.disabled, true);
    assert.equal(active.props.children, 'Especial');
  }
});
