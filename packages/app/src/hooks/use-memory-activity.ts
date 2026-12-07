import { useEffect, useState } from "react";
import { toRaw } from "reactivity-store";

import { MEMORY_ACTIVITY_LINGER_MS, emptyMemoryActivity, reduceMemoryActivity } from "../utils/memory-activity.js";

import { useAgent } from "./use-agent.js";

import type { MemoryActivityState } from "../utils/memory-activity.js";

/**
 * Live memory activity for the footer's status line (see `utils/memory-activity`).
 *
 * Session-scoped React state rather than a module store: the mark describes the conversation being
 * watched, so a `/new` or `/resume` must start from empty instead of carrying the previous
 * session's "2 recalled" over.
 */
export const useMemoryActivity = (): MemoryActivityState => {
  const session = toRaw(useAgent((s) => s.session));
  const [state, setState] = useState<MemoryActivityState>(emptyMemoryActivity);

  useEffect(() => {
    setState(emptyMemoryActivity());
    if (!session) return;

    return session.subscribe(
      (event) => {
        // The `lifecycle` channel carries every one-shot agent fact; the reducer returns the same
        // reference for all of them, so a non-memory event costs no repaint.
        if (event.channel !== "lifecycle") return;
        setState((prev) => reduceMemoryActivity(prev, event.payload));
      },
      { channels: ["lifecycle"] }
    );
  }, [session]);

  // A settled outcome is news, not state: it lingers a beat and then clears itself. Keyed on the
  // note's identity so a fresh outcome restarts the window instead of inheriting the old timer.
  useEffect(() => {
    if (!state.note) return;
    const timer = setTimeout(() => {
      setState((prev) => (prev.note === state.note ? { ...prev, note: null } : prev));
    }, MEMORY_ACTIVITY_LINGER_MS);
    return () => clearTimeout(timer);
  }, [state.note]);

  return state;
};
