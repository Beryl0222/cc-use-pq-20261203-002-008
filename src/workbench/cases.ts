import { absent, conflict, invalid, own, type Analysis, type Candidate, type Context, type Evidence, type Polarity, type Topic } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { validateEvidence } from '../language/normalization.js';
import type { Policy } from '../language/policy.js';
import { buildResolution, traceRef, type ClarificationQuestion, type ClarificationTraceRef, type ConditionalNote, type KeyResolution } from './clarifications.js';

export interface Revision {
    number: number;
    text: string;
    context: Context;
    analysis: Analysis;
    addedBy: string;
    reviews: Review[];
}

export interface Review {
    key: string;
    action: 'confirm' | 'dismiss';
    candidate?: string;
    polarity?: Exclude<Polarity,'unknown'>;
    evidence?: Evidence;
    reason: string;
    actor: string;
    revision: number;
}

export interface DeskCase {
    id: string;
    revisions: Revision[];
    deliveries: Handoff[];
    questions: ClarificationQuestion[];
}

export interface HandoffConditional {
    polarity: Polarity;
    evidence: Evidence[];
    topic?: Topic;
    condition?: string;
    source?: 'candidate' | 'clarification';
    questionId?: string;
    optionId?: string;
    optionLabel?: string;
}

export interface HandoffProvenance {
    source: 'manual_review' | 'clarification_answer';
    actor: string;
    revision: number;
    key: string;
    reason?: string;
    question?: ClarificationTraceRef;
}

export interface HandoffLine {
    topic: string;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: string;
    evidence: Evidence[];
    conditional: HandoffConditional[];
    reviewed: boolean;
    provenance?: HandoffProvenance;
}

export interface HandoffDismissal {
    key: string;
    provenance: HandoffProvenance;
}

export interface Handoff {
    id: string;
    revision: number;
    policyVersion: string;
    reviewer: string;
    lines: HandoffLine[];
    dismissed: string[];
    dismissals: HandoffDismissal[];
    nonBinding: boolean;
}

export function caseById(cases: Record<string,DeskCase>, id: string) {
    return own(cases,id) ?? absent('case_missing','找不到该工单');
}

export function current(record: DeskCase, expected?: number): Revision {
    const result = record.revisions.at(-1)!;
    if (expected !== undefined && result.number !== expected) {
        conflict('revision_changed','来件已被更新，请重新读取分析和原文');
    }
    return result;
}

export function addRevision(record: DeskCase, text: string, context: Context, policy: Policy, by: string) {
    const next = {
        number: (record.revisions.at(-1)?.number ?? 0) + 1,
        text,
        context,
        analysis: interpret(text,policy,context),
        addedBy: by,
        reviews: [],
    };
    record.revisions.push(next);
    return next;
}

interface ReviewInput {
    key: string;
    action: Review['action'];
    candidate?: string;
    polarity?: Exclude<Polarity,'unknown'>;
    evidence?: Evidence;
    reason: string;
}

export function review(revision: Revision, input: ReviewInput, actor: string) {
    const decision = revision.analysis.decisions.find(item => item.key === input.key);
    if (!decision) {
        absent('decision_missing','当前版本没有这项判读');
    }
    const candidateIds = new Set([decision.primary,...decision.fallback,...decision.alternatives]
        .flatMap(item => item ? [item.id] : []));
    if (input.action === 'confirm') {
        if (!input.candidate || !candidateIds.has(input.candidate) || !input.polarity || !input.evidence
            || !validateEvidence(revision.text,input.evidence)) {
            invalid('review_basis','确认须选择当前判读的具体候选，并定位准确原文');
        }
        const selected = revision.analysis.candidates.find(item => item.id === input.candidate)!;
        const anchored = selected.findings.some(f => f.kind === 'topic'
            && f.evidence.start >= input.evidence!.start && f.evidence.end <= input.evidence!.end);
        if (!anchored || selected.tier !== 'primary' || selected.source !== 'direct') {
            invalid('unrelated_evidence','确认依据须覆盖所选原始要求，且不能选引述或备选条件');
        }
    } else if (input.candidate || input.polarity || input.evidence) {
        invalid('dismiss_basis','忽略该项时只保存处理理由');
    }
    const saved = { ...input, actor, revision: revision.number };
    revision.reviews.push(saved);
    return saved;
}

