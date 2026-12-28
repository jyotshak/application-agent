"""
Scans Gmail (read-only) for job-application confirmation emails since a given
date and tallies how many were sent, per company. No role/title data is kept.

Reuses this repo's existing Gmail OAuth setup — GMAIL_CLIENT_ID,
GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN in ../../.env — the same
`gmail.readonly` grant already used by src/apply/gmail.ts to read Greenhouse
verification codes and application-confirmation emails. No new Google
sign-in is needed and nothing is ever sent, modified, or deleted.

Setup (one-time):
    conda create -n gmail-job-scan python=3.11 -y
    conda activate gmail-job-scan
    pip install requests python-dotenv

Usage:
    python scan.py                        # since 2026-05-01 (see --since)
    python scan.py --since 2026-06-01
    python scan.py --max-results 5000
    python scan.py --raw-only             # skip the by-company rollup

Classification is two-tier, both deterministic (no ML model, no external
calls beyond Gmail itself):
  1. Sender domain is a known ATS (Greenhouse, Ashby, Lever, Workday, ...).
  2. Subject/body matches a broad set of "your application was received"
     style phrasings, including LinkedIn/Indeed's own confirmation wording.

Every email that matched the Gmail search but *wasn't* classified as a
confirmation is still written to applications_raw.csv with its match_type
so you can audit false negatives/positives directly, rather than trusting
the rollup blind.
"""

import argparse
import csv
import html
import re
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import requests
from dotenv import load_dotenv
import os

REPO_ROOT = Path(__file__).resolve().parents[2]
ENV_PATH = REPO_ROOT / ".env"
OUTPUT_DIR = REPO_ROOT / "data" / "gmail-job-scan"

TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me"

# domain -> ATS display name. LinkedIn/Indeed deliberately excluded here:
# they send far more non-application mail than application mail, so they're
# only trusted via the phrase tier below, not by domain alone.
KNOWN_ATS_DOMAINS = {
    "greenhouse-mail.io": "Greenhouse",
    "ashbyhq.com": "Ashby",
    "lever.co": "Lever",
    "hire.lever.co": "Lever",
    "myworkday.com": "Workday",
    "myworkdayjobs.com": "Workday",
    "icims.com": "iCIMS",
    "smartrecruiters.com": "SmartRecruiters",
    "taleo.net": "Taleo",
    "successfactors.com": "SuccessFactors",
    "successfactors.eu": "SuccessFactors",
    "bamboohr.com": "BambooHR",
    "jobvite.com": "Jobvite",
    "workable.com": "Workable",
    "breezy.hr": "Breezy HR",
    "recruitee.com": "Recruitee",
    "oraclecloud.com": "Oracle Recruiting",
    "jazzhr.com": "JazzHR",
    "applytojob.com": "JazzHR",
    "avature.net": "Avature",
    "phenompeople.com": "Phenom",
    "eightfold.ai": "Eightfold",
}

CONFIRM_PHRASES = [
    "thank you for applying",
    "thanks for applying",
    "application received",
    "application confirmation",
    "we've received your application",
    "we have received your application",
    "received your application",
    "thank you for your interest",
    "application submitted",
    "successfully applied",
    "you applied for",
    "you applied to",
    "your application was sent",
    "your application has been received",
    "your application to",
    "your application for",
    "recent application to",
    "we received your application",
    "application has been submitted",
    "has been submitted",
]
CONFIRM_RE = re.compile("|".join(re.escape(p) for p in CONFIRM_PHRASES), re.I)

