import assert from "node:assert/strict";

import { encodeTerminalImageFrame } from "../dist/terminal-image-output.mjs";

const ESC = "\u001b";
const BEL = "\u0007";

const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const kitty = {
  protocol: "kitty",
  imageId: 42,
  version: "sample",
  data,
  x: 3,
  y: 4,
  columns: 20,
  rows: 8,
  aspectRatio: 2.5,
};
const kittyOutput = encodeTerminalImageFrame(kitty, null);
assert.ok(kittyOutput.includes(`${ESC}[5;4H`));
assert.ok(
  kittyOutput.includes("a=T,f=100,i=42,C=1,q=2,c=20,r=4,m=0;iVBORw=="),
  "wide images constrain both columns and rows using the cell pixel aspect"
);
assert.ok(kittyOutput.endsWith(`${ESC}[u`));
assert.ok(encodeTerminalImageFrame(null, kitty).includes("d=I,i=42,q=2"));

const portraitOutput = encodeTerminalImageFrame({ ...kitty, aspectRatio: 0.5 }, null);
assert.ok(
  portraitOutput.includes("a=T,f=100,i=42,C=1,q=2,c=8,r=8,m=0;iVBORw=="),
  "tall images constrain both dimensions inside the cell box"
);
assert.ok(!portraitOutput.includes("c=20"));

// Reported 9×20 cells produce a different fit from the 1:2 fallback; neither may exceed the box.
const reportedCells = encodeTerminalImageFrame(
  { ...kitty, columns: 50, rows: 20, aspectRatio: 2.5, cellPixelWidth: 9, cellPixelHeight: 20 },
  null
);
assert.ok(reportedCells.includes("c=50,r=9,"), "reported cell pixels drive the Kitty cell fit");

for (const aspectRatio of [0.05, 0.5, 1, 2.5, 20]) {
  for (const cell of [
    { cellPixelWidth: undefined, cellPixelHeight: undefined },
    { cellPixelWidth: 9, cellPixelHeight: 20 },
    { cellPixelWidth: 12, cellPixelHeight: 24 },
  ]) {
    const output = encodeTerminalImageFrame({ ...kitty, columns: 20, rows: 8, aspectRatio, ...cell }, null);
    const match = output.match(/c=(\d+),r=(\d+)/);
    assert.ok(match, "Kitty placement always specifies both cell dimensions");
    assert.ok(Number(match[1]) >= 1 && Number(match[1]) <= 20, `columns stay within the box for ${aspectRatio}`);
    assert.ok(Number(match[2]) >= 1 && Number(match[2]) <= 8, `rows stay within the box for ${aspectRatio}`);
  }
}

const iterm = { ...kitty, protocol: "iterm2" };
const itermOutput = encodeTerminalImageFrame(iterm, null);
assert.ok(itermOutput.includes(`${ESC}]1337;File=inline=1;width=20;height=8`));
assert.ok(itermOutput.endsWith(`${BEL}${ESC}[u`));
assert.ok(encodeTerminalImageFrame(null, iterm).includes(`${ESC}[8;4H${ESC}[20X`));

const itermLarge = encodeTerminalImageFrame({ ...iterm, data: new Uint8Array(800_000) }, null);
assert.ok(itermLarge.includes("MultipartFile=inline=1;"));
assert.equal(itermLarge.split(`${ESC}]1337;FilePart=`).length - 1, 2);
assert.ok(itermLarge.includes(`${ESC}]1337;FileEnd${BEL}`));

const replaced = encodeTerminalImageFrame({ ...kitty, imageId: 43 }, kitty);
assert.ok(replaced.indexOf("d=I,i=42,q=2") < replaced.indexOf("i=43"));

const crossProtocol = encodeTerminalImageFrame(iterm, kitty);
assert.ok(crossProtocol.includes("d=I,i=42,q=2"), "cross-protocol replacement clears the previous Kitty image");

const largeData = new Uint8Array(7000).fill(0x61);
const largeOutput = encodeTerminalImageFrame({ ...kitty, data: largeData }, null);
assert.equal(largeOutput.split(`${ESC}_G`).length - 1, 3);
assert.ok(largeOutput.includes("q=2,m=1;"));
assert.ok(largeOutput.includes("q=2,m=0;"));

console.log("validate:terminal-image-output — ok");
