import { nearestPackageDir } from '../lib/root.mjs';
import { loadTypescript, scriptKindFor } from '../lib/typescript.mjs';
import {
  classSignature,
  compact,
  hasLineIn,
  INPUT_CALLS,
  OUTPUT_CALLS,
  ROLES,
  roleFromFileName,
  SKIPPED_MEMBERS,
} from './common.mjs';
import { scanSymbols } from './scan.mjs';

const typescriptFor = (fileName) => loadTypescript({ dir: nearestPackageDir(fileName) });

// The project's TypeScript reads a file when its package has one; the built-in reader otherwise.
export const readerFor = (fileName) => (typescriptFor(fileName) ? 'typescript' : 'built-in');

// Returns every declaration with `touched` set when one of the `changed` lines (1-based) falls in
// its code; JSDoc doesn't count. `changed: null` marks everything touched.
export function extractSymbols(text, { fileName = 'file.ts', changed = null } = {}) {
  const ts = typescriptFor(fileName);
  if (!ts) return scanSymbols(text, { fileName, changed });
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(fileName, ts),
  );
  const sortedChanged = changed ? [...changed].sort((a, b) => a - b) : null;
  const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const touches = (start, end) =>
    !sortedChanged || hasLineIn(sortedChanged, lineOf(start), lineOf(end));
  const nodeTouched = (node) => touches(node.getStart(source), node.getEnd());
  const symbols = [];

  const add = (node, fields) => {
    const { tokens, refs } = codeTokens(ts, source, node, fields.name);
    symbols.push({
      container: null,
      role: '',
      visibility: 'public',
      shape: [],
      paramTypes: null,
      returnType: null,
      touched: nodeTouched(node),
      ...fields,
      line: lineOf(node.getStart(source)),
      endLine: lineOf(node.getEnd()),
      doc: firstDocLine(ts, node),
      norm: tokens.join(' '),
      tokens,
      refs,
      signature: compact(fields.signature),
    });
  };

  for (const statement of source.statements) {
    const flags = ts.getCombinedModifierFlags(statement);
    if (flags & ts.ModifierFlags.Ambient) continue;
    const exported = Boolean(flags & ts.ModifierFlags.Export);
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      add(statement, {
        key: statement.name.text,
        name: statement.name.text,
        kind: 'function',
        exported,
        ...callableParts(ts, source, statement, statement.name.text),
      });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const name = declaration.name.text;
        const initializer = unwrap(ts, declaration.initializer);
        const callable =
          initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
        add(declaration, {
          key: name,
          name,
          kind: callable ? 'function' : 'const',
          exported,
          ...(callable
            ? callableParts(ts, source, initializer, name)
            : {
                shape: valueShape(ts, initializer),
                signature: `${name}${declaration.type ? `: ${declaration.type.getText(source)}` : ''} = ${initializer?.getText(source) ?? ''}`,
              }),
        });
      }
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      addClass(statement, exported);
    } else if (ts.isInterfaceDeclaration(statement)) {
      const members = statement.members
        .map((member) => member.name?.getText(source))
        .filter(Boolean);
      add(statement, {
        key: statement.name.text,
        name: statement.name.text,
        kind: 'interface',
        exported,
        shape: [...members].sort(),
        signature: `interface ${statement.name.text} { ${members.join('; ')} }`,
      });
    } else if (ts.isTypeAliasDeclaration(statement)) {
      add(statement, {
        key: statement.name.text,
        name: statement.name.text,
        kind: 'type',
        exported,
        shape: typeShape(ts, source, statement.type),
        signature: `type ${statement.name.text} = ${statement.type.getText(source)}`,
      });
    } else if (ts.isEnumDeclaration(statement)) {
      const members = statement.members.map((member) => member.name.getText(source));
      add(statement, {
        key: statement.name.text,
        name: statement.name.text,
        kind: 'enum',
        exported,
        shape: [...members].sort(),
        signature: `enum ${statement.name.text} { ${members.join(', ')} }`,
      });
    }
  }
  return symbols;

  function addClass(node, exported) {
    const className = node.name.text;
    const { role, selector } = classRole(ts, node, fileName);
    const inputs = [];
    const outputs = [];
    let apiTouched = false;
    for (const member of node.members) {
      const api = apiKind(ts, member);
      if (!api) continue;
      (api === 'input' ? inputs : outputs).push(member.name.getText(source));
      apiTouched ||= nodeTouched(member);
    }
    const headerEnd = node.members.pos;
    add(node, {
      key: className,
      name: className,
      kind: 'class',
      role,
      exported,
      shape: [...inputs, ...outputs].sort(),
      signature: classSignature({ role, selector, name: className, inputs, outputs }),
    });
    symbols.at(-1).touched = touches(node.getStart(source), headerEnd) || apiTouched;

    const seen = new Set();
    for (const member of node.members) {
      const callable =
        ts.isMethodDeclaration(member) ||
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member);
      if (!callable || !member.body || !member.name || ts.isComputedPropertyName(member.name))
        continue;
      const name = member.name.getText(source);
      const key = `${className}.${name}`;
      if (SKIPPED_MEMBERS.has(name) || seen.has(key)) continue;
      seen.add(key);
      const memberFlags = ts.getCombinedModifierFlags(member);
      const visibility =
        ts.isPrivateIdentifier(member.name) || memberFlags & ts.ModifierFlags.Private
          ? 'private'
          : memberFlags & ts.ModifierFlags.Protected
            ? 'protected'
            : 'public';
      add(member, {
        key,
        name,
        container: className,
        kind: 'method',
        role,
        exported: exported && visibility === 'public',
        visibility,
        ...callableParts(ts, source, member, `${className}.${name}`),
      });
    }
  }
}

