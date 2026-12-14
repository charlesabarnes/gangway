const lifts = new WeakMap<Request, () => void>();

export function onUntimed(req: Request, lift: () => void): void {
  lifts.set(req, lift);
}

export function untimed(req: Request): void {
  lifts.get(req)?.();
}
