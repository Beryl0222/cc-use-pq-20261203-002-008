export type Polarity = 'favor' | 'avoid' | 'neutral' | 'unknown';
export type Topic = 'quiet' | 'window' | 'aisle' | 'adjacent' | 'accessible' | 'forward';
export type Strength = 'request' | 'strong' | 'flexible';
export type Tier = 'primary' | 'fallback' | 'context';
export const topics: Topic[] = ['quiet', 'window', 'aisle', 'adjacent', 'accessible', 'forward'];

export interface Span {
    start: number;
    end: number;
}

export interface Evidence extends Span {
    text: string;
}

export interface Traveler {
    id: string;
    aliases: string[];
}

export interface Leg {
    id: string;
    aliases: string[];
}

export interface Context {
    travelers: Traveler[];
    legs: Leg[];
}

export interface Finding {
    kind: 'topic' | 'cue' | 'condition' | 'traveler' | 'leg' | 'countermand';
    evidence: Evidence;
}

export interface Candidate {
    id: string;
    topic: Topic;
    polarity: Polarity;
    strength: Strength;
    tier: Tier;
    travelers: string[];
    legs: string[];
    clause: Evidence;
    findings: Finding[];
    source: 'direct' | 'context';
    reason?: string;
}

export interface Decision {
    key: string;
    topic: Topic;
    traveler: string;
    leg: string;
    primary?: Candidate;
    fallback: Candidate[];
    alternatives: Candidate[];
    status: 'usable' | 'review';
    reason?: string;
}

export interface Analysis {
    policyVersion: string;
    candidates: Candidate[];
    decisions: Decision[];
    notices: Notice[];
}

export interface Notice {
    code: string;
    detail: string;
    evidence?: Evidence;
}

/** 补问选项中的一条语义处置：作用于发送时某个判读键 */
export interface ClarifyEffect {
    /** 目标判读键，例如 window/lin/out */
    key: string;
    topic: Topic;
    /** confirm=按该候选确认；dismiss=明确放弃；conditional=保留为明确条件下的备选 */
    outcome: 'confirm' | 'dismiss' | 'conditional';
    /** 发送时冻结的候选编号 */
    candidateId?: string;
    /** 该选项给出的态度（旅客简短选择可以补出原句缺失的态度） */
    polarity?: Polarity;
    strength?: Strength;
    /** conditional 时写明的条件，例如“靠窗无余位时” */
    condition?: string;
    /** 席位词出处，即原来有争议的依据 */
    evidence?: Evidence;
    /** 候选的全部原文出处 */
    citations?: Evidence[];
    clause?: Evidence;
    reason?: string;
}

/** 一次补问中发给旅客的一个可选回复；顺序即发送时的编号顺序 */
export interface ClarifyOption {
    /** 问题内稳定编号，opt-1、opt-2…… */
    id: string;
    /** 从 1 开始的展示序号，“第二个”按它解释 */
    ordinal: number;
    /** 列给旅客的短回复文案 */
    label: string;
    kind: 'side_choice' | 'attitude_choice' | 'reject_all' | 'conditional_choice';
    /** 该选项对应的成套处置（可能同时解决一对互斥判读） */
    effects: ClarifyEffect[];
}

export class Problem extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export function invalid(code: string, message: string): never {
    throw new Problem(422, code, message);
}

export function conflict(code: string, message: string): never {
    throw new Problem(409, code, message);
}

export function absent(code: string, message: string): never {
    throw new Problem(404, code, message);
}

export function compareStrings(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function own<T>(record: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function sortedUnique(values: string[]): string[] {
    return [...new Set(values)].sort(compareStrings);
}
