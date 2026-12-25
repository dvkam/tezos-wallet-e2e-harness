import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'
import { mainnetActions } from '../src/mainnet-ui.ts'
import { kukaiTezboxActions } from '../src/kukai-tezbox-ui.ts'
import { requestsActions } from '../src/requests-ui.ts'
import { sandboxActions } from '../src/sandbox-ui.ts'
import { shadownetActions } from '../src/shadownet-ui.ts'
import { desktopTezboxActions } from '../src/desktop-tezbox-ui.ts'

const actionsByPage: Readonly<Record<string, readonly string[]>> = {
  'index.html': mainnetActions,
  'kukai-tezbox.html': kukaiTezboxActions,
  'requests.html': requestsActions,
  'sandbox.html': sandboxActions,
  'shadownet.html': shadownetActions,
  'desktop-tezbox.html': desktopTezboxActions
}

const inspectHtml = `
from html.parser import HTMLParser
from pathlib import Path
import json
import sys

class Controls(HTMLParser):
    def __init__(self):
        super().__init__()
        self.controls = []
        self.inline = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.inline.extend(name for name in attrs if name.startswith('on'))
        if (tag in {'button', 'input', 'select', 'textarea', 'form', 'summary'}
            or (tag in {'a', 'area'} and 'href' in attrs)
            or (tag in {'audio', 'video'} and 'controls' in attrs)
            or 'tabindex' in attrs
            or ('contenteditable' in attrs and attrs['contenteditable'] != 'false')
            or 'button' in (attrs.get('role') or '').lower().split()):
            self.controls.append({'tag': tag, 'id': attrs.get('id')})

pages = {}
for filename in sys.argv[1:]:
    parser = Controls()
    parser.feed(Path(filename).read_text(encoding='utf-8'))
    parser.close()
    pages[filename] = {'controls': parser.controls, 'inline': parser.inline}
print(json.dumps(pages))
`