export function symbolIndex(text, fileName) {
  return new Map(extractSymbols(text, { fileName }).map((symbol) => [symbol.key, symbol.norm]));
}

function callableParts(ts, source, fn, label) {
  const annotated = fn.parameters.every((parameter) => parameter.type);
  const accessor = ts.isGetAccessorDeclaration(fn)
    ? 'get '
    : ts.isSetAccessorDeclaration(fn)
      ? 'set '
      : '';
  const params = fn.parameters.map((parameter) => parameter.getText(source)).join(', ');
  return {
    paramTypes: annotated
      ? fn.parameters.map((parameter) => parameter.type.getText(source)).join(' ')
      : null,
    returnType: fn.type ? fn.type.getText(source) : null,
    signature: `${accessor}${label}(${params})${fn.type ? `: ${fn.type.getText(source)}` : ''}`,
  };
}

// Locals are renamed in order of appearance so a renamed copy has the same tokens.
function codeTokens(ts, source, node, ownName) {
  const modifierKinds = new Set([
    ts.SyntaxKind.ExportKeyword,
    ts.SyntaxKind.DefaultKeyword,
    ts.SyntaxKind.DeclareKeyword,
    ts.SyntaxKind.PublicKeyword,
    ts.SyntaxKind.PrivateKeyword,
    ts.SyntaxKind.ProtectedKeyword,
  ]);
  const locals = collectLocals(ts, node);
  locals.delete(ownName);
  const renamed = new Map();
  const tokens = [];
  const refs = new Set();
  const visit = (current) => {
    const children = current.getChildren(source);
    if (!children.length) {
      if (current.kind === ts.SyntaxKind.EndOfFileToken || modifierKinds.has(current.kind)) return;
      let text = current.getText(source);
      if (ts.isIdentifier(current) || ts.isPrivateIdentifier(current)) {
        if (isPropertyName(ts, current)) {
          if (text === ownName && current.parent === node) text = '$self';
        } else if (text === ownName) text = '$self';
        else if (locals.has(text)) {
          if (!renamed.has(text)) renamed.set(text, `$${renamed.size}`);
          text = renamed.get(text);
        } else refs.add(text);
      }
      tokens.push(text);
      return;
    }
    for (const child of children) if (!ts.isJSDoc(child)) visit(child);
  };
  visit(node);
  return { tokens, refs };
}