# Companies routinely reuse "thank you for applying" / "thank you for your
# interest" as generic boilerplate in *follow-up* mail on an application
# already counted elsewhere — a rejection, a reference-letter request, a
# status update. Observed directly on Microsoft's careers system: a
# rejection ("Application Update: Software Engineer, 200033628") opens with
# "Thank you for applying for the position of..." and would otherwise be
# double-counted as a second application for the same role. Subject is the
# reliable signal for email *type* here since the body boilerplate is
# reused; this gate applies to every match tier, including the ATS-domain
# one, since a second (rejection/update) email from the same shared ATS
# domain has the identical blind spot.
EXCLUDE_SUBJECT_PATTERNS = [
    re.compile(r"application update", re.I),
    re.compile(r"status update", re.I),
    re.compile(r"reference letter", re.I),
    re.compile(r"\baction required\b", re.I),
    re.compile(r"unfortunately|we regret|not selected|not moving forward|"
               r"will not be moving forward|decided not to move forward|"
               r"other candidates", re.I),
    # A referral notice ("You have been referred to Microsoft") means
    # someone else nominated you — not that you applied — but the body
    # frequently reuses "thank you for your interest" boilerplate anyway.
    re.compile(r"you(?:'ve| have) been referred|referred you to", re.I),
    # Amazon sends this as a companion reminder alongside (not instead of)
    # its actual "Thank you for Applying to Amazon!" confirmation for the
    # same application — counting both doubles every Amazon application.
    re.compile(r"keep track of your application", re.I),
]
EXCLUDE_SUBJECT_RE = re.compile("|".join(p.pattern for p in EXCLUDE_SUBJECT_PATTERNS), re.I)

# Ordered; first capturing match wins. Applied to the subject line. All
# case-insensitive (re.I) — real subjects are frequently Title Cased
# ("Thank you for Applying to Amazon!"), and the company itself may start
# with a digit ("10a Labs", "23andMe"), hence [A-Za-z0-9] rather than [A-Z].
_NAME = r"[A-Za-z0-9][\w&.,'\- ]{1,60}?"
COMPANY_SUBJECT_PATTERNS = [
    re.compile(rf"(?:applying|application) to (?:the )?.*?\bat\s+({_NAME})(?:[!.–—]|$)", re.I),
    re.compile(rf"applied (?:for .*? )?(?:at|to)\s+({_NAME})(?:[!.–—]|$)", re.I),
    re.compile(rf"application (?:to|for)\s+({_NAME})(?:\s+(?:has been|was|is)\b|[!.–—]|$)", re.I),
    re.compile(rf"applying to\s+({_NAME})(?:[!.–—]|$)", re.I),
    re.compile(rf"^({_NAME}):\s*(?:we|thank|application)", re.I),
    re.compile(rf"application (?:confirmation|received)\s*[-–—:]\s*({_NAME})$", re.I),
    re.compile(rf"your application was sent to\s+({_NAME})(?:[!.–—]|$)", re.I),
    re.compile(rf"your\s+({_NAME})\s+application\b", re.I),
    re.compile(rf"thanks? from\s+({_NAME})(?:[!.?–—]|$)", re.I),
    re.compile(rf"interest in\s+({_NAME})(?:[!.?–—]|$)", re.I),
    re.compile(rf"update on\s+({_NAME})'?s\b", re.I),
]

# Domains dedicated to a single company (as opposed to shared multi-tenant
# ATS domains like greenhouse-mail.io) — the company is just a constant.
COMPANY_DOMAIN_OVERRIDES = {
    "mail.amazon.jobs": "Amazon",
}

# Workday's shared platform sends from "<company-slug>@myworkday.com", and
# subjects frequently omit the company name entirely — the address local
# part is the most reliable signal available when subject extraction fails.
WORKDAY_DOMAIN_SUFFIXES = ("myworkday.com", "myworkdayjobs.com")

FROM_NAME_SUFFIXES = [
    "talent acquisition team", "recruitment team", "recruiting team",
    "hiring team", "talent acquisition", "careers team", "people team",
    "people services", "talent partners", "talent partner", "hr team",
    "talent team", "people ops", "recruiting", "careers",
    "team", "jobs", "hr", "no-reply", "noreply",
]

# Sender display names that are just a generic mailbox label, not a company
# ("No-reply", "Notifications"). Treated as unusable so extraction falls
# through to the subject line instead.
GENERIC_PLACEHOLDER_NAMES = {
    "no-reply", "noreply", "donotreply", "do-not-reply", "do not reply",
    "notifications", "notification", "info", "support", "careers", "jobs",
    "hr", "talent", "recruiting", "hiring",
}
LEADING_PLACEHOLDER_RE = re.compile(r"^(?:do[\s\-]?not[\s\-]?reply|no[\s\-]?reply)[\s\-:]+", re.I)

