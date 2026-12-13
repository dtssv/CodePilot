// Image input vocabulary: media-type table and byte ceiling shared by the
// read_image tool, workspace image mentions, and session prompt images. Pure
// data — leaf module with zero dependencies.

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB raw → ~27MB base64

export const IMAGE_MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