function citations(candidate: Candidate): Evidence[] {
    const entries = new Map<string,Evidence>();
    for (const { evidence } of candidate.findings) {
        entries.set(evidence.start + ':' + evidence.end,evidence);
    }
    return [...entries.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

function pending(revision: Revision) {
    const latest = new Map(revision.reviews.map(item => [item.key,item]));
    return revision.analysis.decisions.filter(item => item.status === 'review' && !latest.has(item.key)).map(item => item.key);
}

export function openReview(revision: Revision, resolvedKeys: Iterable<string> = []) {
    const done = new Map(revision.reviews.map(item => [item.key,item]));
    const resolved = new Set(resolvedKeys);
    return {
        revision: revision.number,
        waiting: pending(revision).filter(key => !resolved.has(key)),
        completed: [...done.values()],
        notices: revision.analysis.notices,
    };
}

function manualProvenance(review: Review, key: string): HandoffProvenance {
    return {
        source: 'manual_review',
        actor: review.actor,
        revision: review.revision,
        key,
        reason: review.reason,
    };
}

function answerProvenance(resolution: KeyResolution): HandoffProvenance {
    return {
        source: 'clarification_answer',
        actor: resolution.answer.recordedBy,
        revision: resolution.answer.revision,
        key: resolution.key,
        reason: `旅客答复「${resolution.answer.raw}」按发送时第${resolution.option.ordinal}项「${resolution.option.label}」解释`,
        question: traceRef(resolution),
    };
}

function conditionalFromCandidate(candidate: Candidate): HandoffConditional {
    return { polarity: candidate.polarity, evidence: citations(candidate), source: 'candidate' };
}

export function handoff(record: DeskCase, expected: number, id: string, actor: string) {
    const revision = current(record,expected);
    if (record.deliveries.some(p => p.id === id)) {
        conflict('handoff_exists','此交接编号已经使用');
    }
    if (revision.analysis.notices.some(item => ['unclosed_quote','replacement_unbound','condition_unbound'].includes(item.code))) {
        conflict('unresolved_text','留言中存在未定位的引述、更改或备选条件，需要先更新工单文字');
    }

    const latest = new Map(revision.reviews.map(item => [item.key,item]));
    const resolution = buildResolution(record, revision);
    const waiting = revision.analysis.decisions.filter(item => item.status === 'review'
        && !latest.has(item.key) && !resolution.byKey.has(item.key)).map(item => item.key);
    if (waiting.length) {
        conflict('review_pending','存在尚未确认的席位表达：' + waiting.join(', '));
    }

    const lines: HandoffLine[] = [];
    const dismissed: string[] = [];
    const dismissals: HandoffDismissal[] = [];
    for (const decision of revision.analysis.decisions) {
        const previous = latest.get(decision.key);
        if (previous?.action === 'dismiss') {
            dismissed.push(decision.key);
            dismissals.push({ key: decision.key, provenance: manualProvenance(previous, decision.key) });
            continue;
        }
        if (previous?.action === 'confirm') {
            const candidate = revision.analysis.candidates.find(item => item.id === previous.candidate)!;
            lines.push({
                topic: decision.topic,
                traveler: decision.traveler,
                leg: decision.leg,
                polarity: previous.polarity ?? candidate.polarity,
                strength: candidate.strength,
                evidence: previous.evidence ? [previous.evidence] : citations(candidate),
                conditional: decision.fallback.filter(item => item.polarity !== 'unknown').map(conditionalFromCandidate),
                reviewed: true,
                provenance: manualProvenance(previous, decision.key),
            });
            continue;
        }

        const resolved = resolution.byKey.get(decision.key);
        if (decision.status === 'review' && resolved) {
            if (resolved.kind === 'dismiss') {
                dismissed.push(decision.key);
                dismissals.push({ key: decision.key, provenance: answerProvenance(resolved) });
                continue;
            }
            if (resolved.kind === 'conditional') {
                // 条件保留的一方不单独成行，作为同包首选行的条件让步附加。
                continue;
            }
            const currentCandidate = resolved.currentCandidateId
                ? revision.analysis.candidates.find(item => item.id === resolved.currentCandidateId)
                : undefined;
            const polarity = resolved.effect.polarity
                ?? (currentCandidate && currentCandidate.polarity !== 'unknown' ? currentCandidate.polarity : undefined);
            if (!polarity || polarity === 'unknown') {
                conflict('unexpected_review','该补问选项还没有可用的办理依据');
            }
            lines.push({
                topic: decision.topic,
                traveler: decision.traveler,
                leg: decision.leg,
                polarity,
                strength: currentCandidate?.strength ?? resolved.effect.strength ?? 'request',
                evidence: currentCandidate ? citations(currentCandidate)
                    : resolved.effect.citations ?? (resolved.effect.evidence ? [resolved.effect.evidence] : []),
                conditional: decision.fallback.filter(item => item.polarity !== 'unknown').map(conditionalFromCandidate),
                reviewed: true,
                provenance: answerProvenance(resolved),
            });
            continue;
        }

        const candidate = decision.primary;
        if (!candidate || candidate.polarity === 'unknown') {
            conflict('unexpected_review','该偏好还没有可用的办理依据');
        }
        // 修订后判读已可直接办理时仍沿用原句判读；若旅客选择与当前候选一致，保留溯源。
        const traced = [...resolution.byKey.values()].find(item => item.key === decision.key && item.kind === 'confirm');
        lines.push({
            topic: decision.topic,
            traveler: decision.traveler,
            leg: decision.leg,
            polarity: candidate.polarity,
            strength: candidate.strength,
            evidence: citations(candidate),
            conditional: decision.fallback.filter(item => item.polarity !== 'unknown').map(conditionalFromCandidate),
            reviewed: false,
            provenance: traced ? answerProvenance(traced) : undefined,
        });
    }

    // 同包的“另一方向在明确条件下再考虑”挂到首选行的条件让步上。
    for (const [primaryKey, notes] of resolution.attachments) {
        const line = lines.find(item => item.topic + '/' + item.traveler + '/' + item.leg === primaryKey);
        if (!line) {
            continue;
        }
        for (const note of notes as ConditionalNote[]) {
            const conditional: HandoffConditional = {
                polarity: note.polarity,
                evidence: note.evidence,
                topic: note.topic,
                condition: note.condition,
                source: 'clarification',
                questionId: note.questionId,
                optionId: note.optionId,
                optionLabel: note.optionLabel,
            };
            line.conditional.push(conditional);
        }
    }

    const sides = new Map<string,Set<string>>();
    for (const line of lines.filter(item => item.polarity === 'favor' && ['window','aisle'].includes(item.topic))) {
        const slot = line.traveler + '/' + line.leg;
        const topics = sides.get(slot) ?? new Set();
        topics.add(line.topic);
        if (topics.size > 1) {
            conflict('exclusive_seat','同一旅客同段不能同时确认靠窗与靠过道；原补问中已不能兑现的选项请先在补问记录中核对');
        }
        sides.set(slot,topics);
    }
    const result: Handoff = {
        id,revision:revision.number,policyVersion:revision.analysis.policyVersion,
        reviewer:actor,lines,dismissed,dismissals,nonBinding:true,
    };
    record.deliveries.push(result);
    return result;
}