KNOWN_ATS_NAMES = {v.lower() for v in KNOWN_ATS_DOMAINS.values()} | {
    "greenhouse", "ashby", "lever", "workday", "icims", "smartrecruiters",
    "taleo", "successfactors", "bamboohr", "jobvite", "workable",
    "breezy hr", "recruitee", "oracle recruiting", "jazzhr", "avature",
    "phenom", "eightfold", "linkedin", "indeed", "indeed apply",
}

CORP_SUFFIXES = [
    "inc", "inc.", "llc", "ltd", "ltd.", "corp", "corp.", "corporation",
    "co", "co.", "gmbh", "pbc", "plc", "srl", "s.a.", "ag", "the",
]


def load_credentials() -> dict:
    load_dotenv(ENV_PATH)
    client_id = os.environ.get("GMAIL_CLIENT_ID")
    client_secret = os.environ.get("GMAIL_CLIENT_SECRET")
    refresh_token = os.environ.get("GMAIL_REFRESH_TOKEN")
    if not (client_id and client_secret and refresh_token):
        sys.exit(
            "Missing GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN "
            f"in {ENV_PATH}. These should already exist from `npm run gmail-auth`."
        )
    return {"client_id": client_id, "client_secret": client_secret, "refresh_token": refresh_token}


def get_access_token(creds: dict) -> str:
    resp = requests.post(
        TOKEN_ENDPOINT,
        data={
            "client_id": creds["client_id"],
            "client_secret": creds["client_secret"],
            "refresh_token": creds["refresh_token"],
            "grant_type": "refresh_token",
        },
        timeout=30,
    )
    resp.raise_for_status()
    token = resp.json().get("access_token")
    if not token:
        sys.exit("Gmail token refresh returned no access_token.")
    return token


def build_query(since: str) -> str:
    since_fmt = since.replace("-", "/")
    domain_part = " OR ".join(f"from:{d}" for d in KNOWN_ATS_DOMAINS)
    phrase_part = " OR ".join(f'"{p}"' for p in CONFIRM_PHRASES)
    return f"after:{since_fmt} ({domain_part} OR {phrase_part}) -in:spam -in:trash"


def list_message_ids(session: requests.Session, query: str, max_results: int) -> list[str]:
    ids: list[str] = []
    page_token = None
    while len(ids) < max_results:
        params = {"q": query, "maxResults": min(500, max_results - len(ids))}
        if page_token:
            params["pageToken"] = page_token
        resp = session.get(f"{GMAIL_API}/messages", params=params, timeout=30)
        resp.raise_for_status()
        body = resp.json()
        ids.extend(m["id"] for m in body.get("messages", []))
        page_token = body.get("nextPageToken")
        if not page_token:
            break
    return ids


def decode_base64url(data: str) -> str:
    import base64
    padded = data.replace("-", "+").replace("_", "/")
    padded += "=" * (-len(padded) % 4)
    try:
        return base64.b64decode(padded).decode("utf-8", errors="replace")
    except Exception:
        return ""


_HTML_BLOCK_STRIP_RE = re.compile(r"<(script|style|head)[^>]*>.*?</\1>", re.I | re.S)
_HTML_TAG_RE = re.compile(r"<[^>]+>")


