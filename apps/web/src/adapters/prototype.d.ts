declare module 'virtual:campus-prototype' {
  export const css: string;
  export const shell: string;
  type Pair = readonly [string, string];
  interface Views {
    ic(name: string): string;
    btn(label: string, action: string, value?: string, cls?: string, disabled?: boolean): string;
    badge(label: string, cls?: string): string;
    heading(title: string, extra?: string): string;
    card(title: string, body: string, extra?: string, cls?: string): string;
    empty(label: string): string;
    field(label: string, control: string): string;
    inp(id: string, value?: string, type?: string, extra?: string): string;
    sel(id: string, options: readonly Pair[], value: string): string;
    actions(...html: string[]): string;
    row(label: string, sub: string, end?: string): string;
    metrics(items: readonly (readonly [string, string | number | bigint])[]): string;
    table(headers: string[], rows: string[][], note?: string): string;
    textCell(label: string, sub?: string): string;
    stat(icon: string, label: string, amount: string | number, sub: string): string;
    stats(...parts: string[]): string;
    memberList(k: string): string;
    dashboard(): string;
    spaceList(item?: (id: string, title: string) => string): string;
    workTable(works: unknown[]): string;
    ledgerPage(): string;
    studioToolbar(id: string, end?: string): string;
    monitorView(id: string): string;
    pipeline(id: string, costs: number[]): string;
    workspaceTools(id: string, assignment: unknown): string;
  }
  export function createViews(context: Record<string, unknown>): Views;
}
