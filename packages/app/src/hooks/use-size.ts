import { createState } from "reactivity-store";

import { getSize, useTerminalSize } from "./use-terminal-size.js";

export const useSize = createState(
  () => ({
    state: { screenHeight: 0, screenWidth: 0 },
  }),
  {
    withActions: (s) => {
      const useInitTerminalSize = useTerminalSize;

      const init = () => {
        if (typeof process !== "undefined") {
          const size = getSize(process.stdout);
          s.state.screenHeight = size.rows;
          s.state.screenWidth = size.columns;
        }
      };

      const setState = (state: { columns: number; rows: number }) => {
        s.state.screenWidth = state.columns;
        s.state.screenHeight = state.rows;
      };

      return {
        setState,
        useInitTerminalSize,
        init,
      };
    },
    withDeepSelector: false,

    withStableSelector: true,

    withNamespace: "useSize",
  }
);
