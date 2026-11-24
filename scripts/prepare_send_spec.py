#!/usr/bin/env python3
"""
Stage 2 CaMeL/FIDES Deterministic Send Gate (Part A): Spec Builder & Hasher
for korea-mail-handling (Python 3.13 stdlib only, zero external dependencies).

Validates recipients, subject, plain-text body, and attachment files; strips
invisible/bidi/tag Unicode smuggling characters; rejects Spotlighting boundary
leakage; computes SHA-256 digests of every attachment file plus canonical
`spec_sha256` over the entire JSON specification; and prints a human-readable
approval summary that MUST be shown to and explicitly approved by the user
in-session before `scripts/send_approved_spec.mjs` is invoked.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import pathlib
import re
import sys
from typing import Any

# Ensure sibling import works regardless of current working directory
SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from cdr_sanitize import sanitize_unicode  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

SCHEMA_VERSION = "korea-mail-send-spec/0.1.0"
VALID_ACTIONS = ("compose", "reply", "replyall", "forward")
ACTION_LABELS_KO = {
    "compose": "새 메일쓰기 (compose)",
    "reply": "답장 (reply)",
    "replyall": "전체답장 (replyall)",
    "forward": "전달 (forward)",
}

LOCAL_PART_RE = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$")
TAINT_MARKER_RE = re.compile(
    r"(?:<<<\s*(?:END_)?UNTRUSTED_MAIL_BODY_|UNTRUSTED_MAIL_BODY_[0-9a-f]{8,})",
    re.IGNORECASE,
)


class SpecValidationError(ValueError):
    """Raised when an outgoing mail specification fails validation."""


def _assert_no_taint_markers(field_name: str, value: str) -> None:
    if TAINT_MARKER_RE.search(value):
        raise SpecValidationError(
            f"Security violation in '{field_name}': detected Spotlighting boundary marker "
            "(UNTRUSTED_MAIL_BODY). Untrusted mail body tokens must never be piped directly into send specs."
        )


def parse_and_validate_email(raw_token: str) -> str:
    """Validate a single recipient token (`user@domain` or `Name <user@domain>`) and return `user@domain`."""
    _assert_no_taint_markers("recipient", raw_token)
    if any(ch in raw_token for ch in ("\r", "\n", "\x00")):
        raise SpecValidationError(f"Header injection characters rejected in recipient: {raw_token!r}")

    cleaned = sanitize_unicode(raw_token, allow_newlines=False).strip()
    if not cleaned:
        raise SpecValidationError("Empty recipient token.")

    # Optional `Display Name <email@domain>` extraction
    angle_match = re.fullmatch(r"[^<>]*<\s*([^<>\s]+)\s*>", cleaned)
    addr = angle_match.group(1) if angle_match else cleaned

    if any(ch in addr for ch in (" ", "\t", ",", ";", "<", ">", '"', "'")):
        raise SpecValidationError(f"Invalid characters in email address: {raw_token!r}")

    if addr.count("@") != 1:
        raise SpecValidationError(f"Invalid email address (expected single '@'): {raw_token!r}")

    local_part, domain_part = addr.split("@", 1)
    if not local_part or len(local_part) > 64 or local_part.startswith(".") or local_part.endswith(".") or ".." in local_part:
        raise SpecValidationError(f"Invalid email local-part: {raw_token!r}")
    if not LOCAL_PART_RE.fullmatch(local_part):
        raise SpecValidationError(f"Unsupported characters in email local-part: {raw_token!r}")

    domain_part = domain_part.strip().lower()
    if not domain_part or domain_part.startswith(".") or domain_part.endswith(".") or ".." in domain_part:
        raise SpecValidationError(f"Invalid email domain: {raw_token!r}")

    try:
        ascii_domain = domain_part.encode("idna").decode("ascii").lower()
    except UnicodeError as exc:
        raise SpecValidationError(f"Invalid IDN email domain in {raw_token!r}: {exc}") from exc

    labels = ascii_domain.split(".")
    if len(labels) < 2 or len(ascii_domain) > 253:
        raise SpecValidationError(f"Email domain must have at least two labels: {raw_token!r}")

    label_re = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
    for lbl in labels:
        if not label_re.fullmatch(lbl):
            raise SpecValidationError(f"Invalid domain label {lbl!r} in {raw_token!r}")
    if len(labels[-1]) < 2 or labels[-1].isdigit():
        raise SpecValidationError(f"Invalid top-level domain in {raw_token!r}")

    return f"{local_part}@{ascii_domain}"


def normalize_recipient_list(raw_items: list[str] | str | None) -> list[str]:
    if not raw_items:
        return []
    items = [raw_items] if isinstance(raw_items, str) else list(raw_items)
    tokens: list[str] = []
    for item in items:
        if item is None:
            continue
        _assert_no_taint_markers("recipient_list", str(item))
        if any(ch in str(item) for ch in ("\r", "\n", "\x00")):
            raise SpecValidationError("CR/LF/NUL characters rejected in recipient list.")
        for part in re.split(r"[,;]", str(item)):
            if part.strip():
                tokens.append(part.strip())

    seen: set[str] = set()
    normalized: list[str] = []
    for tok in tokens:
        addr = parse_and_validate_email(tok)
        dedup_key = addr.lower()
        if dedup_key not in seen:
            seen.add(dedup_key)
            normalized.append(addr)
    return normalized


def hash_attachment_file(file_path_str: str) -> dict[str, Any]:
    raw_p = pathlib.Path(file_path_str).expanduser()
    try:
        resolved = raw_p.resolve(strict=True)
    except FileNotFoundError as exc:
        raise SpecValidationError(f"Attachment file does not exist: {file_path_str}") from exc
    except OSError as exc:
        raise SpecValidationError(f"Cannot resolve attachment file {file_path_str}: {exc}") from exc

    if not resolved.is_file():
        raise SpecValidationError(f"Attachment path is not a regular file: {resolved}")

    hasher = hashlib.sha256()
    size_bytes = 0
    with resolved.open("rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            size_bytes += len(chunk)
            hasher.update(chunk)

    clean_filename = sanitize_unicode(resolved.name, allow_newlines=False).strip()
    if not clean_filename:
        raise SpecValidationError(f"Invalid attachment filename: {resolved.name!r}")

    return {
        "filename": clean_filename,
        "path": resolved.as_posix(),
        "sha256": hasher.hexdigest(),
        "size_bytes": size_bytes,
    }


def compute_canonical_spec_sha256(spec_without_hash: dict[str, Any]) -> str:
    payload = {k: v for k, v in spec_without_hash.items() if k != "spec_sha256"}
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def build_send_spec(
    *,
    action: str,
    to_raw: list[str] | str | None,
    cc_raw: list[str] | str | None = None,
    bcc_raw: list[str] | str | None = None,
    subject_raw: str,
    body_raw: str,
    attachments_raw: list[str] | None = None,
    reply_row_index: int | None = None,
    expected_row_subject: str | None = None,
    allow_empty_body: bool = False,
    created_at: str | None = None,
) -> dict[str, Any]:
    act = (action or "").strip().lower()
    if act not in VALID_ACTIONS:
        raise SpecValidationError(
            f"Invalid action {action!r}: expected one of {', '.join(VALID_ACTIONS)}"
        )

    if act == "compose":
        if reply_row_index is not None:
            raise SpecValidationError("reply_row_index (--row) must not be set when action is 'compose'.")
        norm_row: int | None = None
        norm_expected_subj: str | None = None
    else:
        if reply_row_index is None or not isinstance(reply_row_index, int) or isinstance(reply_row_index, bool) or reply_row_index < 0:
            raise SpecValidationError(
                f"Action '{act}' requires a non-negative integer --row (reply_row_index)."
            )
        norm_row = reply_row_index
        if expected_row_subject is not None and str(expected_row_subject).strip():
            _assert_no_taint_markers("expected_row_subject", str(expected_row_subject))
            norm_expected_subj = sanitize_unicode(
                str(expected_row_subject), allow_newlines=False
            ).strip()
        else:
            norm_expected_subj = None

    to_list = normalize_recipient_list(to_raw)
    if not to_list:
        raise SpecValidationError("At least one valid 'to' recipient address is required.")
    cc_list = normalize_recipient_list(cc_raw)
    bcc_list = normalize_recipient_list(bcc_raw)

    if subject_raw is None:
        raise SpecValidationError("Subject is required.")
    _assert_no_taint_markers("subject", str(subject_raw))
    if "\r" in str(subject_raw) or "\n" in str(subject_raw):
        raise SpecValidationError("Subject must be single-line (CR/LF rejected).")
    clean_subject = sanitize_unicode(str(subject_raw), allow_newlines=False).strip()
    if not clean_subject:
        raise SpecValidationError("Subject cannot be empty after sanitization.")

    if body_raw is None:
        raise SpecValidationError("Body text is required.")
    _assert_no_taint_markers("body", str(body_raw))
    clean_body = sanitize_unicode(str(body_raw), allow_newlines=True)
    if not allow_empty_body and not clean_body.strip():
        raise SpecValidationError(
            "Body text cannot be empty (pass --allow-empty-body if intentionally blank)."
        )

    attachments_list: list[dict[str, Any]] = []
    seen_paths: set[str] = set()
    for att_p in attachments_raw or []:
        att_entry = hash_attachment_file(str(att_p))
        if att_entry["path"] not in seen_paths:
            seen_paths.add(att_entry["path"])
            attachments_list.append(att_entry)

    ts = created_at or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    spec_payload: dict[str, Any] = {
        "action": act,
        "attachments": attachments_list,
        "bcc": bcc_list,
        "body_plain": clean_body,
        "cc": cc_list,
        "created_at": ts,
        "expected_row_subject": norm_expected_subj,
        "reply_row_index": norm_row,
        "schema_version": SCHEMA_VERSION,
        "subject": clean_subject,
        "to": to_list,
    }
    spec_sha256 = compute_canonical_spec_sha256(spec_payload)
    return {**spec_payload, "spec_sha256": spec_sha256}


def format_approval_preview(spec: dict[str, Any], out_path: pathlib.Path) -> str:
    lines = [
        "=== [CaMeL/FIDES 발송 승인 요청 요약 (USER APPROVAL REQUIRED)] ===",
        f"- 작업 유형 (Action) : {ACTION_LABELS_KO.get(spec['action'], spec['action'])}",
    ]
    if spec["reply_row_index"] is not None:
        row_desc = f"목록 {spec['reply_row_index']}번 행"
        if spec.get("expected_row_subject"):
            row_desc += f" (제목 일치 확인: {spec['expected_row_subject']})"
        lines.append(f"- 원본 대상 메일     : {row_desc}")

    lines.extend(
        [
            f"- 받는 사람 (To)     : {', '.join(spec['to'])}",
            f"- 참조 (Cc)          : {', '.join(spec['cc']) if spec['cc'] else '(없음)'}",
            f"- 숨은참조 (Bcc)     : {', '.join(spec['bcc']) if spec['bcc'] else '(없음)'}",
            f"- 제목 (Subject)     : {spec['subject']}",
        ]
    )

    if spec["attachments"]:
        lines.append(f"- 첨부파일 ({len(spec['attachments'])}개)     :")
        for idx, att in enumerate(spec["attachments"], 1):
            lines.append(
                f"    {idx}. {att['filename']} ({att['size_bytes']:,} bytes) | sha256={att['sha256']}"
            )
    else:
        lines.append("- 첨부파일           : (없음)")

    lines.extend(
        [
            "--- 본문 미리보기 (Plain Text, HTML-escaped on insert) ---",
            spec["body_plain"] if spec["body_plain"] else "(빈 본문)",
            "----------------------------------------------------------",
            f"- Spec 파일 경로     : {out_path.as_posix()}",
            f"- spec_sha256        : {spec['spec_sha256']}",
            "",
            "[필수 절차] 위 요약 전문을 세션에서 사용자에게 그대로 보여주고 명시적 발송 승인을 받은 뒤에만",
            "scripts/send_approved_spec.mjs?spec=<Spec경로>&hash=<spec_sha256> 를 실행하십시오.",
        ]
    )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Prepare & hash a deterministic outbound email JSON spec for korea-mail-handling."
    )
    ap.add_argument(
        "--input-json",
        type=pathlib.Path,
        help="Optional UTF-8 JSON draft input file (recommended on Windows PowerShell for multi-line Korean text).",
    )
    ap.add_argument(
        "--action",
        choices=VALID_ACTIONS,
        default=None,
        help="Mail operation: compose, reply, replyall, or forward (default: compose).",
    )
    ap.add_argument(
        "--row",
        type=int,
        default=None,
        help="0-based mail list row index (required for reply, replyall, forward).",
    )
    ap.add_argument(
        "--expected-row-subject",
        type=str,
        default=None,
        help="Optional substring to verify on the target row's subject before replying/forwarding.",
    )
    ap.add_argument(
        "--to",
        nargs="+",
        default=None,
        help="Recipient email address(es) (comma/semicolon or space separated).",
    )
    ap.add_argument(
        "--cc",
        nargs="+",
        default=None,
        help="CC email address(es).",
    )
    ap.add_argument(
        "--bcc",
        nargs="+",
        default=None,
        help="BCC email address(es).",
    )
    ap.add_argument("--subject", type=str, default=None, help="Plain-text email subject.")
    ap.add_argument("--body", type=str, default=None, help="Plain-text email body.")
    ap.add_argument(
        "--body-file",
        type=pathlib.Path,
        default=None,
        help="UTF-8 plain-text file containing the email body.",
    )
    ap.add_argument(
        "--attach",
        nargs="*",
        default=None,
        help="Optional attachment file path(s) to hash and bind to the spec.",
    )
    ap.add_argument(
        "--allow-empty-body",
        action="store_true",
        help="Allow an empty plain-text body (e.g., pure forward without comment).",
    )
    ap.add_argument(
        "--out",
        type=pathlib.Path,
        required=True,
        help="Output path for the validated JSON send spec.",
    )
    ap.add_argument(
        "--json",
        action="store_true",
        help="Also print JSON result instead of only human-readable preview.",
    )

    args = ap.parse_args(argv)

    draft_in: dict[str, Any] = {}
    if args.input_json is not None:
        draft_in = json.loads(args.input_json.resolve().read_text(encoding="utf-8"))

    action = args.action or draft_in.get("action") or "compose"
    row = args.row if args.row is not None else draft_in.get("reply_row_index", draft_in.get("row"))
    expected_row_subj = (
        args.expected_row_subject
        if args.expected_row_subject is not None
        else draft_in.get("expected_row_subject")
    )
    to_raw = args.to if args.to is not None else draft_in.get("to")
    cc_raw = args.cc if args.cc is not None else draft_in.get("cc")
    bcc_raw = args.bcc if args.bcc is not None else draft_in.get("bcc")
    subject_raw = args.subject if args.subject is not None else draft_in.get("subject")

    if args.body_file is not None:
        body_raw = args.body_file.resolve().read_text(encoding="utf-8")
    elif args.body is not None:
        body_raw = args.body
    else:
        body_raw = draft_in.get("body_plain", draft_in.get("body"))

    attachments_raw = (
        args.attach if args.attach is not None else draft_in.get("attachments", draft_in.get("attach"))
    )
    # If draft_in had attachment dicts or path strings, extract path strings
    norm_att_paths: list[str] = []
    if attachments_raw:
        for item in attachments_raw:
            if isinstance(item, dict) and "path" in item:
                norm_att_paths.append(str(item["path"]))
            else:
                norm_att_paths.append(str(item))

    allow_empty = bool(args.allow_empty_body or draft_in.get("allow_empty_body", False))

    try:
        spec = build_send_spec(
            action=action,
            to_raw=to_raw,
            cc_raw=cc_raw,
            bcc_raw=bcc_raw,
            subject_raw=subject_raw,
            body_raw=body_raw,
            attachments_raw=norm_att_paths,
            reply_row_index=row,
            expected_row_subject=expected_row_subj,
            allow_empty_body=allow_empty,
        )
    except SpecValidationError as exc:
        print(f"[SPEC_VALIDATION_ERROR] {exc}", file=sys.stderr)
        return 2

    out_path = args.out.expanduser().resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(spec, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if args.json:
        print(
            json.dumps(
                {
                    "status": "SPEC_PREPARED_AWAITING_APPROVAL",
                    "spec_path": out_path.as_posix(),
                    "spec_sha256": spec["spec_sha256"],
                    "spec": spec,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        print(format_approval_preview(spec, out_path))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
