export interface ProtectedWorkLease {
  signal: AbortSignal;
  current(): boolean;
  finish(): void;
}

export function createProtectedWork() {
  let active = false;
  let generation = 0;
  const pending = new Set<AbortController>();
  return {
    resume() { active = true; },
    suspend() {
      active = false;
      generation++;
      for (const controller of pending) controller.abort();
      pending.clear();
    },
    begin(): ProtectedWorkLease | null {
      if (!active) return null;
      const captured = generation;
      const controller = new AbortController();
      pending.add(controller);
      return {
        signal: controller.signal,
        current: () => active && captured === generation && !controller.signal.aborted,
        finish: () => pending.delete(controller)
      };
    }
  };
}
