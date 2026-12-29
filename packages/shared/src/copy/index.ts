import zhCN from './zh-CN.json' with { type: 'json' };

type ReadonlyCopy<T> = { readonly [K in keyof T]: ReadonlyCopy<T[K]> };

function freezeCopy<T>(value: T): ReadonlyCopy<T> {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeCopy(child);
    Object.freeze(value);
  }
  return value;
}

export const COPY = freezeCopy(zhCN);

export function copyLabel(
  labels: Readonly<Record<string, string>>,
  code: string,
  fallback: string,
) {
  return Object.hasOwn(labels, code) ? labels[code]! : fallback;
}

/** Replaces {name} once per occurrence and keeps unknown placeholders intact. */
export function formatCopy(
  template: string,
  vars: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : placeholder,
  );
}