test('every root HTML interaction is covered by exactly one exported UI action', () => {
  const pages = readdirSync('.', { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.html'))
    .map(entry => entry.name).sort()
  assert.deepEqual(pages, Object.keys(actionsByPage).sort(), 'register the API for every root HTML page')
  const parsed: Record<string, { controls: { tag: string; id: string | null }[]; inline: string[] }> =
    JSON.parse(execFileSync('python3', ['-c', inspectHtml, ...pages], { encoding: 'utf8' }))

  for (const filename of pages) {
    const page = parsed[filename]
    const actions = actionsByPage[filename]
    assert.ok(page && actions, filename + ': missing parsed page or registered actions')
    const { controls, inline } = page
    assert.deepEqual(inline, [], filename + ': inline event handlers bypass the API')
    for (const control of controls) {
      assert.ok(control.id, filename + ': interactive <' + control.tag + '> has no ID')
      assert.equal(control.tag, 'button', filename + ': non-button controls need support in bindUi')
    }
    assert.deepEqual(controls.map(control => control.id).sort(), [...actions].sort(), filename)
    assert.equal(new Set(actions).size, actions.length, filename + ': duplicate action')
  }
})

function propertyName(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text
  }
}

test('default picker automation uses only the typed dApp API on dApp pages', () => {
  for (const filename of ['e2e/default-picker-flow.ts', 'e2e/temple-picker.spec.ts', 'e2e/temple.spec.ts']) {
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
    function visit(node: ts.Node) {
      const location = filename + ':' + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1)
      const name = propertyName(node)
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        if (node.expression.getText(source) === 'app') {
          assert.ok(['goto', 'evaluate', 'waitForFunction', 'reload', 'close', 'screenshot'].includes(name ?? ''), location + ': direct dApp page interaction')
        }
      }
      if (filename.endsWith('default-picker-flow.ts')) {
        assert.doesNotMatch(name ?? '', /^(?:locator|getBy\w+|click|fill|press|keyboard|mouse|tap|type|dispatchEvent|querySelector(?:All)?|getElementById)$/, location)
        if (name === 'evaluate' || name === 'waitForFunction') {
          const call = node.parent
          assert.ok(ts.isCallExpression(call) && call.arguments[0]?.getText(source).includes('window.dappApi'), location)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
})

test('the DOM binder is the only source of event listeners and only invokes the API', () => {
  const listeners: string[] = []
  for (const path of readdirSync('src', { recursive: true, withFileTypes: true })) {
    if (!path.isFile() || !path.name.endsWith('.ts')) continue
    const filename = path.parentPath + '/' + path.name
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
    function visit(node: ts.Node) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
      const location = filename + ':' + line
      if (ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        assert.doesNotMatch(propertyName(node.left) ?? '', /^on[a-z]/i, location + ': event-handler assignment')
      }
      if (propertyName(node) === 'addEventListener') {
        assert.equal(filename, 'src/ui-binding.ts', location + ': listener outside the DOM binder')
        const call = node.parent
        assert.ok(ts.isCallExpression(call) && call.expression === node, location + ': unexpected listener access')
        const [type, handler] = call.arguments
        assert.equal(call.arguments.length, 2, location)
        assert.ok(type && ts.isStringLiteral(type) && type.text === 'click', location)
        assert.ok(handler && ts.isArrowFunction(handler) && ts.isBlock(handler.body), location)
        const [statement] = handler.body.statements
        assert.equal(handler.body.statements.length, 1, location)
        assert.ok(statement && ts.isExpressionStatement(statement) && ts.isVoidExpression(statement.expression), location)
        const invoke = statement.expression.expression
        assert.ok(ts.isCallExpression(invoke) && ts.isPropertyAccessExpression(invoke.expression), location)
        assert.equal(invoke.expression.expression.getText(source), 'api', location)
        assert.equal(invoke.expression.name.text, 'invoke', location)
        assert.deepEqual(invoke.arguments.map(arg => arg.getText(source)), ['id'], location)
        listeners.push(filename)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  assert.deepEqual(listeners, ['src/ui-binding.ts'])
})

test('the desktop wallet lifecycle drives the dApp API, not dApp DOM controls', () => {
  const filename = 'e2e/desktop/lifecycle.ts'
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
  const allowed = new Set(['evaluate', 'waitForFunction', 'waitForTimeout', 'goto', 'reload', 'screenshot'])
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(source) === 'app') {
      assert.ok(allowed.has(node.name.text), filename + ': dApp page access must use window.dappApi')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
})

function assertApiDriver(filename: string) {
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
  const browserMethods = new Set(['goto', 'reload', 'screenshot', 'waitForFunction', 'evaluate'])
  const apiMembers = new Set(['page', 'getState', 'invoke'])
  const invoked = new Set<string>()
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === 'app' &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) {
      const access = node.parent
      const location = filename + ':' + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1)
      assert.ok(ts.isPropertyAccessExpression(access) && access.expression === node &&
        browserMethods.has(access.name.text), location + ': use window.dappApi instead of direct browser interaction')
      const call = access.parent
      assert.ok(ts.isCallExpression(call) && call.expression === access, location + ': unexpected browser method access')
      if (access.name.text === 'evaluate' || access.name.text === 'waitForFunction') {
        const callback = call.arguments[0]
        assert.ok(callback && ts.isArrowFunction(callback), location + ': expected inline dApp API callback')
        const parameters = new Set(callback.parameters.map(param => param.name.getText(source)))
        function inspect(part: ts.Node) {
          if (ts.isIdentifier(part)) {
            const member = part.parent
            const api = ts.isPropertyAccessExpression(member) && member.name === part &&
              ((part.text === 'dappApi' && member.expression.getText(source) === 'window') ||
              (apiMembers.has(part.text) && member.expression.getText(source) === 'window.dappApi'))
            assert.ok(api || ['window', 'Error'].includes(part.text) || parameters.has(part.text),
              location + ': unexpected browser callback identifier ' + part.text)
            if (api) invoked.add(part.text)
          }
          assert.ok(!ts.isElementAccessExpression(part), location + ': use named dApp API properties')
          ts.forEachChild(part, inspect)
        }
        inspect(callback.body)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(invoked.has('invoke') && invoked.has('getState'), 'expect to drive and observe the dApp through its API')
}

for (const filename of ['e2e/kukai.spec.ts', 'e2e/kukai-tezbox.spec.ts', 'e2e/desktop/tezbox-transfer.ts']) {
  test(filename + ' drives the harness page only through window.dappApi', () => assertApiDriver(filename))
}
