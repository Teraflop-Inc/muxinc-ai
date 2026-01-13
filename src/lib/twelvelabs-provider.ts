import Mux from "@mux/mux-node";
import { TwelveLabs } from "twelvelabs-js";

import env from "@mux/ai/env";
import { getMuxCredentialsFromEnv } from "@mux/ai/lib/client-factory";
import { getPlaybackIdForAsset } from "@mux/ai/lib/mux-assets";
import { withRetry } from "@mux/ai/lib/retry";
import { getMuxSigningContextFromEnv, signUrl } from "@mux/ai/lib/url-signing";
import type { ChunkEmbedding, MuxAIOptions } from "@mux/ai/types";

// ─────────────────────────────────────────────────────────────────────────────
// Client
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Creates a Twelve Labs client instance.
 * Fetches API key from environment variables.
 */
export function createTwelveLabsClient(): TwelveLabs {
  const apiKey = env.TWELVE_LABS_API_KEY;
  if (!apiKey) {
    throw new Error("Missing TWELVE_LABS_API_KEY. Set TWELVE_LABS_API_KEY in your environment.");
  }
  return new TwelveLabs({ apiKey });
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** Mux static rendition resolution options. */
export type MuxResolution = "highest" | "2160p" | "1440p" | "1080p" | "720p" | "540p" | "480p" | "360p" | "270p";

/** Configuration accepted by `indexVideoWithTwelveLabs`. */
export interface TwelveLabsIndexOptions extends MuxAIOptions {
  /** Twelve Labs index ID to use. If not provided, will check asset metadata or create new index. */
  indexId?: string;
  /** Name for a new index if one needs to be created (defaults to "mux-ai-videos"). */
  indexName?: string;
  /** Engines to enable for the index (defaults to marengo3.0 and pegasus1.2). */
  engines?: string[];
  /** Engine options for each engine (defaults to visual and audio). */
  engineOptions?: ("visual" | "audio" | "conversation")[];
  /** Video resolution to use for upload (defaults to "1080p"). */
  resolution?: MuxResolution;
}

/** Result returned from `indexVideoWithTwelveLabs`. */
export interface TwelveLabsIndexResult {
  assetId: string;
  indexId: string;
  videoId: string;
  status: string;
  /** Twelve Labs task ID for the indexing job. */
  taskId: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const TWELVE_LABS_INDEX_METADATA_KEY = "twelvelabs_index_id";
const TWELVE_LABS_VIDEO_METADATA_KEY = "twelvelabs_video_id";

const STATIC_RENDITION_POLL_INTERVAL_MS = 5000;
const STATIC_RENDITION_MAX_ATTEMPTS = 60; // ~5 minutes

// ─────────────────────────────────────────────────────────────────────────────
// Implementation
// ─────────────────────────────────────────────────────────────────────────────

async function sleep(ms: number): Promise<void> {
  "use step";
  await new Promise(resolve => setTimeout(resolve, ms));
}

export function getMp4StaticRendition(asset: Mux.Video.Asset, resolution?: MuxResolution) {
  const files = asset.static_renditions?.files;
  if (!files || files.length === 0) {
    return undefined;
  }

  // If no resolution specified, find any ready MP4
  if (!resolution) {
    return files.find(rendition => rendition.status === "ready" && rendition.ext === "mp4");
  }

  // Map resolution to expected file name
  const fileName = resolution === "highest" ? "highest.mp4" : `${resolution}.mp4`;

  return files.find(
    rendition => rendition.name === fileName && rendition.status === "ready",
  );
}

export function hasReadyMp4StaticRendition(asset: Mux.Video.Asset, resolution?: MuxResolution) {
  return Boolean(getMp4StaticRendition(asset, resolution));
}

async function requestMp4StaticRendition(assetId: string, resolution: MuxResolution): Promise<void> {
  "use step";
  const { muxTokenId, muxTokenSecret } = getMuxCredentialsFromEnv();
  const mux = new Mux({
    tokenId: muxTokenId,
    tokenSecret: muxTokenSecret,
  });

  try {
    await mux.video.assets.createStaticRendition(assetId, {
      resolution,
    });
  } catch (error: unknown) {
    const err = error as { status?: number; statusCode?: number; error?: { messages?: string[] }; message?: string };
    const statusCode = err?.status ?? err?.statusCode;
    const messages = err?.error?.messages;
    const alreadyDefined =
      messages?.some(message => message.toLowerCase().includes("already defined")) ??
      err?.message?.toLowerCase().includes("already defined");

    if (statusCode === 409 || alreadyDefined) {
      return; // Already exists
    }

    const message = error instanceof Error ? error.message : "Unknown error";
    throw new Error(`Failed to request static rendition from Mux: ${message}`);
  }
}

export async function waitForMp4StaticRendition({
  assetId,
  initialAsset,
  resolution,
}: {
  assetId: string;
  initialAsset: Mux.Video.Asset;
  resolution: MuxResolution;
}): Promise<Mux.Video.Asset> {
  "use step";
  const { muxTokenId, muxTokenSecret } = getMuxCredentialsFromEnv();
  const mux = new Mux({
    tokenId: muxTokenId,
    tokenSecret: muxTokenSecret,
  });

  let currentAsset = initialAsset;

  if (hasReadyMp4StaticRendition(currentAsset, resolution)) {
    return currentAsset;
  }

  const status = currentAsset.static_renditions?.status ?? "not_requested";

  if (status === "not_requested" || status === undefined) {
    await requestMp4StaticRendition(assetId, resolution);
  } else if (status === "errored") {
    await requestMp4StaticRendition(assetId, resolution);
  }

  for (let attempt = 1; attempt <= STATIC_RENDITION_MAX_ATTEMPTS; attempt++) {
    await sleep(STATIC_RENDITION_POLL_INTERVAL_MS);
    currentAsset = await mux.video.assets.retrieve(assetId);

    if (hasReadyMp4StaticRendition(currentAsset, resolution)) {
      return currentAsset;
    }

    const currentStatus = currentAsset.static_renditions?.status || "unknown";

    if (currentStatus === "errored") {
      throw new Error(
        "Mux failed to create the static rendition for this asset. Please check the asset in the Mux dashboard.",
      );
    }
  }

  throw new Error(
    "Timed out waiting for the static rendition to become ready. Please try again in a moment.",
  );
}

async function getOrCreateTwelveLabsIndex(
  options: TwelveLabsIndexOptions,
): Promise<string> {
  "use step";
  const client = createTwelveLabsClient();

  // If indexId provided, verify it exists
  if (options.indexId) {
    await client.indexes.retrieve(options.indexId);
    return options.indexId;
  }

  // Check for existing index by name
  const indexName = options.indexName || "mux-ai-videos";
  const existingIndexes = await client.indexes.list({ indexName });

  if (existingIndexes.data.length > 0 && existingIndexes.data[0].id) {
    return existingIndexes.data[0].id;
  }

  // Create new index
  const engines = options.engines || ["marengo3.0", "pegasus1.2"];
  const engineOptions = options.engineOptions || ["visual", "audio"];

  const newIndex = await client.indexes.create({
    indexName,
    models: engines.map(name => ({
      modelName: name,
      modelOptions: engineOptions,
    })),
    addons: ["thumbnail"],
  });

  if (!newIndex.id) {
    throw new Error("Failed to create Twelve Labs index");
  }

  return newIndex.id;
}

const TASK_POLL_INTERVAL_MS = 5000;
const TASK_MAX_ATTEMPTS = 360; // ~30 minutes

async function uploadVideoToTwelveLabs({
  indexId,
  videoUrl,
}: {
  indexId: string;
  videoUrl: string;
}): Promise<{ taskId: string; videoId: string; status: string }> {
  "use step";
  const client = createTwelveLabsClient();

  // Create indexing task with video URL
  const createResponse = await client.tasks.create({
    indexId,
    videoUrl,
  });

  const taskId = createResponse.id;
  if (!taskId) {
    throw new Error("No task ID returned from Twelve Labs");
  }

  // Poll for completion
  for (let attempt = 1; attempt <= TASK_MAX_ATTEMPTS; attempt++) {
    await sleep(TASK_POLL_INTERVAL_MS);
    const task = await client.tasks.retrieve(taskId);

    if (task.status === "ready") {
      const videoId = task.videoId;
      if (!videoId) {
        throw new Error("No video ID returned from Twelve Labs after indexing");
      }
      return { taskId, videoId, status: task.status };
    }

    if (task.status === "failed") {
      throw new Error(`Twelve Labs indexing failed`);
    }
  }

  throw new Error("Timed out waiting for Twelve Labs indexing to complete");
}

async function updateMuxAssetMetadata(
  assetId: string,
  indexId: string,
  videoId: string,
): Promise<void> {
  "use step";
  const { muxTokenId, muxTokenSecret } = getMuxCredentialsFromEnv();
  const mux = new Mux({
    tokenId: muxTokenId,
    tokenSecret: muxTokenSecret,
  });

  // Get current passthrough metadata
  const asset = await mux.video.assets.retrieve(assetId);
  let passthrough: Record<string, string> = {};

  if (asset.passthrough) {
    try {
      passthrough = JSON.parse(asset.passthrough);
    } catch {
      // If not JSON, create new object
    }
  }

  // Add Twelve Labs IDs
  passthrough[TWELVE_LABS_INDEX_METADATA_KEY] = indexId;
  passthrough[TWELVE_LABS_VIDEO_METADATA_KEY] = videoId;

  // Update asset
  await mux.video.assets.update(assetId, {
    passthrough: JSON.stringify(passthrough),
  });
}

/**
 * Gets Twelve Labs video ID from Mux asset metadata if already indexed.
 */
export function getTwelveLabsVideoIdFromAsset(asset: Mux.Video.Asset): string | undefined {
  if (!asset.passthrough) {
    return undefined;
  }

  try {
    const passthrough = JSON.parse(asset.passthrough);
    return passthrough[TWELVE_LABS_VIDEO_METADATA_KEY];
  } catch {
    return undefined;
  }
}

/**
 * Gets Twelve Labs index ID from Mux asset metadata if already indexed.
 */
export function getTwelveLabsIndexIdFromAsset(asset: Mux.Video.Asset): string | undefined {
  if (!asset.passthrough) {
    return undefined;
  }

  try {
    const passthrough = JSON.parse(asset.passthrough);
    return passthrough[TWELVE_LABS_INDEX_METADATA_KEY];
  } catch {
    return undefined;
  }
}

/**
 * Ensures a Mux video is indexed on Twelve Labs and returns the video ID.
 * If already indexed, returns the cached video ID. Otherwise indexes first.
 *
 * @param assetId - Mux asset ID
 * @param options - Index options
 * @returns Twelve Labs video ID
 */
export async function ensureTwelveLabsVideoId(
  assetId: string,
  options: TwelveLabsIndexOptions = {},
): Promise<string> {
  const result = await indexVideoWithTwelveLabs(assetId, options);
  return result.videoId;
}

/**
 * Indexes a Mux video asset on the Twelve Labs platform.
 *
 * This workflow:
 * 1. Checks if the video is already indexed (via Mux asset metadata)
 * 2. Ensures MP4 static rendition is available for the asset
 * 3. Creates or retrieves a Twelve Labs index
 * 4. Uploads the video to Twelve Labs for indexing
 * 5. Waits for indexing to complete
 * 6. Stores Twelve Labs video ID in Mux asset metadata
 *
 * @param assetId - Mux asset ID
 * @param options - Configuration options
 * @returns Index result with Twelve Labs video ID
 *
 * @example
 * ```typescript
 * const result = await indexVideoWithTwelveLabs("asset-id");
 * console.log(`Video indexed: ${result.videoId}`);
 *
 * // Now you can search or analyze the video
 * const searchResults = await searchVideoWithTwelveLabs(result.videoId, "bunny");
 * ```
 */
export async function indexVideoWithTwelveLabs(
  assetId: string,
  options: TwelveLabsIndexOptions = {},
): Promise<TwelveLabsIndexResult> {
  "use workflow";
  const { resolution = "720p" } = options;

  // Fetch asset and playback ID
  const { asset: assetData, playbackId, policy } = await getPlaybackIdForAsset(assetId);

  // Check if already indexed
  const existingVideoId = getTwelveLabsVideoIdFromAsset(assetData);
  const existingIndexId = getTwelveLabsIndexIdFromAsset(assetData);

  if (existingVideoId && existingIndexId) {
    return {
      assetId,
      indexId: existingIndexId,
      videoId: existingVideoId,
      status: "already_indexed",
      taskId: "",
    };
  }

  // Resolve signing context for signed playback IDs
  const signingContext = getMuxSigningContextFromEnv();
  if (policy === "signed" && !signingContext) {
    throw new Error(
      "Signed playback ID requires signing credentials. " +
      "Provide muxSigningKey and muxPrivateKey in options or set MUX_SIGNING_KEY and MUX_PRIVATE_KEY environment variables.",
    );
  }

  // Ensure MP4 static rendition is available
  let currentAsset = assetData;

  // First check if any ready MP4 rendition exists
  let rendition = getMp4StaticRendition(currentAsset);

  if (!rendition) {
    // No ready rendition, try to request one with specified resolution
    currentAsset = await waitForMp4StaticRendition({
      assetId,
      initialAsset: currentAsset,
      resolution,
    });
    rendition = getMp4StaticRendition(currentAsset);
  }

  if (!rendition?.name) {
    throw new Error("No MP4 static rendition available for this asset");
  }

  // Build video URL (signed if needed)
  let videoUrl = `https://stream.mux.com/${playbackId}/${rendition.name}`;
  if (policy === "signed" && signingContext) {
    videoUrl = await signUrl(videoUrl, playbackId, signingContext, "video");
  }

  // Get or create Twelve Labs index
  const indexId = options.indexId || env.TWELVE_LABS_INDEX_ID || existingIndexId || await getOrCreateTwelveLabsIndex(options);

  // Upload video to Twelve Labs
  const { taskId, videoId, status } = await uploadVideoToTwelveLabs({
    indexId,
    videoUrl,
  });

  // Store Twelve Labs IDs in Mux asset metadata
  await updateMuxAssetMetadata(assetId, indexId, videoId);

  return {
    assetId,
    indexId,
    videoId,
    status,
    taskId,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Video Embeddings
// ─────────────────────────────────────────────────────────────────────────────

/** Video segment for Twelve Labs embedding. */
export interface VideoSegment {
  id: string;
  startTime: number;
  endTime: number;
}

/**
 * Creates video segments for embedding based on duration.
 */
export function createVideoSegments(
  duration: number,
  segmentDuration: number,
  segmentOverlap: number,
): VideoSegment[] {
  const segments: VideoSegment[] = [];
  const step = segmentDuration - segmentOverlap;
  let startTime = 0;
  let index = 0;

  while (startTime < duration) {
    const endTime = Math.min(startTime + segmentDuration, duration);
    segments.push({
      id: `segment-${index}`,
      startTime,
      endTime,
    });
    startTime += step;
    index++;
  }

  return segments;
}

/**
 * Generates embedding for a video segment using Twelve Labs.
 */
export async function generateTwelveLabsSegmentEmbedding({
  videoUrl,
  segment,
}: {
  videoUrl: string;
  segment: VideoSegment;
}): Promise<ChunkEmbedding> {
  "use step";

  const client = createTwelveLabsClient();
  const response = await withRetry(async () => {
    const result = await client.embed.v2.create({
      inputType: "video",
      modelName: "marengo3.0",
      video: {
        mediaSource: {
          url: videoUrl,
        },
        startSec: segment.startTime,
        endSec: segment.endTime,
        embeddingOption: ["visual", "audio"],
      },
    });

    if (!result.data?.[0]?.embedding) {
      throw new Error("No embedding returned from Twelve Labs");
    }

    return result.data[0].embedding;
  });

  return {
    chunkId: segment.id,
    embedding: response,
    metadata: {
      startTime: segment.startTime,
      endTime: segment.endTime,
      tokenCount: 0, // Not applicable for video embeddings
    },
  };
}
