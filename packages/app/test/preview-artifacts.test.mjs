import assert from "node:assert/strict";

import {
  ARTIFACT_PREVIEW_HEIGHT,
  collectPreviewArtifacts,
  samePreviewArtifacts,
  useArtifactPreview,
} from "../dist/index.mjs";

const toolCall = (id, output, name = "generate_image") => ({
  id: `m-${id}`,
  role: "assistant",
  parts: [{ type: "tool-call", id, name, state: "complete", output }],
});

// Generated image files are extracted with metadata, media types and stable order.
{
  const messages = [
    toolCall("img", {
      model: "image-model",
      files: [
        { path: "assets/generated/a.png", mimeType: "image/png", width: 1024, height: 1024, bytes: 1200 },
        { path: "assets/generated/b.png", mimeType: "image/png", width: 512, height: 512, bytes: 800 },
      ],
    }),
    {
      id: "m-read",
      role: "assistant",
      parts: [
        { type: "tool-call", id: "read", name: "read_file", state: "complete", output: { path: "src/openai.ts" } },
        {
          type: "tool-result",
          toolCallId: "video",
          content: JSON.stringify({ files: [{ path: "assets/clip.mp4", mimeType: "video/mp4", bytes: 2000 }] }),
        },
      ],
    },
    toolCall("partial", {
      success: false,
      files: [{ path: "assets/generated/a.png", mimeType: "image/png", width: 1024, height: 1024, bytes: 1300 }],
    }),
    toolCall("glob", { files: ["src/a.ts", "assets/other.png"] }, "glob"),
    toolCall("read", { type: "image", path: "assets/input.png", mimeType: "image/png", size: 123 }, "read_file"),
    toolCall("read-pdf", { type: "pdf", path: "docs/input.pdf", size: 456 }, "read_file"),
  ];
  const artifacts = collectPreviewArtifacts(messages);
  assert.deepEqual(
    artifacts.map((artifact) => artifact.path),
    ["assets/generated/a.png", "assets/generated/b.png", "assets/clip.mp4"],
    "only declared output files are shown, deduplicated by path"
  );
  assert.equal(artifacts[0].kind, "image");
  assert.equal(artifacts[0].bytes, 1300, "the latest metadata for a duplicate path wins");
  assert.equal(artifacts[1].width, 512);
  assert.equal(artifacts[2].kind, "video");
  assert.ok(samePreviewArtifacts(artifacts, collectPreviewArtifacts(messages)));

  const artifactsList = collectPreviewArtifacts([
    toolCall(
      "artifacts",
      { artifacts: [{ path: "assets/rendered.webp", mimeType: "image/webp; charset=binary" }] },
      "render_video"
    ),
  ]);
  assert.deepEqual(
    artifactsList.map((artifact) => [artifact.path, artifact.kind, artifact.mimeType]),
    [["assets/rendered.webp", "image", "image/webp"]]
  );

  const sparse = collectPreviewArtifacts([
    toolCall("rich", {
      files: [{ path: "assets/keep.png", mimeType: "image/png", width: 100, height: 80, bytes: 999 }],
    }),
    toolCall("sparse", { files: [{ path: "./assets/keep.png" }] }),
  ]);
  assert.deepEqual(
    sparse,
    [{ path: "assets/keep.png", kind: "image", mimeType: "image/png", width: 100, height: 80, bytes: 999 }],
    "a later sparse entry preserves earlier metadata and normalizes ./ paths"
  );

  const fallback = collectPreviewArtifacts([
    toolCall("generateEmpty", { files: [], path: "./assets/fallback.png", mimeType: "image/png" }),
    toolCall("textMime", { files: [{ path: "assets/text.png", mimeType: "text/plain; charset=utf-8" }] }),
    toolCall("svgParam", { files: [{ path: "assets/icon.svg", mimeType: "image/svg+xml; charset=utf-8" }] }),
    toolCall("pdfParam", { files: [{ path: "docs/a.pdf", mimeType: "application/pdf; charset=binary" }] }),
  ]);
  assert.deepEqual(
    fallback.map((artifact) => [artifact.path, artifact.kind]),
    [
      ["assets/fallback.png", "image"],
      ["assets/text.png", "file"],
      ["assets/icon.svg", "file"],
      ["docs/a.pdf", "document"],
    ]
  );

  const splitResult = collectPreviewArtifacts([
    {
      id: "m-call",
      role: "assistant",
      parts: [{ type: "tool-call", id: "read-split", name: "read_file", state: "complete", arguments: "{}" }],
    },
    {
      id: "m-result",
      role: "assistant",
      parts: [
        {
          type: "tool-result",
          toolCallId: "read-split",
          content: JSON.stringify({ type: "image", path: "photos/read.png", mimeType: "image/png" }),
        },
      ],
    },
  ]);
  assert.deepEqual(splitResult, [], "a separate read_file result still resolves its tool name");
}

// A top-level media path is accepted only when it is media; source edits stay out of the banner.
{
  const artifacts = collectPreviewArtifacts([
    toolCall("audio", { path: "assets/voice.mp3", mimeType: "audio/mpeg" }),
    toolCall("code", { path: "src/change.ts" }),
  ]);
  assert.deepEqual(
    artifacts.map((artifact) => artifact.path),
    ["assets/voice.mp3"]
  );
  assert.equal(artifacts[0].kind, "audio");
}

// Preview store: latest artifact selected, stable selection on additions, wrap-around navigation,
// and closing when the session has no artifacts.
{
  const actions = useArtifactPreview.getActions();
  const state = () => useArtifactPreview.getReadonlyState();
  const a = { path: "a.png", kind: "image" };
  const b = { path: "b.png", kind: "image" };
  const c = { path: "c.png", kind: "video" };
  actions.sync([a, b]);
  assert.equal(state().index, 1, "the latest generated file is selected initially");
  assert.equal(state().open, false);
  actions.toggle();
  assert.equal(state().open, true);
  actions.next();
  assert.equal(state().index, 0, "right arrow wraps to the first artifact");
  actions.prev();
  assert.equal(state().index, 1, "left arrow wraps back");
  actions.sync([a, b, c]);
  assert.equal(state().index, 1, "a new artifact does not move the current selection");
  assert.equal(state().open, true);
  actions.next();
  assert.equal(state().index, 2);
  actions.sync([c]);
  assert.equal(state().index, 0);
  assert.equal(state().open, true, "a remaining artifact keeps the preview open");
  actions.sync([a]);
  assert.equal(state().open, false, "removing the selected artifact closes the preview");
  actions.toggle();
  actions.reset();
  assert.equal(state().artifacts.length, 0);
  assert.equal(state().open, false);
  actions.toggle();
  actions.next();
  actions.prev();
  assert.equal(state().index, 0, "empty-store actions are no-ops");
  assert.ok(ARTIFACT_PREVIEW_HEIGHT >= 8 && ARTIFACT_PREVIEW_HEIGHT <= 20, "fixed preview height is reasonable");
}

console.log("preview-artifacts validation passed");