def html_to_text(raw_html: str) -> str:
    """Strips an HTML email body down to visible text. Many ATS emails (seen
    on Microsoft's careers system) are HTML-only with no text/plain part; the
    raw markup — CSS, MSO conditional comments, table structure — is mostly
    boilerplate that used to dominate the truncated text, pushing the actual
    message past the classification window."""
    text = _HTML_BLOCK_STRIP_RE.sub(" ", raw_html)
    text = _HTML_TAG_RE.sub(" ", text)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def extract_body_text(part: dict | None, max_chars: int = 4000) -> str:
    """Flattens a MIME tree to plain text. Prefers a text/plain part where
    one exists; falls back to stripping the text/html part otherwise.

    Bounded to max_chars: classification only needs the first couple
    paragraphs, and some newsletters/marketing mail in the candidate set
    carry huge bodies not worth fully decoding.
    """
    if not part:
        return ""
    plain_chunks: list[str] = []
    html_chunks: list[str] = []
    stack = [part]
    while stack:
        node = stack.pop(0)
        mime = node.get("mimeType", "")
        data = node.get("body", {}).get("data")
        if data:
            decoded = decode_base64url(data)
            if mime.startswith("text/plain"):
                plain_chunks.append(decoded)
            elif mime.startswith("text/html"):
                html_chunks.append(decoded)
        stack.extend(node.get("parts", []) or [])
    text = "".join(plain_chunks) if plain_chunks else html_to_text("".join(html_chunks))
    return text[:max_chars]


def fetch_metadata(session: requests.Session, message_id: str) -> dict | None:
    # format=full (not metadata) so classification can see phrases anywhere
    # in the body — Gmail's own search already matches against the full
    # body server-side, and relying on just the ~200-char snippet caused
    # real confirmation emails (LinkedIn, Indeed, recruiter follow-ups) to
    # be missed locally even though the search query had already found them.
    params = {"format": "full"}
    for attempt in range(3):
        resp = session.get(f"{GMAIL_API}/messages/{message_id}", params=params, timeout=30)
        if resp.status_code == 429:
            time.sleep(1.5 * (attempt + 1))
            continue
        if not resp.ok:
            return None
        body = resp.json()
        payload = body.get("payload", {})
        headers = {h["name"]: h["value"] for h in payload.get("headers", [])}
        return {
            "id": message_id,
            "from": headers.get("From", ""),
            "subject": headers.get("Subject", ""),
            "date": headers.get("Date", ""),
            "body_text": extract_body_text(payload),
            "internal_date": body.get("internalDate", ""),
        }
    return None


def extract_domain(from_header: str) -> str:
    m = re.search(r"@([\w.-]+)", from_header)
    return m.group(1).lower() if m else ""


def extract_from_name(from_header: str) -> str:
    m = re.match(r'^\s*"?([^"<]+?)"?\s*<', from_header)
    if m:
        return m.group(1).strip()
    # No "Display Name <addr>" form present — from_header is a bare address.
    # Don't use the address itself as a company name; let subject-based
    # extraction take over instead.
    return ""


# Sender names very often read "<role/ATS> at <Company>" (e.g. "Workday at
# Yahoo", "Hiring Team at Zania") or "<Recruiter Name> from <Company>" — the
# tail is the actual company regardless of what precedes it, so prefer it
# before suffix-stripping.
AT_COMPANY_RE = re.compile(r"^.+?\s+(?:at|from)\s+([A-Z][\w&.,'\- ]{1,60})$")


def clean_from_name(name: str) -> str:
    # Some senders set the display name to the address itself
    # ("Workday-Support@Salesforce.Com <workday-support@salesforce.com>") —
    # that's not a company name, let subject/domain-based extraction take over.
    if "@" in name:
        return ""
    cleaned = LEADING_PLACEHOLDER_RE.sub("", name.strip()).strip()
    at_match = AT_COMPANY_RE.match(cleaned)
    if at_match:
        cleaned = at_match.group(1).strip()
    changed = True
    while changed:
        changed = False
        for suffix in FROM_NAME_SUFFIXES:
            pattern = re.compile(rf"[\s\-|]+{re.escape(suffix)}$", re.I)
            new_cleaned = pattern.sub("", cleaned).strip()
            if new_cleaned != cleaned:
                cleaned = new_cleaned
                changed = True
    cleaned = re.sub(r"'s$", "", cleaned).strip()
    cleaned = cleaned.strip(" -|@–—")
    if cleaned.lower() in GENERIC_PLACEHOLDER_NAMES:
        return ""
    return cleaned


