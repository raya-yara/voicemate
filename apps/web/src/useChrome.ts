import { useCallback, useEffect, useState } from "react";
import { browsers, chromeStatus, type Browser, type Browsers, type ChromeStatus } from "./chrome";
import { read, write } from "./storage";

const POLL_MS = 10_000;
const WAITING_MS = 1500;
/** The Docker browser is watched closely, so the panel notices at once if it goes. */
const DOCKER_MS = 3000;

const saved = (): Browser => (read("browser") === "chrome" ? "chrome" : "isolated");

/** Which browsers the server has, which one is in use, and whether it is there to be used. */
export function useChrome() {
  const [status, setStatus] = useState<ChromeStatus | null>(null);
  const [list, setList] = useState<Browsers | null>(null);
  const [wanted, setWanted] = useState<Browser>(saved);
  const modes = list?.modes ?? [];
  // What the user chose, if the server has it; otherwise the server's own default.
  const choice: Browser = modes.length === 0 || modes.includes(wanted) ? wanted : modes[0]!;
  const docker = choice === "docker" ? list?.docker ?? null : null;

  const refresh = useCallback(async () => {
    const same = <T,>(old: T, next: T): T => (JSON.stringify(old) === JSON.stringify(next) ? old : next);
    const nextList = await browsers();
    if (nextList) setList((old) => same(old, nextList));
    const next = nextList?.modes.includes("chrome") ? await chromeStatus() : null;
    setStatus((old) => same(old, next));
  }, []);
  const ready = list !== null && (choice === "isolated" || (choice === "chrome" ? !!status?.yours && status.connected : docker?.state === "connected"));
  const pause = ready ? (choice === "docker" ? DOCKER_MS : POLL_MS) : WAITING_MS;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await refresh();
      if (live) timer = setTimeout(tick, pause);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [refresh, pause]);

  const choose = useCallback((next: Browser) => {
    write("browser", next);
    setWanted(next);
  }, []);
  return { status, choice, choose, ready, refresh, modes, docker };
}

export type ChromeLink = ReturnType<typeof useChrome>;