function collectLocals(ts, root) {
  const names = new Set();
  const addBinding = (name) => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))
      for (const element of name.elements)
        if (ts.isBindingElement(element)) addBinding(element.name);
  };
  const visit = (node) => {
    if (ts.isParameter(node) || ts.isVariableDeclaration(node)) addBinding(node.name);
    else if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name)
      names.add(node.name.text);
    else if (ts.isTypeParameterDeclaration(node)) names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return names;
}

function isPropertyName(ts, identifier) {
  const parent = identifier.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent))
    return (parent.name ?? parent.right) === identifier;
  if (ts.isBindingElement(parent)) return parent.propertyName === identifier;
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === identifier
  );
}

function classRole(ts, node, fileName) {
  for (const decorator of ts.getDecorators(node) ?? []) {
    const call = decorator.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    const role = ROLES[call.expression.text];
    if (!role) continue;
    const config = call.arguments[0];
    let selector = '';
    if (config && ts.isObjectLiteralExpression(config)) {
      for (const property of config.properties) {
        const key = property.name?.getText();
        if (
          ts.isPropertyAssignment(property) &&
          ts.isStringLiteralLike(property.initializer) &&
          (key === 'selector' || (role === 'pipe' && key === 'name'))
        )
          selector = property.initializer.text;
      }
    }
    return { role, selector };
  }
  return { role: roleFromFileName(fileName), selector: '' };
}

function apiKind(ts, member) {
  if (!ts.isPropertyDeclaration(member) || !member.name) return null;
  for (const decorator of ts.getDecorators(member) ?? []) {
    const call = decorator.expression;
    const name = ts.isCallExpression(call) ? call.expression.getText() : '';
    if (name === 'Input') return 'input';
    if (name === 'Output') return 'output';
  }
  const initializer = member.initializer;
  if (!initializer || !ts.isCallExpression(initializer)) return null;
  const callee = initializer.expression;
  const base = ts.isPropertyAccessExpression(callee)
    ? callee.expression.getText()
    : callee.getText();
  if (INPUT_CALLS.has(base)) return 'input';
  if (OUTPUT_CALLS.has(base)) return 'output';
  return null;
}

function valueShape(ts, initializer) {
  if (!initializer) return [];
  if (ts.isArrayLiteralExpression(initializer))
    return initializer.elements
      .filter((element) => ts.isStringLiteralLike(element) || ts.isNumericLiteral(element))
      .flatMap((element) => element.text.split(','))
      .map((value) => value.trim())
      .filter(Boolean)
      .sort();
  if (ts.isObjectLiteralExpression(initializer))
    return initializer.properties
      .map((property) => property.name?.getText())
      .filter(Boolean)
      .sort();
  if (ts.isStringLiteralLike(initializer) && initializer.text.includes(','))
    return initializer.text
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
      .sort();
  return [];
}

function typeShape(ts, source, type) {
  if (ts.isTypeLiteralNode(type))
    return type.members
      .map((member) => member.name?.getText(source))
      .filter(Boolean)
      .sort();
  if (ts.isUnionTypeNode(type) && type.types.every((part) => ts.isLiteralTypeNode(part)))
    return type.types
      .map((part) => part.literal.getText(source).replace(/^['"`]|['"`]$/g, ''))
      .sort();
  return [];
}

function unwrap(ts, node) {
  let current = node;
  while (
    current &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current))
  )
    current = current.expression;
  return current;
}

function firstDocLine(ts, node) {
  for (const doc of ts.getJSDocCommentsAndTags(node)) {
    if (!ts.isJSDoc(doc)) continue;
    const text = ts.getTextOfJSDocComment(doc.comment)?.trim();
    if (text) return text.split('\n')[0].slice(0, 120);
  }
  return '';
}
