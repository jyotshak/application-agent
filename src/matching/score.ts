/**
 * Track scoring: one posting, one track, one explainable number.
 *
 * Deliberately **not** "give both documents to the model and ask for a score", which is
 * what this project did against Claude Haiku. That worked, but it put the whole judgment
 * inside one opaque call, and the local 8B is not as good at holistic judgment as a
 * frontier model — asking it the same question would have been a straight quality
 * regression. Decomposing into four measurable components plays to what a small local
 * model *is* reliably good at (extracting stated facts from text) and keeps the judgment
 * itself in code, where it is inspectable, instant, free, and identical on every run.
 *
 * The side benefit matters as much: every score can be explained in terms of the skills
 * that matched and the ones that didn't, without a second call to ask the model why it
 * said what it said.
 */

import type { Job } from '../discovery/types.ts';
import { cosine } from '../llm/ollama.ts';
import { scoreLocation, tierLabel } from './locations.ts';
import { roleFamilyAffinity } from './taxonomy.ts';
import { SENIORITY_RANK, type JobFeatures, type MatchProfile, type TrackScore } from './types.ts';

/**
 * Component weights. Skill overlap dominates because it is the only signal grounded in
 * specific, checkable facts; the embedding is the smallest real weight because the
 * measurement that motivated this design showed it cannot separate role families on its
 * own (frontend 0.444 vs ML 0.427 against the dev resume).
 */
const WEIGHTS = {
  skillFit: 0.4,
  roleFamilyFit: 0.25,
  semanticFit: 0.2,
  seniorityFit: 0.15,
} as const;

/** A secondary skill is real evidence, just weaker than something they demonstrably built. */
const SECONDARY_SKILL_CREDIT = 0.6;

/**
 * How many stated requirements a posting needs before its coverage ratio is taken at face
 * value. Below this, coverage is shrunk toward `SKILL_ABSTAIN`.
 *
 * This exists because of a measured failure, not a hunch. On the first full India sweep,
 * "Technical Services Engineer" (a support role) and "Senior Security Vulnerability
 * Engineer" both reached 85+ on the dev board on `skills 100` — earned by matching a
 * single extracted requirement each ("sql"; "python, rest api"). One-for-one is a
 * coverage of 1.0 and says almost nothing: the posting simply did not state much that is
 * checkable. Meanwhile the embedding, which reads the whole description, correctly scored
 * those 38-52 and was outvoted at a 0.20 weight.
 *
 * Shrinking by evidence makes a thin posting land mid-board rather than at the top, which
 * is where "we cannot tell" belongs. Five is deliberately low: a genuine engineering
 * posting almost always names at least five technologies, so real postings are unaffected
 * and only the uninformative ones move.
 */
const FULL_EVIDENCE_REQUIREMENTS = 5;

/** Where a posting lands when nothing about its requirements can be checked. */
const SKILL_ABSTAIN = 0.5;

/**
 * Observed cosine range for EmbeddingGemma on this corpus with search prompts: an
 * unrelated posting sits near 0.27, a strong match near 0.70. Rescaling that window to
 * 0-1 keeps the component usable as a weight; without it every posting would score
 * within a few points of every other and the term would contribute nothing.
 */
const COSINE_FLOOR = 0.27;
const COSINE_CEILING = 0.72;

