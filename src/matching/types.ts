/**
 * The vocabulary of the two-track matching engine (user request, 2026-12-28).
 *
 * Two tracks, because one ranked list cannot serve both halves of this candidate's
 * background: the dev resume sells distributed systems and the AI/ML resumes sell LLM
 * and model work, and a posting that is a 90 for one is often a 40 for the other. The
 * UI shows them as separate tabs for the same reason — not a filter over one list, two
 * lists built from different profiles.
 */

import { z } from 'zod';

export type Track = 'dev' | 'ai_ml';

export const ALL_TRACKS: Track[] = ['dev', 'ai_ml'];

export const TRACK_LABELS: Record<Track, string> = {
  dev: 'Dev — systems / backend / fullstack',
  ai_ml: 'ML / AI',
};

/**
 * Role families, kept coarse on purpose. These exist to answer one question — "is this
 * posting even the kind of job this track is for" — and a finer taxonomy would just move
 * judgment calls into a classifier that has no more information than this one.
 *
 * `fullstack` is its own family rather than being folded into `backend` because it is a
 * genuine match for the dev track while `frontend` is not, and collapsing the two would
 * make that distinction unexpressible.
 */
export const ROLE_FAMILIES = [
  'backend',
  'fullstack',
  'frontend',
  'distributed_systems',
  'data_engineering',
  'ml_engineering',
  'ai_llm',
  'data_science',
  'devops_sre',
  'security',
  'support_escalation',
  'mobile',
  'qa',
  'other',
] as const;
export type RoleFamily = (typeof ROLE_FAMILIES)[number];

export const SENIORITY_BANDS = ['intern', 'junior', 'mid', 'senior', 'staff', 'principal', 'manager', 'unknown'] as const;
export type SeniorityBand = (typeof SENIORITY_BANDS)[number];

/**
 * Ordinal position of each band, for the distance calculation in `score.ts`. `unknown`
 * and `manager` are deliberately absent: neither sits on this line. An unstated
 * seniority must not be scored as though it were junior, and a management posting is a
 * different job rather than a more senior version of the same one.
 */
export const SENIORITY_RANK: Partial<Record<SeniorityBand, number>> = {
  intern: 0,
  junior: 1,
  mid: 2,
  senior: 3,
  staff: 4,
  principal: 5,
};

/**
 * What one resume contributes to a track. Several of these merge into a `MatchProfile` —
 * the ML/AI track is built from two resumes, and a skill claimed by both should not
 * thereby count twice.
 */
export const ResumeFeaturesSchema = z.object({
  /** Role titles this resume is actually pitching for, in the resume's own words. */
  targetTitles: z.array(z.string()).max(8),
  /** Technologies and techniques demonstrated through real work, not merely listed. */
  coreSkills: z.array(z.string()).max(40),
  /** Listed or touched, but not the centre of gravity. */
  secondarySkills: z.array(z.string()).max(40),
  /** Problem spaces: "distributed systems", "search ranking", "payments". */
  domains: z.array(z.string()).max(12),
  roleFamilies: z.array(z.enum(ROLE_FAMILIES)).max(6),
  seniority: z.enum(SENIORITY_BANDS),
  yearsOfExperience: z.number().nullable(),
});
export type ResumeFeatures = z.infer<typeof ResumeFeaturesSchema>;

/**
 * What one posting offers, extracted once and cached. Deliberately the mirror image of
 * `ResumeFeatures` — same field names, same vocabulary — because matching two records
 * with the same shape is a comparison, whereas matching two differently-shaped records
 * is an interpretation, and interpretations are where unexplainable scores come from.
 */
export const JobFeaturesSchema = z.object({
  normalizedTitle: z.string(),
  roleFamily: z.enum(ROLE_FAMILIES),
  seniority: z.enum(SENIORITY_BANDS),
  /** Minimum years the posting demands; null when it doesn't say. Never inferred. */
  yearsRequired: z.number().nullable(),
  /** Stated as required/must-have. These carry the most weight in scoring. */
  mustHaveSkills: z.array(z.string()).max(25),
  /** Stated as preferred/bonus/nice-to-have. */
  niceToHaveSkills: z.array(z.string()).max(20),
  domains: z.array(z.string()).max(8),
  /** Real place names only — "Hybrid" and "Remote" are not cities. See extract.ts. */
  cities: z.array(z.string()).max(10),
  remote: z.boolean(),
});
export type JobFeatures = z.infer<typeof JobFeaturesSchema>;

/** The merged, embeddable "what to match against" for one track. */
export interface MatchProfile {
  track: Track;
  /** Resume file names this was built from, so a stale profile is traceable. */
  sources: string[];
  targetTitles: string[];
  coreSkills: string[];
  secondarySkills: string[];
  domains: string[];
  roleFamilies: RoleFamily[];
  seniority: SeniorityBand;
  yearsOfExperience: number | null;
  /** The text that was embedded — kept so a changed profile is visibly a changed profile. */
  summaryText: string;
  embedding: number[];
  builtAt: string;
}

/** One posting's score within one track, with every component kept for the UI. */
export interface TrackScore {
  track: Track;
  jobId: string;
  /** 0-100, after the location multiplier. */
  score: number;
  /** 0-100, before the location multiplier — "how good a role is this, ignoring where". */
  roleScore: number;
  components: {
    skillFit: number;
    roleFamilyFit: number;
    semanticFit: number;
    seniorityFit: number;
  };
  locationTier: number;
  locationWeight: number;
  /** The must-have skills this candidate demonstrably has, for the UI to show. */
  matchedSkills: string[];
  /** Must-haves with no evidence in the profile — the honest gaps. */
  missingSkills: string[];
  rationale: string;
}
