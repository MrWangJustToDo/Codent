import { useEffect, useMemo } from "react";
import { createState } from "reactivity-store";

import { collectPreviewArtifacts, samePreviewArtifacts } from "../utils/preview-artifacts.js";

import type { PreviewArtifact } from "../utils/preview-artifacts.js";
import type { UIMessage } from "@tanstack/ai";

/**
 * Generated-file preview banner state. Collapsed as soon as artifacts exist; Ctrl+G opens it at a
 * fixed height and ←/→ navigate the list. Kept separate from chat input and the plan preview so the
 * modal previews can stay mutually exclusive.
 */
export const useArtifactPreview = createState(
  () => ({
    artifacts: [] as PreviewArtifact[],
    index: 0,
    open: false,
  }),
  {
    withActions: (state) => ({
      sync: (artifacts: PreviewArtifact[]) => {
        if (samePreviewArtifacts(state.artifacts, artifacts)) return;
        const previousPath = state.artifacts[state.index]?.path;
        const hadArtifacts = state.artifacts.length > 0;
        state.artifacts = artifacts;
        if (!artifacts.length) {
          state.open = false;
          state.index = 0;
          return;
        }
        if (previousPath) {
          const found = artifacts.findIndex((artifact) => artifact.path === previousPath);
          if (found >= 0) {
            state.index = found;
          } else {
            state.index = Math.min(state.index, artifacts.length - 1);
            if (state.open) state.open = false;
          }
        } else if (!hadArtifacts) {
          state.index = artifacts.length - 1;
        } else {
          state.index = Math.min(state.index, artifacts.length - 1);
        }
      },
      toggle: () => {
        if (state.artifacts.length > 0) state.open = !state.open;
      },
      hide: () => {
        state.open = false;
      },
      reset: () => {
        state.artifacts = [];
        state.index = 0;
        state.open = false;
      },
      next: () => {
        if (state.artifacts.length > 0) state.index = (state.index + 1) % state.artifacts.length;
      },
      prev: () => {
        if (state.artifacts.length > 0)
          state.index = (state.index - 1 + state.artifacts.length) % state.artifacts.length;
      },
    }),
    withDeepSelector: false,
    withStableSelector: true,
  }
);

/** Keep the preview store in lockstep with the active transcript's generated artifacts. */
export function usePreviewArtifacts(messages: readonly UIMessage[]): void {
  const artifacts = useMemo(() => collectPreviewArtifacts(messages), [messages]);
  useEffect(() => {
    useArtifactPreview.getActions().sync(artifacts);
  }, [artifacts]);
}
