/** A plain scan rather than /\/+$/, which backtracks polynomially on long runs of slashes (CodeQL js/polynomial-redos). */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}
