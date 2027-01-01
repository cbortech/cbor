/**
 * A recursive computation that can go deeper than the call stack: where a
 * plain function would call itself, this one yields the call to make and is
 * resumed with the result.
 */
export interface Deep<R> extends Generator<Deep<R>, R, R> {}

/** The result of `start` and of all it depends on. */
export function runDeep<R>(start: Deep<R>): R {
  const calls = [start];
  // The first value passed to a generator is ignored.
  let result!: R;
  for (;;) {
    const step = calls[calls.length - 1]!.next(result);
    if (!step.done) {
      calls.push(step.value);
      continue;
    }
    calls.pop();
    if (calls.length === 0) return step.value;
    result = step.value;
  }
}
