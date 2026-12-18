const zlib = require('zlib');
const crypto = require('crypto');

// CRC32 table for valid PNG chunk generation
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * (stride + 1);
        raw[rowStart] = 0; // filter type 0
        rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
    }

    const compressed = zlib.deflateSync(raw, { level: 6 });
    return Buffer.concat([
        signature,
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', compressed),
        makeChunk('IEND', Buffer.alloc(0))
    ]);
}

function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

function tryDecodePngRgba(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 33) return null;
    if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return null;

    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks = [];

    while (offset + 8 <= buffer.length) {
        const len = buffer.readUInt32BE(offset);
        const type = buffer.slice(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        if (dataStart + len + 4 > buffer.length) break;
        const data = buffer.slice(dataStart, dataStart + len);

        if (type === 'IHDR' && len >= 13) {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
        } else if (type === 'IDAT') {
            idatChunks.push(data);
        } else if (type === 'IEND') {
            break;
        }
        offset = dataStart + len + 4;
    }

    if (!width || !height || bitDepth !== 8 || ![2, 6].includes(colorType) || idatChunks.length === 0) {
        return null;
    }
    if (width * height > 4096 * 4096) return null;

    const bpp = colorType === 6 ? 4 : 3;
    const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = width * bpp;
    if (inflated.length < (stride + 1) * height) return null;

    const unfilt = Buffer.alloc(width * height * bpp);
    for (let y = 0; y < height; y++) {
        const filter = inflated[y * (stride + 1)];
        const rowIn = y * (stride + 1) + 1;
        const rowOut = y * stride;
        const prevRowOut = (y - 1) * stride;

        for (let x = 0; x < stride; x++) {
            const rawByte = inflated[rowIn + x];
            const left = x >= bpp ? unfilt[rowOut + x - bpp] : 0;
            const up = y > 0 ? unfilt[prevRowOut + x] : 0;
            const upLeft = (x >= bpp && y > 0) ? unfilt[prevRowOut + x - bpp] : 0;

            let val = rawByte;
            if (filter === 1) val = (rawByte + left) & 0xff;
            else if (filter === 2) val = (rawByte + up) & 0xff;
            else if (filter === 3) val = (rawByte + ((left + up) >> 1)) & 0xff;
            else if (filter === 4) val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
            unfilt[rowOut + x] = val;
        }
    }

    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0, j = 0; i < width * height; i++) {
        const src = i * bpp;
        rgba[j++] = unfilt[src];
        rgba[j++] = unfilt[src + 1];
        rgba[j++] = unfilt[src + 2];
        rgba[j++] = bpp === 4 ? unfilt[src + 3] : 255;
    }

    return { width, height, rgba };
}

function downsampleAndBlurRgba(srcWidth, srcHeight, srcRgba, gridW = 12, gridH = 8, outW = 240, outH = 160) {
    // Downsample to tiny irreversible grid
    const grid = new Float32Array(gridW * gridH * 3);
    for (let gy = 0; gy < gridH; gy++) {
        for (let gx = 0; gx < gridW; gx++) {
            const x0 = Math.floor((gx / gridW) * srcWidth);
            const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) / gridW) * srcWidth));
            const y0 = Math.floor((gy / gridH) * srcHeight);
            const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) / gridH) * srcHeight));
            let r = 0, g = 0, b = 0, count = 0;
            for (let y = y0; y < y1; y++) {
                for (let x = x0; x < x1; x++) {
                    const idx = (y * srcWidth + x) * 4;
                    r += srcRgba[idx];
                    g += srcRgba[idx + 1];
                    b += srcRgba[idx + 2];
                    count++;
                }
            }
            const gIdx = (gy * gridW + gx) * 3;
            grid[gIdx] = r / (count || 1);
            grid[gIdx + 1] = g / (count || 1);
            grid[gIdx + 2] = b / (count || 1);
        }
    }

    // Apply box blur across tiny grid
    const blurred = new Float32Array(grid.length);
    for (let gy = 0; gy < gridH; gy++) {
        for (let gx = 0; gx < gridW; gx++) {
            let r = 0, g = 0, b = 0, count = 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = Math.min(gridW - 1, Math.max(0, gx + dx));
                    const ny = Math.min(gridH - 1, Math.max(0, gy + dy));
                    const idx = (ny * gridW + nx) * 3;
                    r += grid[idx];
                    g += grid[idx + 1];
                    b += grid[idx + 2];
                    count++;
                }
            }
            const outIdx = (gy * gridW + gx) * 3;
            blurred[outIdx] = r / count;
            blurred[outIdx + 1] = g / count;
            blurred[outIdx + 2] = b / count;
        }
    }

    // Smooth bilinear upscale to preview dimensions
    const out = Buffer.alloc(outW * outH * 4);
    for (let y = 0; y < outH; y++) {
        const fy = (y / (outH - 1)) * (gridH - 1);
        const y0 = Math.floor(fy);
        const y1 = Math.min(gridH - 1, y0 + 1);
        const ty = fy - y0;

        for (let x = 0; x < outW; x++) {
            const fx = (x / (outW - 1)) * (gridW - 1);
            const x0 = Math.floor(fx);
            const x1 = Math.min(gridW - 1, x0 + 1);
            const tx = fx - x0;

            const i00 = (y0 * gridW + x0) * 3;
            const i10 = (y0 * gridW + x1) * 3;
            const i01 = (y1 * gridW + x0) * 3;
            const i11 = (y1 * gridW + x1) * 3;

            const outIdx = (y * outW + x) * 4;
            for (let c = 0; c < 3; c++) {
                const top = blurred[i00 + c] * (1 - tx) + blurred[i10 + c] * tx;
                const bot = blurred[i01 + c] * (1 - tx) + blurred[i11 + c] * tx;
                out[outIdx + c] = Math.round(Math.min(255, Math.max(0, top * (1 - ty) + bot * ty)));
            }
            out[outIdx + 3] = 255;
        }
    }

    return { width: outW, height: outH, rgba: out };
}

