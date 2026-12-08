/**
 * Placeholder for metrics: one request counter by status class, in Prometheus text format. A metrics library and
 * per-route histograms come later. Labels never include paths, ids or anything about the caller.
 */
export class RequestMetrics {
  readonly #byStatusClass = new Map<string, number>();

  record(statusCode: number): void {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    this.#byStatusClass.set(statusClass, (this.#byStatusClass.get(statusClass) ?? 0) + 1);
  }

  render(): string {
    const lines = [
      '# HELP moor_api_requests_total Requests handled, by status class.',
      '# TYPE moor_api_requests_total counter',
      ...[...this.#byStatusClass].map(
        ([statusClass, count]) => `moor_api_requests_total{status_class="${statusClass}"} ${count}`,
      ),
    ];
    return `${lines.join('\n')}\n`;
  }
}
