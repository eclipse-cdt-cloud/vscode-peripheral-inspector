/********************************************************************************
 * Copyright (C) 2023 Marcel Ball, Arm Limited and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License as outlined in the LICENSE File
 ********************************************************************************/

import * as vscode from 'vscode';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { AddrRange, AddressRangesUtils } from './addrranges';

/** Has utility functions to read memory in chunks into a storage space */
export class MemUtils {
    /**
     * Make one or more memory reads and update values.
     * A merged chunk that throws is read again as the original register ranges
     * inside it. Only a range that still throws is marked failed, so a neighbor
     * that shares the chunk keeps its value and stays editable.
     *
     * @param startAddr The start address of the memory region. Everything else is relative to `startAddr`
     * @param specs The chunks of memory to read and and update. Addresses should be >= `startAddr`, Can have gaps, overlaps, etc.
     * @param storeTo This is where read-results go. The first element represents item at `startAddr`
     * @param failedAt Parallel to `storeTo`. A true entry means that byte's read threw. A later successful read clears it.
     * @param preciseRanges Register ranges before gap merging. Used to split a failed chunk.
     */
    public static async readMemoryChunks(
        session: vscode.DebugSession, startAddr: number, specs: AddrRange[], storeTo: number[],
        failedAt?: boolean[], preciseRanges?: AddrRange[]): Promise<Error[]> {
        const errors: Error[] = [];
        for (const spec of specs) {
            try {
                await MemUtils.readSingleRange(session, startAddr, spec, storeTo, failedAt, errors, false);
            } catch (e: unknown) {
                await MemUtils.onChunkFailed(session, startAddr, spec, storeTo, failedAt, preciseRanges, errors, e);
            }
        }
        return errors;
    }

    /**
     * Read one range. When `recordError` is false, a throw propagates so the caller can split the chunk.
     * When it is true, a throw is recorded and those bytes are marked failed.
     */
    private static async readSingleRange(
        session: vscode.DebugSession, startAddr: number, spec: AddrRange, storeTo: number[],
        failedAt: boolean[] | undefined, errors: Error[], recordError: boolean): Promise<void> {
        const memoryReference = '0x' + spec.base.toString(16);
        const request: DebugProtocol.ReadMemoryArguments = {
            memoryReference,
            count: spec.length
        };
        try {
            const responseBody = await session.customRequest('readMemory', request);
            const bytes = Buffer.from(responseBody?.data ?? '', 'base64');
            if (bytes.length !== spec.length) {
                throw new Error(`readMemory returned ${bytes.length} bytes, expected ${spec.length}`);
            }

            MemUtils.storeBytes(startAddr, spec.base, bytes, storeTo, failedAt);
        } catch (e: unknown) {
            if (!recordError) {
                throw e;
            }
            MemUtils.recordFailure(session, spec, e, errors);
            MemUtils.markReadFailed(failedAt, spec.base - startAddr, spec.length);
        }
    }

    /** Re-read each original register range inside a merged chunk that threw. */
    private static async onChunkFailed(
        session: vscode.DebugSession, startAddr: number, spec: AddrRange, storeTo: number[],
        failedAt: boolean[] | undefined, preciseRanges: AddrRange[] | undefined, errors: Error[], caught: unknown): Promise<void> {
        const clips = MemUtils.clipsInside(spec, preciseRanges);
        const sameAsChunk = clips.length === 1 && clips[0].base === spec.base && clips[0].length === spec.length;
        if (clips.length === 0 || sameAsChunk) {
            MemUtils.recordFailure(session, spec, caught, errors);
            MemUtils.markReadFailed(failedAt, spec.base - startAddr, spec.length);
            return;
        }
        for (const clip of clips) {
            await MemUtils.readSingleRange(session, startAddr, clip, storeTo, failedAt, errors, true);
        }
    }

    private static clipsInside(spec: AddrRange, preciseRanges: AddrRange[] | undefined): AddrRange[] {
        if (!preciseRanges || preciseRanges.length === 0) {
            return [];
        }
        const clips: AddrRange[] = [];
        const specEnd = spec.nxtAddr();
        for (const range of preciseRanges) {
            const start = Math.max(spec.base, range.base);
            const end = Math.min(specEnd, range.nxtAddr());
            if (end > start) {
                clips.push(new AddrRange(start, end - start));
            }
        }
        return clips;
    }

    private static storeBytes(startAddr: number, base: number, bytes: Buffer, storeTo: number[], failedAt: boolean[] | undefined): void {
        let dst = base - startAddr;
        for (const byte of bytes) {
            if (dst >= 0) {
                storeTo[dst] = byte;
                if (failedAt) {
                    failedAt[dst] = false;
                }
            }
            dst++;
        }
    }

    private static recordFailure(session: vscode.DebugSession, spec: AddrRange, caught: unknown, errors: Error[]): void {
        const err = caught ? caught.toString() : 'Unknown error';
        const memoryReference = '0x' + spec.base.toString(16);
        errors.push(new Error(`readMemory failed @ ${memoryReference} for ${spec.length} bytes: ${err}, session=${session.id}`));
    }

    /** Remember which bytes threw, without writing a numeric stand-in into the value buffer. */
    private static markReadFailed(failedAt: boolean[] | undefined, offset: number, length: number): void {
        if (!failedAt) {
            return;
        }
        for (let i = 0; i < length; i++) {
            const dst = offset + i;
            if (dst >= 0) {
                failedAt[dst] = true;
            }
        }
    }

    public static readMemory(session: vscode.DebugSession, startAddr: number, length: number, storeTo: number[]): Promise<Error[]> {
        const maxChunk = (4 * 1024);
        const ranges = AddressRangesUtils.splitIntoChunks([new AddrRange(startAddr, length)], maxChunk);
        return MemUtils.readMemoryChunks(session, startAddr, ranges, storeTo);
    }

    public static async writeMemory(session: vscode.DebugSession, startAddr: number, value: number, length: number): Promise<boolean> {
        const memoryReference = '0x' + startAddr.toString(16);
        const numbytes = length / 8;
        const bytes = new Uint8Array(numbytes);

        // Assumes little endian?
        value = value >>> 0;
        for (let i = 0; i < numbytes; i++) {
            const byte = value & 0xFF;
            bytes[i] = byte;
            value = value >>> 8;
        }

        const data = Buffer.from(bytes).toString('base64');
        const request: DebugProtocol.WriteMemoryArguments = {
            memoryReference,
            data
        };

        try {
            await session.customRequest('writeMemory', request);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } catch (e: any) {
            vscode.debug.activeDebugConsole.appendLine(`Failed to write @ ${memoryReference}: ${e.toString()}`);
            return false;
        }
        return true;
    }
}
