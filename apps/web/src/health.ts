import { useCallback, useEffect, useState } from "react";

export type Health =
  | { state: "checking" }
  | { state: "unreachable" }
  | { state: "ready" }
  | { state: "incomplete"; missing: string[]; invalid: string[] };

const isNames = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/** A proxy error page or an unrelated server can answer 200, so check the shape too. */
export function parseHealth(body: any): Health {
  const config = body?.config;
  if (body?.service !== "voicemate-server" || !isNames(config?.missing) || !isNames(config?.invalid)) {
    return { state: "unreachable" };
  }
  const { missing, invalid } = config;
  return missing.length + invalid.length === 0 ? { state: "ready" } : { state: "incomplete", missing, invalid };
}

async function fetchHealth(): Promise<Health> {
  try {
    const response = await fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    return response.ok ? parseHealth(await response.json()) : { state: "unreachable" };
  } catch {
    return { state: "unreachable" };
  }
}

const POLL_MS = 15000;

export function useHealth(): { health: Health; recheck: () => Promise<void> } {
  const [health, setHealth] = useState<Health>({ state: "checking" });
  // Keep the same object when nothing changed, so polling doesn't re-announce the banner.
  const update = useCallback(
    (next: Health) => setHealth((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)),
    [],
  );

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const tick = async () => {
      const next = await fetchHealth();
      if (!live) return;
      update(next);
      timer = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [update]);

  const recheck = useCallback(async () => update(await fetchHealth()), [update]);
  return { health, recheck };
}