NON_COMPANY_STOPWORDS = {
    "you", "your", "current", "lead", "develop", "job", "sr", "realtor",
    "working here", "joining our team",
}


def is_plausible_company(candidate: str) -> bool:
    """Best-effort filter against sentence fragments that a loose body-text
    regex can grab (e.g. "...continue exploring other career opportunities
    on Microsoft Careers..." matching more than intended). Company names are
    short, proper-noun-like strings; this rejects the shape of a sentence,
    not any specific wording, so it stays broadly applicable rather than
    tuned to one email's phrasing."""
    if candidate.rstrip().endswith(","):
        return False
    if re.search(r"\.\s+[A-Z]", candidate):  # an embedded sentence boundary
        return False
    if len(candidate.split()) > 7:
        return False
    if candidate.lower().strip() in NON_COMPANY_STOPWORDS or candidate.lower().startswith("dear "):
        return False
    return True


def extract_company_from_text(text: str) -> str:
    for pattern in COMPANY_SUBJECT_PATTERNS:
        m = pattern.search(text)
        if m:
            candidate = m.group(1).strip(" -|@–—")
            if candidate and is_plausible_company(candidate):
                return candidate
    return ""


def workday_local_part_company(from_header: str, domain: str) -> str:
    if not domain.endswith(WORKDAY_DOMAIN_SUFFIXES):
        return ""
    local = from_header.split("@")[0].strip()
    local = re.sub(r"^[\"']|[\"']$", "", local)
    return local[:1].upper() + local[1:] if local else ""


# Job boards that relay applications to many different real employers — the
# domain itself is never the hiring company, so it must never be used as a
# last-resort domain guess (unlike a company's own domain, e.g. affirm.com).
AGGREGATOR_DOMAINS = {"linkedin.com", "indeed.com"}

GENERIC_DOMAIN_LABELS = {
    "email", "careers", "jobs", "mail", "hr", "recruiting", "talent",
    "apply", "notifications", "notification", "www", "us", "eu",
    "info", "support", "team", "people", "bounces", "mailer", "no-reply",
    "noreply", "workday", "myworkday", "myworkdayjobs",
}


def guess_company_from_domain(domain: str) -> str:
    """Last-resort fallback for single-company domains that had no usable
    display name or subject/body match (e.g. a bare "Workday-Support@
    Salesforce.Com" sender name once that's rejected as not-a-name). Only
    reached for domains already confirmed *not* to be a shared ATS, so this
    doesn't collide with the domain-tier match above."""
    if not domain or domain in AGGREGATOR_DOMAINS or any(domain.endswith("." + d) for d in AGGREGATOR_DOMAINS):
        return ""
    labels = [l for l in domain.split(".") if l][:-1]  # drop the TLD
    for label in reversed(labels):
        if label.lower() not in GENERIC_DOMAIN_LABELS and len(label) > 1:
            return label.capitalize()
    return ""


def classify(msg: dict) -> tuple[bool, str, str]:
    """Returns (is_match, match_type, company)."""
    domain = extract_domain(msg["from"])
    ats_name = next((name for d, name in KNOWN_ATS_DOMAINS.items() if domain == d or domain.endswith("." + d)), None)

    from_name_raw = extract_from_name(msg["from"])
    from_name = clean_from_name(from_name_raw)
    # Subject first (cleaner, shorter, lower false-positive risk), then the
    # first chunk of the body for ATSes (Indeed, some LinkedIn variants)
    # that put the company only in the body, never the subject.
    subject_company = extract_company_from_text(msg["subject"]) or extract_company_from_text(msg["body_text"][:800])
    workday_company = workday_local_part_company(msg["from"], domain)

    if domain in COMPANY_DOMAIN_OVERRIDES:
        company = COMPANY_DOMAIN_OVERRIDES[domain]
    elif from_name and from_name.lower() not in KNOWN_ATS_NAMES:
        company = from_name
    elif subject_company:
        company = subject_company
    elif workday_company:
        company = workday_company
    elif ats_name:
        company = f"Unknown (via {ats_name})"
    elif guess_company_from_domain(domain):
        company = guess_company_from_domain(domain)
    else:
        company = f"Unknown ({domain})" if domain else "Unknown"

    # A sender name that's entirely lowercase ("do-not-reply adobe" -> after
    # prefix-stripping, "adobe") is very unlikely to be intentional
    # stylization (unlike genuinely mixed-case names like "eBay"), so
    # title-case it for display. Left alone otherwise.
    if company and company == company.lower():
        company = company.title()

    if EXCLUDE_SUBJECT_RE.search(msg["subject"]):
        return False, "excluded-followup", company

    if ats_name:
        return True, f"domain:{ats_name}", company

    haystack = f"{msg['subject']} {msg['body_text']}"
    if CONFIRM_RE.search(haystack):
        return True, "phrase", company

    return False, "no-match", company


