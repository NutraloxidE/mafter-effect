// §27.14.3 — identity tokens distinguish A → B → A and invalidate stale async work.
export class RasterRequest {
  private current: { key: string; generation: number } | null = null;
  private generation = 0;

  begin(key: string): number {
    const generation = ++this.generation;
    this.current = { key, generation };
    return generation;
  }

  isCurrent(key: string, generation: number): boolean {
    return this.current?.key === key && this.current.generation === generation;
  }

  invalidate(): void {
    this.current = null;
    ++this.generation;
  }
}
