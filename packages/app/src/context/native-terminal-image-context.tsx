import { createContext, useContext, useSyncExternalStore } from "react";

import type { NativeTerminalImageSurface } from "../utils/native-terminal-image-surface.js";
import type { ReactNode } from "react";

const NativeTerminalImageSurfaceContext = createContext<NativeTerminalImageSurface | null>(null);

export interface NativeTerminalImageSurfaceProviderProps {
  surface: NativeTerminalImageSurface;
  children: ReactNode;
}

export function NativeTerminalImageSurfaceProvider({ surface, children }: NativeTerminalImageSurfaceProviderProps) {
  return (
    <NativeTerminalImageSurfaceContext.Provider value={surface}>{children}</NativeTerminalImageSurfaceContext.Provider>
  );
}

export function useNativeTerminalImageSurface(): NativeTerminalImageSurface | null {
  return useContext(NativeTerminalImageSurfaceContext);
}

export function useNativeTerminalImageSnapshot() {
  const surface = useNativeTerminalImageSurface();
  return useSyncExternalStore(
    surface?.subscribe ?? subscribeNothing,
    surface?.getSnapshot ?? getEmptySnapshot,
    surface?.getSnapshot ?? getEmptySnapshot
  );
}

const emptySnapshot = Object.freeze({
  protocol: null,
  frame: null,
  cellPixelWidth: null,
  cellPixelHeight: null,
  revision: 0,
});

function subscribeNothing(): () => void {
  return () => {};
}

function getEmptySnapshot() {
  return emptySnapshot;
}
