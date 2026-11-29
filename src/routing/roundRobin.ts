export const DEFAULT_BACKENDS : readonly string[] = [
  "http://localhost:4001",
  "http://localhost:4002",
  "http://localhost:4003",
] 

export class RoundRobinRouter {
  private readonly backends: readonly string[];
  private nextIndex = 0;

  constructor(backends: readonly string[] = DEFAULT_BACKENDS) {
    if (backends.length === 0) {
      throw new Error("RoundRobinRouter requires at least one backend");
    }
    this.backends = [...backends];
  }

  selectBackend(): string {
    const backend = this.backends[this.nextIndex];

    if (backend === undefined) {
      throw new Error("No backend available at the selected index");
    }

    this.nextIndex = (this.nextIndex + 1) % this.backends.length;

    return backend;
  }

  select(): { url: string; index: number } {
    const index = this.nextIndex;
    const url = this.selectBackend();
    return { url, index };
  }

  reset(): void {
    this.nextIndex = 0;
  }
}
