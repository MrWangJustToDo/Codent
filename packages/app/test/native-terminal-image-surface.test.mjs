import assert from "node:assert/strict";

import { NativeTerminalImageSurface } from "../dist/index.mjs";

const surface = new NativeTerminalImageSurface();
let notifications = 0;
const unsubscribe = surface.subscribe(() => notifications++);

assert.equal(surface.getSnapshot().protocol, null);
assert.equal(surface.getSnapshot().frame, null);
assert.equal(surface.getSnapshot().cellPixelWidth, null);
assert.equal(surface.getSnapshot().cellPixelHeight, null);

surface.setProtocol("kitty");
assert.equal(surface.getSnapshot().protocol, "kitty");
assert.equal(notifications, 1);

surface.setProtocol("kitty");
assert.equal(notifications, 1, "setting the same protocol does not notify");

surface.setCellPixelSize(9, 20);
assert.equal(surface.getSnapshot().cellPixelWidth, 9);
assert.equal(surface.getSnapshot().cellPixelHeight, 20);
assert.equal(notifications, 2);

surface.setCellPixelSize(9, 20);
assert.equal(notifications, 2, "setting the same cell size does not notify");

surface.setCellPixelSize(0, -1);
assert.equal(surface.getSnapshot().cellPixelWidth, null, "invalid cell dimensions drop to the fallback");
assert.equal(surface.getSnapshot().cellPixelHeight, null);
assert.equal(notifications, 3);

const data = new Uint8Array([137, 80, 78, 71]);
const frame = {
  version: "a:1",
  data,
  x: 1,
  y: 2,
  width: 20,
  height: 8,
  aspectRatio: 2.5,
};
surface.setFrame(frame);
assert.equal(surface.getSnapshot().frame, frame);
assert.equal(notifications, 4);

surface.setFrame({ ...frame });
assert.equal(notifications, 4, "an equal frame does not notify");
surface.setFrame({ ...frame, version: "b:2" });
assert.equal(notifications, 5, "a version change notifies");
surface.setFrame({ ...frame, version: "b:2", data: new Uint8Array([1, 2, 3]) });
assert.equal(notifications, 6, "a data change notifies");

surface.clear();
assert.equal(surface.getSnapshot().frame, null);
assert.equal(surface.getSnapshot().protocol, "kitty", "clearing the frame leaves the negotiated protocol intact");
assert.equal(notifications, 7);

unsubscribe();
surface.setFrame(frame);
assert.equal(notifications, 7, "unsubscribed listeners are not called");

// Placement is refreshed from live layout at host frame time, and equal geometry stays a no-op.
let row = 3;
const detach = surface.registerPlacement(() => surface.setFrame({ ...frame, y: row }));
surface.refreshPlacement();
assert.equal(surface.getSnapshot().frame.y, 3);
const revision = surface.getSnapshot().revision;
surface.refreshPlacement();
assert.equal(surface.getSnapshot().revision, revision, "unchanged layout does not schedule another image frame");
row = 8;
surface.refreshPlacement();
assert.equal(surface.getSnapshot().frame.y, 8, "sibling layout changes update without a component commit");
detach();
row = 10;
surface.refreshPlacement();
assert.equal(surface.getSnapshot().frame.y, 8, "unmounted layout readers are not called");
const oldDetach = surface.registerPlacement(() => surface.setFrame(frame));
const newDetach = surface.registerPlacement(() => surface.setFrame({ ...frame, y: 12 }));
oldDetach();
surface.refreshPlacement();
assert.equal(surface.getSnapshot().frame.y, 12, "old cleanup cannot unregister a newer preview");
newDetach();

console.log("native-terminal-image-surface — ok");
