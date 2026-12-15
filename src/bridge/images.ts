/**
 * 图片字节识别小工具。
 *
 * 不信任 OneBot 给的声明类型，统一按 magic bytes 判断（只放行 png/jpeg/gif/webp）。
 */

/** 识别常见图片格式，未知返回 undefined。 */
export function sniffImageMediaType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 12) return undefined;
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  // GIF: 47 49 46 38
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  // WEBP: 52 49 46 46 ... 57 45 42 50
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

/** 解 `base64://` 前缀（OneBot 常见返回形态之一）。 */
export function decodeBase64Uri(value: string): Uint8Array | undefined {
  const prefix = 'base64://';
  if (!value.startsWith(prefix)) return undefined;
  try {
    return new Uint8Array(Buffer.from(value.slice(prefix.length), 'base64'));
  } catch {
    return undefined;
  }
}

/** 判断字符串是否指向 http(s) 资源。 */
export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}
