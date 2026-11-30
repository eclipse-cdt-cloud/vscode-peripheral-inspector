/********************************************************************************
 * Copyright (C) 2023 Marcel Ball, Arm Limited and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License as outlined in the LICENSE File
 ********************************************************************************/

import * as vscode from 'vscode';
import { AddrRange, BitRange } from '../../../addrranges';
import { AccessType, EnumerationMap, FieldOptions, ReadActionType } from '../../../api-types';
import { NodeSetting } from '../../../common';
import { NumberFormat } from '../../../common/format';
import { PeripheralFieldNodeDTO } from '../../../common/peripheral-dto';
import { parseInteger } from '../../../utils';
import { PeripheralBaseNode, UpdateDataContext } from './base-node';
import { PeripheralRegisterNode } from './peripheral-register-node';

export class PeripheralFieldNode extends PeripheralBaseNode {
    public session: vscode.DebugSession | undefined;
    public readonly name: string;
    public readonly description: string;
    public readonly offset: number;
    public readonly width: number;
    public readonly accessType: AccessType;
    public readonly readAction?: ReadActionType;

    private enumeration: EnumerationMap | undefined;
    private enumerationValues: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private enumerationMap: any;
    private previousValue?: number;
    private currentValue?: number;
    /** Mirrors the parent register. A failed register read makes this field read-only in the view. */
    public readFailed = false;

    constructor(public parent: PeripheralRegisterNode, protected options: FieldOptions) {
        super(parent);

        this.name = options.name;
        this.description = options.description;
        this.offset = options.offset;
        this.width = options.width;
        this.readAction = options.readAction;

        if (!options.accessType) {
            this.accessType = parent.accessType;
        } else {
            if (parent.accessType === AccessType.ReadOnly && options.accessType !== AccessType.ReadOnly) {
                this.accessType = AccessType.ReadOnly;
            } else if (parent.accessType === AccessType.WriteOnly && options.accessType !== AccessType.WriteOnly) {
                this.accessType = AccessType.WriteOnly;
            } else {
                this.accessType = options.accessType;
            }
        }

        if (options.enumeration) {
            this.setEnumeration(options.enumeration);
        }

        this.parent.addChild(this);
    }

    private setEnumeration(enumeration: EnumerationMap) {
        this.enumeration = enumeration;
        this.enumerationMap = {};
        this.enumerationValues = [];

        for (const key in enumeration) {
            const name = enumeration[key].name;

            this.enumerationValues.push(name);
            this.enumerationMap[name] = key;
        }
    }

    private getCurrentValue(): number {
        return this.parent.extractBits(this.offset, this.width);
    }

    private getResetValue(): number {
        return this.parent.extractBitsFromReset(this.offset, this.width);
    }

    public getEnumerationValue(value: number): string | undefined {
        if (!this.enumeration) {
            return undefined;
        }

        if (this.enumeration[value]) {
            return this.enumeration[value].name;
        }
    }

    /** Base id segment before duplicate suffixes: the same name at the same bits shares this. */
    public baseIdSegment(): string {
        return `${this.name}[${this.offset}:${this.width}]`;
    }

    public getChildren(): PeripheralBaseNode[] | Promise<PeripheralBaseNode[]> {
        return [];
    }

    public async performUpdate(value?: string): Promise<boolean> {
        if (this.parent.readFailed) {
            return false;
        }
        if (this.enumeration) {
            let numval = value && this.enumerationValues.includes(value) ? this.enumerationMap[value] : undefined;
            if (numval === undefined) {
                const items: vscode.QuickPickItem[] = [];
                for (const eStr of this.enumerationValues) {
                    const numval = this.enumerationMap[eStr];
                    const e = this.enumeration[numval];
                    const item: vscode.QuickPickItem = {
                        label: eStr,
                        detail: e.description
                    };
                    items.push(item);
                }
                const val = await vscode.window.showQuickPick(items);
                if (val === undefined) {
                    return false;
                }
                numval = this.enumerationMap[val.label];
            }
            return this.parent.updateBits(this.offset, this.width, numval);
        } else {
            const val = value ?? await vscode.window.showInputBox({ prompt: 'Enter new value: (prefix hex with 0x, binary with 0b)', value });
            if (typeof val === 'string') {
                const numval = parseInteger(val);
                if (numval === undefined) {
                    return false;
                }
                return this.parent.updateBits(this.offset, this.width, numval);
            }
        }
        return false;
    }

    public async updateData(context?: UpdateDataContext): Promise<boolean> {
        const failed = this.parent.readFailed;
        if (failed) {
            if (!this.readFailed) {
                context?.changes?.push(this);
            }
            this.readFailed = true;
            return true;
        }

        const wasFailed = this.readFailed;
        this.readFailed = false;
        this.previousValue = this.currentValue;
        this.currentValue = this.getCurrentValue();

        if (wasFailed || this.previousValue !== this.currentValue) {
            context?.changes?.push(this);
        }
        return true;
    }

    public saveState(path: string): NodeSetting[] {
        if (this.format !== NumberFormat.Auto) {
            return [{ node: `${path}.${this.getIdSegment()}`, format: this.format }];
        } else {
            return [];
        }
    }

    public findByPath(path: string[]): PeripheralBaseNode | undefined {
        if (path.length === 0) {
            return this;
        } else {
            return undefined;
        }
    }

    public getPeripheral(): PeripheralBaseNode {
        return this.parent.getPeripheral();
    }

    public collectRanges(_a: AddrRange[]): void {
        throw new Error('Method not implemented.');
    }

    public collectBitRanges(addrs: BitRange[]): void {
        addrs.push(new BitRange(this.offset, this.width));
    }


    public resolveDeferedEnums(enumTypeValuesMap: { [key: string]: EnumerationMap; }) {
        if (this.options.derivedFrom) {
            const map = enumTypeValuesMap[this.options.derivedFrom];
            if (map) {
                this.setEnumeration(map);
                this.options.derivedFrom = undefined;
            } else {
                throw new Error(`Invalid derivedFrom=${this.options.derivedFrom} for enumeratedValues of field ${this.name}`);
            }
        }
    }

    serialize(): PeripheralFieldNodeDTO {
        return PeripheralFieldNodeDTO.create({
            ...super.serialize(),
            ...this.options,
            name: this.name,
            parentAddress: this.parent.getAddress(),
            previousValue: this.previousValue,
            currentValue: this.getCurrentValue(),
            readFailed: this.readFailed,
            resetValue: this.getResetValue(),
        });
    }
}
