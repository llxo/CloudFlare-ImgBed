/**
 * 快速解析二进制头部图片的真实尺寸（专用于 Document 原图，零外部依赖）
 * 支持 PNG / JPEG / GIF / WebP / BMP
 */
export function parseImageDimensions(buffer) {
    if (!buffer || buffer.byteLength < 8) return null;
    try {
        const view = new DataView(buffer);
        const uint8 = new Uint8Array(buffer);

        // PNG (89 50 4E 47)
        if (uint8[0] === 0x89 && uint8[1] === 0x50 && uint8[2] === 0x4E && uint8[3] === 0x47) {
            if (buffer.byteLength >= 24) {
                return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
            }
            return null;
        }

        // JPEG (FF D8 FF)
        if (uint8[0] === 0xFF && uint8[1] === 0xD8 && uint8[2] === 0xFF) {
            let offset = 2;
            const len = buffer.byteLength;
            while (offset < len - 1) {
                // 跳过连续 0xFF 填充字节
                while (offset < len && uint8[offset] === 0xFF) {
                    offset++;
                }
                if (offset >= len) break;

                const marker = uint8[offset++];
                // EOI / SOS 之后为压缩图像数据，无需继续解析头部段
                if (marker === 0xD9 || marker === 0xDA) break;
                // 独立无长度标记 (TEM, RST0-RST7, SOI)
                if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
                    continue;
                }

                if (offset + 2 > len) break;
                const segLen = view.getUint16(offset, false);
                if (segLen < 2) return null;

                // SOF0-SOF3, SOF5-SOF7, SOF9-SOF11, SOF13-SOF15
                const isSof = (marker >= 0xC0 && marker <= 0xCF) &&
                    marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
                if (isSof) {
                    if (offset + 7 > len) return null;
                    return {
                        height: view.getUint16(offset + 3, false),
                        width: view.getUint16(offset + 5, false)
                    };
                }

                offset += segLen;
            }
            return null;
        }

        // GIF (GIF87a / GIF89a)
        if (uint8[0] === 0x47 && uint8[1] === 0x49 && uint8[2] === 0x46) {
            if (buffer.byteLength >= 10) {
                return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
            }
            return null;
        }

        // WebP (RIFF....WEBP)
        if (uint8[0] === 0x52 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x46 &&
            uint8[8] === 0x57 && uint8[9] === 0x45 && uint8[10] === 0x42 && uint8[11] === 0x50) {
            if (uint8[12] === 0x56 && uint8[13] === 0x50 && uint8[14] === 0x38 && uint8[15] === 0x20) {
                if (buffer.byteLength >= 30) {
                    return { width: view.getUint16(26, true) & 0x3FFF, height: view.getUint16(28, true) & 0x3FFF };
                }
            }
            if (uint8[12] === 0x56 && uint8[13] === 0x50 && uint8[14] === 0x38 && uint8[15] === 0x4C) {
                if (buffer.byteLength >= 25) {
                    const bits = view.getUint32(21, true);
                    return { width: (bits & 0x3FFF) + 1, height: ((bits >> 14) & 0x3FFF) + 1 };
                }
            }
            if (uint8[12] === 0x56 && uint8[13] === 0x50 && uint8[14] === 0x38 && uint8[15] === 0x58) {
                if (buffer.byteLength >= 30) {
                    return {
                        width: (uint8[24] | (uint8[25] << 8) | (uint8[26] << 16)) + 1,
                        height: (uint8[27] | (uint8[28] << 8) | (uint8[29] << 16)) + 1
                    };
                }
            }
            return null;
        }

        // BMP (BM)
        if (uint8[0] === 0x42 && uint8[1] === 0x4D && buffer.byteLength >= 26) {
            return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
        }

        return null;
    } catch (_) {
        return null;
    }
}