def normalize_key(company: str) -> str:
    key = company.lower().strip()
    key = re.sub(r"[.,]", "", key)
    words = key.split()
    while words and words[-1] in CORP_SUFFIXES:
        words.pop()
    return " ".join(words) or key


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", default="2026-05-01", help="YYYY-MM-DD, default 2026-05-01")
    parser.add_argument("--max-results", type=int, default=3000)
    parser.add_argument("--workers", type=int, default=10)
    parser.add_argument("--raw-only", action="store_true", help="Skip the by-company rollup file")
    args = parser.parse_args()

    creds = load_credentials()
    access_token = get_access_token(creds)
    session = requests.Session()
    session.headers.update({"Authorization": f"Bearer {access_token}"})

    query = build_query(args.since)
    print(f"Query: {query}\n")

    print("Listing candidate messages...")
    ids = list_message_ids(session, query, args.max_results)
    print(f"Found {len(ids)} candidate emails since {args.since}.")
    if len(ids) >= args.max_results:
        print(f"WARNING: hit --max-results cap ({args.max_results}); some emails may be missing. Re-run with a higher --max-results.")

    print("Fetching subject/from/body for each candidate...")
    results = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(fetch_metadata, session, mid): mid for mid in ids}
        done = 0
        for future in as_completed(futures):
            msg = future.result()
            done += 1
            if done % 200 == 0:
                print(f"  ...{done}/{len(ids)}")
            if msg:
                results.append(msg)

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    raw_path = OUTPUT_DIR / "applications_raw.csv"
    rollup_path = OUTPUT_DIR / "applications_by_company.csv"

    matched = []
    with open(raw_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["date", "company", "match_type", "from", "subject", "message_id"])
        for msg in sorted(results, key=lambda m: m.get("internal_date", "0")):
            is_match, match_type, company = classify(msg)
            writer.writerow([msg["date"], company, match_type, msg["from"], msg["subject"], msg["id"]])
            if is_match:
                matched.append((company, match_type))

    print(f"\nWrote {len(results)} rows (all candidates, matched or not) to {raw_path}")

    if not args.raw_only:
        counts: Counter = Counter()
        display_name: dict[str, str] = {}
        display_votes: dict[str, Counter] = {}
        for company, _match_type in matched:
            key = normalize_key(company)
            counts[key] += 1
            display_votes.setdefault(key, Counter())[company] += 1

        for key, votes in display_votes.items():
            display_name[key] = votes.most_common(1)[0][0]

        with open(rollup_path, "w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f)
            writer.writerow(["company", "applications"])
            for key, count in counts.most_common():
                writer.writerow([display_name[key], count])

        print(f"Wrote {len(counts)} companies / {sum(counts.values())} matched applications to {rollup_path}")
        print("\nTop 15:")
        for key, count in counts.most_common(15):
            print(f"  {count:3d}  {display_name[key]}")

        unknowns = sum(1 for c, _ in matched if c.lower().startswith("unknown"))
        if unknowns:
            print(f"\n{unknowns} matched emails couldn't be attributed to a clean company name "
                  f"(grouped under 'Unknown (...)') — check {raw_path.name} to fix those by hand if it matters.")


if __name__ == "__main__":
    main()
