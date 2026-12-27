/**
 * Map MCP tool-result content into one ordered text transcript plus separate
 * image and audio attachment arrays.
 *
 * Base64 bytes are copied only into the attachment arrays; the text channel
 * carries short placeholders instead (`[image mime]`, `[audio mime]`,
 * `[resource uri]`), never payload bytes. Resource blobs are extracted as
 * media only when their MIME type is `image/*` or `audio/*`; embedded text is
 * inlined, and blob-only non-media resources degrade to a URI marker. Resource
 * links are rendered from uri/name/mimeType and are never fetched.
 * Unrecognized content items become an explicit `[unsupported MCP content:
 * type]` text row rather than being dropped.
 */

export interface McpMediaAttachment {
  mediaType: string;
  base64: string;
}

export interface MappedMcpToolContent {
  content: string;
  images: McpMediaAttachment[];
  audio: McpMediaAttachment[];
}

type McpContentItem = {
  type?: string | undefined;
  text?: string | undefined;
  data?: string | undefined;
  mimeType?: string | undefined;
  uri?: string | undefined;
  name?: string | undefined;
  resource?:
    | {
        uri?: string | undefined;
        text?: string | undefined;
        blob?: string | undefined;
        mimeType?: string | undefined;
      }
    | undefined;
};

function mediaTypeOf(item: McpContentItem, fallback: string): string {
  return item.mimeType || item.resource?.mimeType || fallback;
}

function isImageType(mediaType: string): boolean {
  return mediaType.startsWith("image/");
}

function isAudioType(mediaType: string): boolean {
  return mediaType.startsWith("audio/");
}

export function mapMcpToolContent(content: McpContentItem[]): MappedMcpToolContent {
  const texts: string[] = [];
  const images: McpMediaAttachment[] = [];
  const audio: McpMediaAttachment[] = [];

  for (const item of content) {
    const type = item.type ?? "text";
    if (type === "text") {
      texts.push(item.text ?? "");
      continue;
    }
    if (type === "image" && typeof item.data === "string") {
      const mediaType = mediaTypeOf(item, "image/png");
      images.push({ mediaType, base64: item.data });
      texts.push(`[image ${mediaType}]`);
      continue;
    }
    if (type === "audio" && typeof item.data === "string") {
      const mediaType = mediaTypeOf(item, "audio/wav");
      audio.push({ mediaType, base64: item.data });
      texts.push(`[audio ${mediaType}]`);
      continue;
    }
    if (type === "resource_link") {
      // Links are advertised by reference: render URI + available metadata as
      // one text row; the target is never fetched or inlined here.
      const uri = item.uri ?? "";
      const label = [item.name, item.mimeType].filter(Boolean).join(" · ");
      texts.push(label ? `[resource ${uri}] ${label}` : `[resource ${uri}]`);
      continue;
    }
    if (type === "resource" && item.resource) {
      const resource = item.resource;
      const uri = resource.uri ?? "";
      const mediaType = resource.mimeType ?? "";
      if (typeof resource.blob === "string" && isImageType(mediaType)) {
        images.push({ mediaType, base64: resource.blob });
        texts.push(`[image ${mediaType}]${uri ? ` ${uri}` : ""}`);
        continue;
      }
      if (typeof resource.blob === "string" && isAudioType(mediaType)) {
        audio.push({ mediaType, base64: resource.blob });
        texts.push(`[audio ${mediaType}]${uri ? ` ${uri}` : ""}`);
        continue;
      }
      if (typeof resource.text === "string") {
        texts.push(uri ? `[resource ${uri}]\n${resource.text}` : resource.text);
        continue;
      }
      texts.push(uri ? `[resource ${uri}]` : "[resource]");
      continue;
    }
    texts.push(`[unsupported MCP content: ${type}]`);
  }

  return { content: texts.join("\n"), images, audio };
}
