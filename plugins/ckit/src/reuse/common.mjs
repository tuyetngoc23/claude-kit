// What the TypeScript reader and the built-in reader share, so both describe a declaration alike.
export const SKIPPED_MEMBERS = new Set([
  'constructor',
  'ngOnChanges',
  'ngOnInit',
  'ngDoCheck',
  'ngAfterContentInit',
  'ngAfterContentChecked',
  'ngAfterViewInit',
  'ngAfterViewChecked',
  'ngOnDestroy',
  'writeValue',
  'registerOnChange',
  'registerOnTouched',
  'setDisabledState',
]);
export const ROLES = {
  Component: 'component',
  Directive: 'directive',
  Pipe: 'pipe',
  Injectable: 'service',
  NgModule: 'module',
};
export const INPUT_CALLS = new Set(['input', 'model']);
export const OUTPUT_CALLS = new Set(['output', 'outputFromObservable']);
const MAX_SIGNATURE = 140;

export function roleFromFileName(fileName) {
  const suffix = /\.(component|directive|pipe|service|guard|module)\.ts$/.exec(fileName)?.[1];
  return suffix === 'guard' ? 'class' : (suffix ?? 'class');
}

export function classSignature({ role, selector, name, inputs, outputs }) {
  const api = [
    inputs.length ? `in: ${inputs.join(', ')}` : '',
    outputs.length ? `out: ${outputs.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  return `${role === 'class' ? 'class' : `@${role}`}${selector ? ` ${selector}` : ''} ${name}${api ? ` { ${api} }` : ''}`;
}

export function hasLineIn(sorted, first, last) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < first) low = middle + 1;
    else high = middle;
  }
  return low < sorted.length && sorted[low] <= last;
}

export function compact(text) {
  const single = String(text).replace(/\s+/g, ' ').trim();
  return single.length > MAX_SIGNATURE ? `${single.slice(0, MAX_SIGNATURE - 1)}…` : single;
}
