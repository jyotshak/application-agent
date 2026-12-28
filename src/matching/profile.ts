/**
 * Builds the "what to match against" for each track from the user's own resumes.
 *
 * The dev track reads the dev resume; the ML/AI track reads the AI and ML resumes.
 *
 * Merging two resumes into one ML/AI profile is a union with evidence promotion, not a
 * concatenation: a skill that is *core* in either resume is core in the merged profile,
 * because demonstrating something on one resume does not become weaker evidence by also
 * appearing in a skills list on the other. The AI resume leads the merge.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { embedOne } from '../llm/ollama.ts';
import { extractPdfText } from './pdf.ts';
import { extractResumeFeatures, profileQueryText } from './extract.ts';
import type { MatchProfile, ResumeFeatures, RoleFamily, SeniorityBand, Track } from './types.ts';

/** Where the user keeps resumes. Already gitignored — this is PII. */
export const RESUME_DIR = 'personal_data';

/**
 * Which resume feeds which track, matched on filename so dropping in a new revision
 * (`my_dev_resume_v2.pdf`) is picked up without a code change. Ordered: the first match
 * leads the merge.
 */
const TRACK_RESUME_PATTERNS: Record<Track, RegExp[]> = {
  dev: [/dev/i],
  ai_ml: [/_ai_/i, /ai_res/i, /_ml_/i, /ml_res/i],
};

/**
 * Resolves each track's resume files. Returns them in pattern order so the leading
 * resume is deterministic rather than dependent on how the filesystem lists a directory.
 */
export async function resumesForTrack(track: Track, dir = RESUME_DIR): Promise<string[]> {
  const entries = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith('.pdf'));
  const chosen: string[] = [];
  for (const pattern of TRACK_RESUME_PATTERNS[track]) {
    for (const entry of entries) {
      if (pattern.test(entry) && !chosen.includes(entry)) chosen.push(entry);
    }
  }
  return chosen.map((f) => join(dir, f));
}

/** Union preserving first-seen order, so the leading resume's priorities stay first. */
function union(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

const SENIORITY_ORDER: SeniorityBand[] = ['intern', 'junior', 'mid', 'senior', 'staff', 'principal'];

function mergeFeatures(all: ResumeFeatures[]): Omit<ResumeFeatures, 'roleFamilies'> & { roleFamilies: RoleFamily[] } {
  const core = union(...all.map((f) => f.coreSkills));
  // Anything core somewhere is core everywhere — so strip it out of secondary rather
  // than letting the same skill sit in both lists and get counted at the lower rate.
  const secondary = union(...all.map((f) => f.secondarySkills)).filter((s) => !core.includes(s));

  return {
    targetTitles: union(...all.map((f) => f.targetTitles)),
    coreSkills: core,
    secondarySkills: secondary,
    domains: union(...all.map((f) => f.domains)),
    roleFamilies: union(...all.map((f) => f.roleFamilies)) as RoleFamily[],
    // Highest claimed band and highest claimed years: these are the same person, and the
    // weaker of two self-descriptions is an artifact of how one document was framed.
    seniority:
      all
        .map((f) => f.seniority)
        .filter((s): s is SeniorityBand => SENIORITY_ORDER.includes(s))
        .sort((a, b) => SENIORITY_ORDER.indexOf(b) - SENIORITY_ORDER.indexOf(a))[0] ?? 'unknown',
    yearsOfExperience: all.reduce<number | null>(
      (max, f) => (f.yearsOfExperience === null ? max : max === null ? f.yearsOfExperience : Math.max(max, f.yearsOfExperience)),
      null,
    ),
  };
}

/**
 * The text that gets embedded as the standing query for this track. Skills lead because
 * they are the discriminating tokens; the titles and domains give the encoder the
 * framing that bare keyword lists lack.
 */
function buildSummaryText(merged: ReturnType<typeof mergeFeatures>): string {
  return [
    merged.targetTitles.slice(0, 5).join(', '),
    `${merged.yearsOfExperience ?? '5'} years experience, ${merged.seniority} level.`,
    `Core: ${merged.coreSkills.join(', ')}.`,
    `Also: ${merged.secondarySkills.slice(0, 20).join(', ')}.`,
    `Domains: ${merged.domains.join('; ')}.`,
  ].join(' ');
}

export async function buildMatchProfile(track: Track, dir = RESUME_DIR): Promise<MatchProfile> {
  const paths = await resumesForTrack(track, dir);
  if (paths.length === 0) {
    throw new Error(
      `No resume found for the ${track} track in ${dir}/. Expected a PDF matching ${TRACK_RESUME_PATTERNS[track].map(String).join(' or ')}.`,
    );
  }

  const features: ResumeFeatures[] = [];
  for (const path of paths) {
    features.push(await extractResumeFeatures(await extractPdfText(path)));
  }

  const merged = mergeFeatures(features);
  const summaryText = buildSummaryText(merged);

  return {
    track,
    sources: paths,
    ...merged,
    summaryText,
    embedding: await embedOne(profileQueryText(summaryText)),
    builtAt: new Date().toISOString(),
  };
}
