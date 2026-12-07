const sharedTextEncoder = new TextEncoder();
const sharedTextDecoder = new TextDecoder();

export class BinaryWriter {
    private buf: Uint8Array;
    private view: DataView;
    private len = 0;

    constructor(initialCapacity = 256) {
        this.buf = new Uint8Array(Math.max(32, initialCapacity));
        this.view = new DataView(this.buf.buffer);
    }

    private ensure(extra: number): void {
        const needed = this.len + extra;
        if (needed <= this.buf.byteLength) return;
        let nextCap = this.buf.byteLength * 2;
        while (nextCap < needed) nextCap *= 2;
        const next = new Uint8Array(nextCap);
        next.set(this.buf.subarray(0, this.len), 0);
        this.buf = next;
        this.view = new DataView(this.buf.buffer);
    }

    writeBool(v: boolean): void {
        this.writeU8(v ? 1 : 0);
    }

    writeU8(v: number): void {
        this.ensure(1);
        this.buf[this.len++] = v & 0xff;
    }

    writeU16(v: number): void {
        this.ensure(2);
        this.view.setUint16(this.len, v & 0xffff, false);
        this.len += 2;
    }

    writeU32(v: number): void {
        this.ensure(4);
        this.view.setUint32(this.len, v >>> 0, false);
        this.len += 4;
    }

    writeS32(v: number): void {
        this.ensure(4);
        this.view.setInt32(this.len, v | 0, false);
        this.len += 4;
    }

    writeU64(v: bigint): void {
        this.ensure(8);
        this.view.setBigUint64(this.len, v, false);
        this.len += 8;
    }

    writeUvarint(v: number): void {
        let value = v >>> 0;
        this.ensure(5);
        while (value >= 0x80) {
            this.buf[this.len++] = (value & 0x7f) | 0x80;
            value >>>= 7;
        }
        this.buf[this.len++] = value;
    }

    writeS64(v: number): void {
        this.ensure(8);
        this.view.setBigInt64(this.len, BigInt(Math.trunc(v)), false);
        this.len += 8;
    }

    writeF64(v: number): void {
        this.ensure(8);
        this.view.setFloat64(this.len, v, false);
        this.len += 8;
    }

    writeString(v: string): void {
        const encoded = sharedTextEncoder.encode(v);
        this.writeUvarint(encoded.byteLength);
        this.writeBytes(encoded);
    }

    writeBytesPrefixed(v: Uint8Array): void {
        this.writeUvarint(v.byteLength);
        this.writeBytes(v);
    }

    writeBytes(v: Uint8Array): void {
        if (v.byteLength === 0) return;
        this.ensure(v.byteLength);
        this.buf.set(v, this.len);
        this.len += v.byteLength;
    }

    stringByteLength(v: string): number {
        return sharedTextEncoder.encode(v).byteLength;
    }

    toBytes(): Uint8Array<ArrayBuffer> {
        return this.buf.slice(0, this.len);
    }
}

export class BinaryReader {
    private offset = 0;
    private readonly view: DataView;

    constructor(private readonly bytes: Uint8Array) {
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    readBool(): boolean {
        return this.readU8() !== 0;
    }

    readU8(): number {
        this.ensure(1);
        return this.bytes[this.offset++];
    }

    readU16(): number {
        this.ensure(2);
        const val = this.view.getUint16(this.offset, false);
        this.offset += 2;
        return val;
    }

    readU32(): number {
        this.ensure(4);
        const val = this.view.getUint32(this.offset, false);
        this.offset += 4;
        return val;
    }

    readS32(): number {
        this.ensure(4);
        const val = this.view.getInt32(this.offset, false);
        this.offset += 4;
        return val;
    }

    readU64(): bigint {
        this.ensure(8);
        const val = this.view.getBigUint64(this.offset, false);
        this.offset += 8;
        return val;
    }

    readUvarint(): number {
        let result = 0;
        let shift = 0;
        for (;;) {
            const next = this.readU8();
            result += (next & 0x7f) * Math.pow(2, shift);
            if ((next & 0x80) === 0) break;
            shift += 7;
            if (shift > 31) {
                throw new Error("uvarint overflow");
            }
        }
        return result >>> 0;
    }

    readS64(): number {
        this.ensure(8);
        const val = Number(this.view.getBigInt64(this.offset, false));
        this.offset += 8;
        return val;
    }

    readF64(): number {
        this.ensure(8);
        const val = this.view.getFloat64(this.offset, false);
        this.offset += 8;
        return val;
    }

    readString(): string {
        const len = this.readUvarint();
        if (len === 0) return "";
        this.ensure(len);
        const slice = this.bytes.subarray(this.offset, this.offset + len);
        this.offset += len;
        return sharedTextDecoder.decode(slice);
    }

    readBytesPrefixed(): Uint8Array {
        const len = this.readUvarint();
        return this.readBytes(len);
    }

    readBytes(len: number): Uint8Array {
        this.ensure(len);
        const out = this.bytes.slice(this.offset, this.offset + len);
        this.offset += len;
        return out;
    }

    readRemainingBytes(): Uint8Array {
        const out = this.bytes.slice(this.offset);
        this.offset = this.bytes.length;
        return out;
    }

    isAtEnd(): boolean {
        return this.offset >= this.bytes.length;
    }

    private ensure(length: number): void {
        if (length < 0 || this.offset + length > this.bytes.length) {
            throw new Error("binary frame out-of-bounds read");
        }
    }
}
