/**
 * Site survey Remark ⇄ (summary + companies found).
 *
 * Surveys have always been typed as a short paragraph followed by a dash list of the companies
 * seen on the visit, all inside "Remark". The app now keeps those companies as rows in
 * "Prospects" (with a follow-up status) and still writes "Remark" in the same shape, so the
 * weekly report and anything else reading Remark is unaffected.
 *
 * Surveys saved before this have no Prospects — their list is read out of Remark on the fly.
 */
import type { ProspectStatus, SiteProspect, SiteSurveyLog } from '../types';

export const PROSPECT_STATUSES: readonly ProspectStatus[] = ['New', 'Contacted', 'Interested', 'Not interested'];

/** "- Name", "• Name", "* Name", "1. Name", "2) Name" — but not a "***" remark marker. */
const BULLET = /^\s*(?:[-•–](?![-–])\s*|\*(?!\*)\s*|\d{1,3}[.)]\s+)/;

/** A "*** Building name" line between entries. */
const HEADING = /^\s*\*{2,}\s*/;

/** Zero-width characters and soft hyphens arrive with text pasted from chat apps. */
const clean = (s: string) => s.replace(/[\u00AD\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ');

const toLines = (text: string): string[] =>
    clean(text || '')
        .replace(/\r\n?/g, '\n')
        // Two entries run together on one line: "Camfood Co. Ltd.-<tab>Borey KeangHort"
        .replace(/(\S)-\t/g, '$1\n-\t')
        .split('\n');

const toName = (line: string) => line.replace(BULLET, '').replace(/\s+/g, ' ').trim();

export interface ParsedRemark {
    summary: string;
    entries: { name: string; note: string }[];
}

export function parseRemark(remark: string | null | undefined): ParsedRemark {
    const lines = toLines(remark || '');
    const summary: string[] = [];
    const entries: ParsedRemark['entries'] = [];

    if (!lines.some(l => BULLET.test(l))) {
        // No dashes at all: "…the following establishments:" then one company per line.
        const colon = lines.findIndex(l => l.trimEnd().endsWith(':'));
        const rest = colon >= 0 ? lines.slice(colon + 1).map(l => l.trim()).filter(Boolean) : [];
        if (rest.length >= 3 && rest.every(l => l.length <= 120)) {
            return { summary: lines.slice(0, colon + 1).join('\n').trim(), entries: rest.map(name => ({ name, note: '' })) };
        }
        return { summary: lines.join('\n').trim(), entries };
    }

    const firstBullet = lines.findIndex(l => BULLET.test(l));
    let group = '';
    lines.forEach((line, i) => {
        if (BULLET.test(line)) {
            const name = toName(line);
            if (name) entries.push({ name, note: group });
            return;
        }
        // A heading directly above (or inside) the list names the building for what follows.
        const next = lines.slice(i + 1).find(l => l.trim());
        if (HEADING.test(line) && !line.trimEnd().endsWith(':') && i >= firstBullet - 1 && next && BULLET.test(next) && line.trim().length <= 80) {
            group = line.replace(HEADING, '').trim();
            return;
        }
        summary.push(line.trimEnd());
    });
    return { summary: summary.join('\n').replace(/\n{3,}/g, '\n\n').trim(), entries };
}

/** Split pasted text (one company per line, bulleted or not) into names. */
export function splitPastedNames(text: string): string[] {
    return toLines(text).map(toName).filter(Boolean);
}

const toStatus = (v: unknown): ProspectStatus =>
    PROSPECT_STATUSES.includes(v as ProspectStatus) ? (v as ProspectStatus) : 'New';

export function surveyProspects(survey: Partial<SiteSurveyLog> | null | undefined): SiteProspect[] {
    const stored = survey?.Prospects;
    if (Array.isArray(stored)) {
        return stored
            .filter(p => p && String(p.name || '').trim())
            .map(p => ({ name: String(p.name), note: String(p.note || ''), status: toStatus(p.status) }));
    }
    return parseRemark(survey?.Remark).entries.map(e => ({ ...e, status: 'New' as const }));
}

const listBlock = (prospects: SiteProspect[]) =>
    prospects.map(p => `-\t${p.name}${p.note ? ` — ${p.note}` : ''}`).join('\n');

export function composeRemark(summary: string, prospects: SiteProspect[]): string {
    return [summary.trim(), listBlock(prospects)].filter(Boolean).join('\n');
}

/**
 * The paragraph part of a survey's Remark. For a survey with stored Prospects the list we
 * appended is cut off exactly, so a summary line that happens to start with a dash survives.
 */
export function surveySummary(survey: Partial<SiteSurveyLog> | null | undefined): string {
    const remark = String(survey?.Remark || '').replace(/\r\n?/g, '\n').trim();
    if (Array.isArray(survey?.Prospects)) {
        const block = listBlock(surveyProspects(survey)).trim();
        if (!block) return remark;
        if (remark.endsWith(block)) return remark.slice(0, remark.length - block.length).trim();
    }
    return parseRemark(remark).summary;
}
