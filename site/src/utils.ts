export type Debounced<A extends unknown[]> = ((...args: A) => void) & {
  cancel: () => void;
};

export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  ms: number
): Debounced<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const d = (...args: A): void => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  d.cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  return d;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