/**
 * Generates an atmospheric, irreversible low-resolution blurred PNG preview thumbnail.
 * Never embeds or leaks original full-resolution image data.
 */
function generateBlurredPreviewPng(sourceBuffer, seedText = 'neer-sanctuary', paletteOverride = null) {
    // If source is a valid PNG, downsample + blur its actual color field irreversibly
    if (Buffer.isBuffer(sourceBuffer)) {
        try {
            const decoded = tryDecodePngRgba(sourceBuffer);
            if (decoded) {
                const preview = downsampleAndBlurRgba(decoded.width, decoded.height, decoded.rgba, 10, 7, 240, 160);
                return encodeRgbaPng(preview.width, preview.height, preview.rgba);
            }
        } catch {
            // Fall through to deterministic atmospheric bokeh preview
        }
    }

    // Deterministic atmospheric frosted-bokeh PNG derived from hash (never exposes source bytes)
    const hash = crypto.createHash('sha256')
        .update(Buffer.isBuffer(sourceBuffer) ? sourceBuffer.slice(0, 4096) : String(seedText))
        .update(String(seedText))
        .digest();

    const defaultPalette = [
        [28 + (hash[0] % 40), 25 + (hash[1] % 35), 48 + (hash[2] % 55)],
        [75 + (hash[3] % 70), 68 + (hash[4] % 60), 145 + (hash[5] % 75)],
        [125 + (hash[6] % 80), 90 + (hash[7] % 65), 175 + (hash[8] % 60)],
        [195 + (hash[9] % 45), 165 + (hash[10] % 50), 140 + (hash[11] % 55)]
    ];
    const palette = paletteOverride || defaultPalette;

    const width = 240;
    const height = 160;
    const rgba = Buffer.alloc(width * height * 4);

    const orb1 = { x: 0.25 + (hash[12] / 255) * 0.25, y: 0.3 + (hash[13] / 255) * 0.3 };
    const orb2 = { x: 0.55 + (hash[14] / 255) * 0.3, y: 0.35 + (hash[15] / 255) * 0.35 };
    const orb3 = { x: 0.35 + (hash[16] / 255) * 0.3, y: 0.65 + (hash[17] / 255) * 0.2 };

    for (let y = 0; y < height; y++) {
        const ny = y / height;
        for (let x = 0; x < width; x++) {
            const nx = x / width;
            const d1 = Math.exp(-((nx - orb1.x) ** 2 + (ny - orb1.y) ** 2) * 5.5);
            const d2 = Math.exp(-((nx - orb2.x) ** 2 + (ny - orb2.y) ** 2) * 4.5);
            const d3 = Math.exp(-((nx - orb3.x) ** 2 + (ny - orb3.y) ** 2) * 6.0);

            const baseWeight = 1;
            const total = baseWeight + d1 * 1.4 + d2 * 1.4 + d3 * 1.2;
            const idx = (y * width + x) * 4;

            for (let c = 0; c < 3; c++) {
                const bg = palette[0][c] * (1 - ny * 0.35) + palette[1][c] * (ny * 0.35);
                const val = (bg * baseWeight + palette[1][c] * d1 * 1.4 + palette[2][c] * d2 * 1.4 + palette[3][c] * d3 * 1.2) / total;
                rgba[idx + c] = Math.round(Math.min(255, Math.max(0, val)));
            }
            rgba[idx + 3] = 255;
        }
    }

    return encodeRgbaPng(width, height, rgba);
}

/**
 * Generates an atmospheric, luminous placeholder PNG for demo sample cards.
 */
function generateDemoOriginalPng(title, subtitle, palette) {
    const width = 400;
    const height = 260;
    const rgba = Buffer.alloc(width * height * 4);
    const p = palette || [
        [72, 82, 138],
        [124, 118, 212],
        [186, 148, 244],
        [248, 214, 178]
    ];

    for (let y = 0; y < height; y++) {
        const ny = y / height;
        for (let x = 0; x < width; x++) {
            const nx = x / width;
            const horizon = 0.56 + 0.06 * Math.sin(nx * 5.2) + 0.03 * Math.cos(nx * 11.4);
            const sunGlow = Math.exp(-((nx - 0.62) ** 2 + (ny - 0.38) ** 2) * 5.2);
            const skyBlend = Math.min(1, Math.max(0, ny / horizon));
            const idx = (y * width + x) * 4;

            for (let c = 0; c < 3; c++) {
                let val;
                if (ny < horizon) {
                    // Sky gradient + warm sun/moon bloom
                    const sky = p[1][c] * (1 - skyBlend) + p[2][c] * skyBlend;
                    val = sky * (1 - sunGlow * 0.65) + p[3][c] * (sunGlow * 0.65);
                } else {
                    // Ridge / valley foreground with soft atmospheric mist
                    const groundBlend = Math.min(1, (ny - horizon) / (1 - horizon));
                    const ridge = p[0][c] * (0.65 + 0.35 * (1 - groundBlend)) + p[2][c] * (0.28 * (1 - groundBlend));
                    val = ridge * (1 - sunGlow * 0.35) + p[3][c] * (sunGlow * 0.35);
                }
                rgba[idx + c] = Math.round(Math.min(255, Math.max(0, val)));
            }
            rgba[idx + 3] = 255;
        }
    }

    return encodeRgbaPng(width, height, rgba);
}

module.exports = {
    encodeRgbaPng,
    generateBlurredPreviewPng,
    generateDemoOriginalPng
};