function rescaleCosine(raw: number): number {
  return clamp01((raw - COSINE_FLOOR) / (COSINE_CEILING - COSINE_FLOOR));
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

/**
 * Coverage of the posting's requirements by the candidate's evidenced skills.
 *
 * Asymmetric on purpose: this asks "how much of what they want do they have", not "how
 * much of what the candidate has is wanted". A candidate with fifty skills should not be
 * penalised for a posting that names three, and a posting naming twenty should not score
 * well off two matches.
 */
function computeSkillFit(
  profile: MatchProfile,
  features: JobFeatures,
): { fit: number; matched: string[]; missing: string[] } {
  const core = new Set(profile.coreSkills);
  const secondary = new Set(profile.secondarySkills);

  const matched: string[] = [];
  const missing: string[] = [];
  let earned = 0;

  for (const skill of features.mustHaveSkills) {
    if (core.has(skill)) {
      earned += 1;
      matched.push(skill);
    } else if (secondary.has(skill)) {
      earned += SECONDARY_SKILL_CREDIT;
      matched.push(skill);
    } else {
      missing.push(skill);
    }
  }

  // Nice-to-haves are upside only: they can lift a score but never create a gap, because
  // not having a bonus skill is not a deficiency the posting itself claims.
  let bonus = 0;
  for (const skill of features.niceToHaveSkills) {
    if (core.has(skill) || secondary.has(skill)) bonus += 1;
  }

  const required = features.mustHaveSkills.length;
  if (required === 0) {
    // Extraction found no stated requirements — a real pattern in short postings and in
    // the "we'll find the right role for you" listings big companies post. Abstain at a
    // neutral 0.5 rather than scoring 0, which would read as "candidate lacks everything"
    // when the truth is the posting asked for nothing checkable.
    const bonusOnly = features.niceToHaveSkills.length > 0 ? bonus / features.niceToHaveSkills.length : 0;
    return { fit: SKILL_ABSTAIN + 0.2 * bonusOnly, matched, missing };
  }

  const coverage = earned / required;
  // Shrink toward abstention when there is little to measure: a 1-of-1 match is a
  // coverage of 1.0 built on one data point, and must not outrank a 7-of-10 match.
  const confidence = Math.min(1, required / FULL_EVIDENCE_REQUIREMENTS);
  const evidenced = SKILL_ABSTAIN + (coverage - SKILL_ABSTAIN) * confidence;
  const bonusLift = features.niceToHaveSkills.length > 0 ? 0.1 * (bonus / features.niceToHaveSkills.length) : 0;
  return { fit: clamp01(evidenced + bonusLift), matched, missing };
}

/**
 * Seniority agreement. Being *under* the asked-for level is penalised harder than being
 * over it: a senior engineer reading a staff posting is a plausible stretch application,
 * whereas a junior posting is a pay cut and usually an automatic screen-out.
 */
function computeSeniorityFit(profile: MatchProfile, features: JobFeatures): number {
  if (features.seniority === 'manager') return 0.3;
  if (features.seniority === 'unknown') return 0.7;

  const want = SENIORITY_RANK[features.seniority];
  const have = SENIORITY_RANK[profile.seniority];
  if (want === undefined || have === undefined) return 0.7;

  const gap = have - want;
  let fit: number;
  if (gap === 0) fit = 1;
  else if (gap > 0) fit = gap === 1 ? 0.85 : 0.55; // overqualified
  else fit = gap === -1 ? 0.75 : 0.35; // underqualified

  // A hard years requirement well beyond the candidate's is the most common real reason
  // a well-matched posting is still a waste of an application.
  if (features.yearsRequired !== null && profile.yearsOfExperience !== null) {
    const shortfall = features.yearsRequired - profile.yearsOfExperience;
    if (shortfall >= 4) fit *= 0.5;
    else if (shortfall >= 2) fit *= 0.8;
  }
  return clamp01(fit);
}

function buildRationale(
  features: JobFeatures,
  matched: string[],
  missing: string[],
  familyFit: number,
  seniorityFit: number,
  location: ReturnType<typeof scoreLocation>,
): string {
  const parts: string[] = [];

  if (matched.length > 0) {
    parts.push(`Has ${matched.slice(0, 5).join(', ')}${matched.length > 5 ? ` +${matched.length - 5} more` : ''}`);
  } else if (features.mustHaveSkills.length > 0) {
    parts.push('No stated requirement matched');
  } else {
    parts.push('Posting states no specific requirements');
  }

  if (missing.length > 0) {
    parts.push(`missing ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ` +${missing.length - 3}` : ''}`);
  }
  if (familyFit < 0.5) parts.push(`${features.roleFamily.replace(/_/g, ' ')} role`);
  if (seniorityFit < 0.6) {
    parts.push(
      features.yearsRequired !== null ? `wants ${features.yearsRequired}+ years` : `pitched at ${features.seniority}`,
    );
  }
  parts.push(tierLabel(location.tier, location.matched, location.remote));
  return `${parts.join('; ')}.`;
}

/**
 * Scores one posting for one track. Pure and synchronous — every input is already
 * computed, so a re-score after a weight change costs nothing and needs no GPU.
 */
export function scoreForTrack(
  profile: MatchProfile,
  job: Job,
  features: JobFeatures,
  jobEmbedding: number[],
): TrackScore {
  const { fit: skillFit, matched, missing } = computeSkillFit(profile, features);
  const roleFamilyFit = roleFamilyAffinity(profile.track, features.roleFamily);
  const semanticFit = rescaleCosine(cosine(profile.embedding, jobEmbedding));
  const seniorityFit = computeSeniorityFit(profile, features);

  const roleScore =
    100 *
    (WEIGHTS.skillFit * skillFit +
      WEIGHTS.roleFamilyFit * roleFamilyFit +
      WEIGHTS.semanticFit * semanticFit +
      WEIGHTS.seniorityFit * seniorityFit);

  const location = scoreLocation(job.locationRaw, features.cities);

  return {
    track: profile.track,
    jobId: job.id,
    score: Math.round(roleScore * location.weight),
    roleScore: Math.round(roleScore),
    components: {
      skillFit: Math.round(skillFit * 100),
      roleFamilyFit: Math.round(roleFamilyFit * 100),
      semanticFit: Math.round(semanticFit * 100),
      seniorityFit: Math.round(seniorityFit * 100),
    },
    locationTier: location.tier,
    locationWeight: location.weight,
    matchedSkills: matched,
    missingSkills: missing,
    rationale: buildRationale(features, matched, missing, roleFamilyFit, seniorityFit, location),
  };
}
