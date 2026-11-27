import { DEFAULT_BACKENDS } from "./roundRobin.js";

export class LeastOutstandingRouter {
  private readonly backends: readonly string[];
  private outstanding: number[];

  constructor(backends: readonly string[] = DEFAULT_BACKENDS) {
    if (backends.length === 0) {
      throw new Error("LeastOutstandingRouter requires at least one backend");
    }
    this.backends = [...backends];
    this.outstanding = this.backends.map(() => 0);
  }

  selectBackend(): { url: string; index: number; release: () => void } {
    let selected = 0;

    for (let i = 1; i < this.outstanding.length; i++) {
      if (this.outstanding[i]! < this.outstanding[selected]!) {
        selected = i;
      }
    }

    this.outstanding[selected]!++;
    let released = false;

    return {
      url: this.backends[selected]!,
      index: selected,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.outstanding[selected] = Math.max(0, this.outstanding[selected]! - 1);
      },
    };
  }

  getOutstanding(): readonly number[] {
    return [...this.outstanding];
  }

  reset(): void {
    this.outstanding = this.backends.map(() => 0);
  }
}
